import * as fs from 'fs';
import * as path from 'path';

import type { AppStashResult } from './index';
import { SPACES_FOLDER } from './prune';
import { alive, exists, expandHome, isoNow, parseTime, removeTree, sizeOf, sleepSync, slugify, writeJsonAtomic } from './storage-utils';

/**
 * Spaces: one folder for each piece of work, `<cache>/spaces/<YYYY-MM-DD>_<name>/`, described by
 * its `space.json`. A space is cache: past a cap the least lately used go, whole, unless it is kept,
 * by hand or because something in it is a person's. See SPEC.md.
 */

/** What a space says of itself. */
export const SPACE_RECORD = 'space.json';
/** The version of `space.json` this code writes. A record without one is version 1. */
export const SPACE_VERSION = 1;
/** A space's folder: `YYYY-MM-DD_name`. */
export const SPACE_FOLDER_NAME = /^(\d{4}-\d{2}-\d{2})_([a-z0-9][a-z0-9-]*)$/;
/** A space used this lately is in use and never goes. */
export const SPACE_RECENT_MS = 24 * 60 * 60 * 1000;
/** How many commands a record's `remake` list keeps. */
export const SPACE_REMAKE_LIMIT = 50;

const LOCK = '.space.lock';
const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 10_000;
/** A space being removed is first renamed to `.removing-<folder>-<pid>` in the spaces folder. */
const REMOVING = /^\.removing-.+-(\d+)$/;

export type SpaceDirs = Pick<AppStashResult, 'cache'>;

export interface SpaceMadeBy {
  /** The command that made the space, as typed. */
  command?: string | null;
  /** The folder it was run from. */
  cwd?: string | null;
  /** The agent that ran it, when an agent did. */
  agent?: string;
  /** The agent's session id. */
  session?: string;
  [key: string]: unknown;
}

/** The fields of `space.json`. Fields a reader does not know are kept as they are when it writes. */
export interface SpaceRecord {
  version?: number;
  name: string;
  note: string | null;
  created: string;
  last_used: string | null;
  made_by: SpaceMadeBy | null;
  sources: string[];
  remake: string[];
  kept: boolean;
  adopted: string | null;
  made: Record<string, number>;
  [key: string]: unknown;
}

export interface SpaceInfo {
  name: string;
  /** The folder to work in: the space's own, or the adopted folder. */
  path: string;
  /** The folder that holds `space.json`. */
  home: string;
  created: string | null;
  /** Epoch milliseconds: from `last_used`, or the folder's change time. */
  lastUsed: number;
  note: string | null;
  madeBy: SpaceMadeBy | null;
  /** Kept by hand (`keepSpace`). */
  kept: boolean;
  /** Why the space is never trimmed, or null when it is cache. */
  keptWhy: string | null;
  adopted: string | null;
  /** `space.json` exists but cannot be read. */
  unread: boolean;
  record: Partial<SpaceRecord>;
  /** Size of `path`, when listed with `sized`. */
  bytes?: number;
}

export interface SpaceOptions {
  note?: string;
  /** Set or clear the kept flag. */
  keep?: boolean;
  /** Who made it; detected from the process and the environment when not given. */
  madeBy?: SpaceMadeBy;
}

export interface PruneSpacesOptions {
  /** The most bytes all spaces (adopted ones not counted) may hold. No cap: nothing goes. */
  capBytes?: number;
  /** A space used within this many milliseconds never goes. Default: one day. */
  recentMs?: number;
  /** Report what would go without removing it. Default: false. */
  dryRun?: boolean;
  /** For tests: the time to judge age against. */
  now?: number;
}

export interface SpacesReport {
  root: string;
  capBytes: number | null;
  /** Bytes of every space not adopted. */
  bytes: number;
  list: Array<SpaceInfo & { bytes: number; going: boolean }>;
  /** What goes (or went), least lately used first. */
  going: SpaceInfo[];
  goingBytes: number;
  dryRun: boolean;
  /** Why the spaces are still over their cap after trimming, if they are. */
  held: string | null;
}

interface Loaded {
  home: string;
  record: Partial<SpaceRecord>;
  unread: boolean;
  missing: boolean;
}

/** Where spaces are made: `<cache>/spaces`. */
export function spacesRoot(dirs: SpaceDirs): string {
  return path.join(dirs.cache, SPACES_FOLDER);
}

/** A space's name as its folder has it: `Harbour shorts!` is `harbour-shorts`. Throws when nothing is left. */
export function spaceSlug(name: string): string {
  const slug = slugify(name, 60);
  if (!slug) throw new Error(`${JSON.stringify(name)} is not a name for a space: give it letters or digits`);
  return slug;
}

function today(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function load(home: string): Loaded {
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(home, SPACE_RECORD), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { home, record: {}, unread: false, missing: true };
    return { home, record: {}, unread: true, missing: false };
  }
  try {
    const record = JSON.parse(raw);
    if (!record || typeof record !== 'object' || Array.isArray(record)) throw new Error('not an object');
    return { home, record, unread: false, missing: false };
  } catch {
    return { home, record: {}, unread: true, missing: false };
  }
}

/** A record written by a newer format than this code knows: read it, never trim or rewrite it. */
function newerVersion(loaded: Loaded): boolean {
  const { version } = loaded.record;
  return typeof version === 'number' && version > SPACE_VERSION;
}

/** Throws when a record cannot safely be rewritten. */
function assertWritable(loaded: Loaded): void {
  const file = path.join(loaded.home, SPACE_RECORD);
  if (loaded.unread) throw new Error(`${file} cannot be read; mend it or move it away`);
  if (newerVersion(loaded)) throw new Error(`${file} is version ${loaded.record.version}; update this tool to change it`);
}

function save(home: string, record: Partial<SpaceRecord>): void {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  writeJsonAtomic(path.join(home, SPACE_RECORD), { ...record, version: SPACE_VERSION });
}

/**
 * Hold a space's record while it is read and written again, so two writers lose nothing. With
 * `create: false` the space folder must already be there: a space removed meanwhile is not made again.
 */
function locked<T>(home: string, fn: () => T, options: { create?: boolean } = {}): T {
  if (options.create !== false) fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const lock = path.join(home, LOCK);
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      fs.mkdirSync(lock);
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') throw new Error(`the space at ${home} is not there (it may have just been removed)`);
      if (code !== 'EEXIST') throw err;
      let stale = false;
      try {
        stale = Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS;
      } catch {
        // released between the two calls: try again at once
        continue;
      }
      if (stale) {
        try {
          fs.rmdirSync(lock);
          continue;
        } catch {
          // cannot be removed: wait like any other held lock, up to the deadline
        }
      }
      if (Date.now() > deadline) throw new Error(`${home} is locked by another writer (${lock}); remove it if no writer is running`);
      sleepSync(20);
    }
  }
  try {
    return fn();
  } finally {
    try {
      fs.rmdirSync(lock);
    } catch {
      // already gone
    }
  }
}

function nameOf(loaded: Loaded): string {
  if (typeof loaded.record.name === 'string' && loaded.record.name) return loaded.record.name;
  return SPACE_FOLDER_NAME.exec(path.basename(loaded.home))?.[2] ?? path.basename(loaded.home);
}

function whereOf(loaded: Loaded): string {
  return typeof loaded.record.adopted === 'string' && loaded.record.adopted ? loaded.record.adopted : loaded.home;
}

function usedOf(loaded: Loaded): number {
  const stamp = parseTime(loaded.record.last_used);
  if (stamp) return stamp;
  try {
    return fs.statSync(loaded.home).mtimeMs;
  } catch {
    return 0;
  }
}

/**
 * Why a space is never trimmed, or null when it is cache:
 * its record cannot be read; it is adopted; it is kept by hand; or it holds a file that is a
 * person's — one not in the `made` manifest, or changed since the tool recorded it there. A folder or
 * file that cannot be looked at keeps it too: doubt keeps.
 */
function keptWhy(loaded: Loaded): string | null {
  if (loaded.unread) return `its ${SPACE_RECORD} cannot be read`;
  if (newerVersion(loaded)) return `its ${SPACE_RECORD} is version ${loaded.record.version}, newer than this tool reads`;
  if (loaded.record.adopted) return 'adopted where it is';
  if (loaded.record.kept === true) return 'kept';
  const made = (loaded.record.made && typeof loaded.record.made === 'object' ? loaded.record.made : {}) as Record<string, unknown>;
  const where = whereOf(loaded);
  const stack: string[] = [''];
  while (stack.length) {
    const rel = stack.pop() as string;
    let entries: fs.Dirent[];
    try {
      // Looked at again just before going in: a folder swapped for a link since it was listed is
      // never followed out of the space.
      if (rel !== '' && !fs.lstatSync(path.join(where, rel)).isDirectory()) return `${rel} changed while it was looked at`;
      entries = fs.readdirSync(path.join(where, rel), { withFileTypes: true });
    } catch (err) {
      if (rel === '' && (err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      return `${rel || 'its folder'} cannot be read`;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const folders: string[] = [];
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      if (rel === '' && entry.name === SPACE_RECORD) continue;
      const relative = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        folders.push(relative);
        continue;
      }
      if (!Object.hasOwn(made, relative)) return `holds ${relative}, which the tool did not write`;
      let changed: number;
      try {
        changed = fs.lstatSync(path.join(where, relative)).mtimeMs / 1000;
      } catch {
        return `holds ${relative}, which cannot be looked at`;
      }
      const recorded = Number(made[relative]);
      if (!Number.isFinite(recorded) || changed > recorded + 1e-3) return `holds ${relative}, changed since the tool wrote it`;
    }
    // Depth first, in name order.
    stack.push(...folders.reverse());
  }
  return null;
}

function info(loaded: Loaded): SpaceInfo {
  const { record } = loaded;
  return {
    name: nameOf(loaded),
    path: whereOf(loaded),
    home: loaded.home,
    created: typeof record.created === 'string' ? record.created : null,
    lastUsed: usedOf(loaded),
    note: typeof record.note === 'string' ? record.note : null,
    madeBy: record.made_by && typeof record.made_by === 'object' ? (record.made_by as SpaceMadeBy) : null,
    kept: record.kept === true,
    keptWhy: keptWhy(loaded),
    adopted: typeof record.adopted === 'string' && record.adopted ? record.adopted : null,
    unread: loaded.unread,
    record,
  };
}

function every(dirs: SpaceDirs): Loaded[] {
  const root = spacesRoot(dirs);
  let names: fs.Dirent[];
  try {
    // A spaces folder that is a link is not followed: what it points at is not this tool's.
    if (!fs.lstatSync(root).isDirectory()) return [];
    names = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  return names.filter((d) => d.isDirectory() && SPACE_FOLDER_NAME.test(d.name)).map((d) => load(path.join(root, d.name)));
}

function newestNamed(dirs: SpaceDirs, slug: string): Loaded | null {
  const found = every(dirs).filter((l) => SPACE_FOLDER_NAME.exec(path.basename(l.home))?.[2] === slug);
  if (!found.length) return null;
  // The folder name starts with its date, so the greatest name is the newest.
  return found.sort((a, b) => (path.basename(a.home) < path.basename(b.home) ? 1 : -1))[0];
}

function samePath(a: string, b: string): boolean {
  const real = (p: string) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  return real(a) === real(b);
}

/** A space by name, or by the path of its folder (its own or the adopted one). */
function findLoaded(dirs: SpaceDirs, ref: string): Loaded | null {
  const expanded = expandHome(ref);
  const looksLikePath = path.isAbsolute(expanded) || expanded.startsWith('.') || /[/\\]/.test(expanded);
  if (looksLikePath) {
    const target = path.resolve(expanded);
    const byPath = every(dirs).find((l) => samePath(l.home, target) || samePath(whereOf(l), target));
    if (byPath || path.isAbsolute(expanded)) return byPath ?? null;
  }
  return newestNamed(dirs, spaceSlug(ref));
}

function shellQuote(word: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`;
}

/** Who is making a space: the command, the folder it runs in, and the agent and its session when an agent runs it. */
export function detectMadeBy(env: NodeJS.ProcessEnv = process.env): SpaceMadeBy {
  const script = process.argv[1] ? path.basename(process.argv[1]) : path.basename(process.argv0);
  const told: SpaceMadeBy = {
    command: [script, ...process.argv.slice(2)].map(shellQuote).join(' '),
    cwd: process.cwd(),
  };
  const agent = env.AI_AGENT || (env.CLAUDECODE ? 'claude-code' : undefined);
  if (agent) told.agent = agent;
  const session = env.CLAUDE_SESSION_ID || env.CLAUDE_CODE_SESSION_ID || env.CODEX_SESSION_ID;
  if (session) told.session = session;
  return told;
}

function freshRecord(name: string, madeBy: SpaceMadeBy): SpaceRecord {
  return {
    version: SPACE_VERSION,
    name,
    note: null,
    created: isoNow(),
    last_used: null,
    made_by: madeBy,
    sources: [],
    remake: [],
    kept: false,
    adopted: null,
    made: {},
  };
}

/**
 * The newest space called `name`, or a new one made today, `<cache>/spaces/<YYYY-MM-DD>_<name>/`.
 * Its note and kept flag are set when given, and its last use is now. Returns the folder to work in
 * (an adopted space's own folder).
 */
export function space(dirs: SpaceDirs, name: string, options: SpaceOptions = {}): string {
  const slug = spaceSlug(name);
  const home = newestNamed(dirs, slug)?.home ?? path.join(spacesRoot(dirs), `${today()}_${slug}`);
  const loaded = locked(home, () => {
    const current = load(home);
    assertWritable(current);
    const record = current.missing ? freshRecord(slug, options.madeBy ?? detectMadeBy()) : current.record;
    if (options.note !== undefined) record.note = options.note;
    if (options.keep !== undefined) record.kept = options.keep;
    record.last_used = isoNow();
    save(home, record);
    return { ...current, record, missing: false };
  });
  const where = whereOf(loaded);
  if (loaded.record.adopted) {
    if (!fs.existsSync(where)) throw new Error(`${slug} was adopted at ${where}, which is not there any more`);
  } else {
    fs.mkdirSync(where, { recursive: true, mode: 0o700 });
  }
  return where;
}

/** A space by name or folder path, or null. */
export function getSpace(dirs: SpaceDirs, ref: string): SpaceInfo | null {
  const loaded = findLoaded(dirs, ref);
  return loaded ? info(loaded) : null;
}

/** Every space, the most lately used first. With `sized`, each with its size in bytes. */
export function listSpaces(dirs: SpaceDirs, options: { sized?: boolean } = {}): SpaceInfo[] {
  const found = every(dirs).map(info);
  if (options.sized) for (const one of found) one.bytes = sizeOf(one.path);
  return found.sort((a, b) => b.lastUsed - a.lastUsed || (a.home < b.home ? -1 : 1));
}

function update(dirs: SpaceDirs, ref: string, change: (record: Partial<SpaceRecord>, where: string) => void): string {
  const found = findLoaded(dirs, ref);
  if (!found) throw new Error(`there is no space called ${JSON.stringify(ref)}`);
  return locked(
    found.home,
    () => {
      const current = load(found.home);
      assertWritable(current);
      const record = current.missing ? freshRecord(nameOf(current), detectMadeBy()) : current.record;
      const where = whereOf({ ...current, record });
      change(record, where);
      record.last_used = isoNow();
      save(found.home, record);
      return where;
    },
    { create: false }
  );
}

/** Mark a space kept: it is never trimmed. Returns its folder. */
export function keepSpace(dirs: SpaceDirs, ref: string): string {
  return update(dirs, ref, (record) => {
    record.kept = true;
  });
}

/** Clear a space's kept flag. It may still be kept for another reason (`keptWhy`). Returns its folder. */
export function unkeepSpace(dirs: SpaceDirs, ref: string): string {
  return update(dirs, ref, (record) => {
    record.kept = false;
  });
}

/** Mark a space used now. Returns its folder. */
export function touchSpace(dirs: SpaceDirs, ref: string): string {
  return update(dirs, ref, () => undefined);
}

/**
 * Record files the tool wrote into a space (absolute, or relative to the space) in its `made`
 * manifest, with their change times as they are now. A file in a space that is not recorded, or
 * that changed after it was recorded, is a person's and keeps the space. `command` is added to the
 * record's `remake` list and `sources` to its sources.
 */
export function recordMade(
  dirs: SpaceDirs,
  ref: string,
  files: string[],
  options: { command?: string; sources?: string[] } = {}
): string {
  return update(dirs, ref, (record, where) => {
    // No prototype: a file called `__proto__` is a plain key, like any other.
    const made: Record<string, number> = Object.assign(Object.create(null), record.made && typeof record.made === 'object' ? record.made : {});
    for (const file of files) {
      const full = path.resolve(where, expandHome(file));
      const relative = path.relative(where, full);
      if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
        throw new Error(`${file} is not in the space at ${where}`);
      }
      made[relative.split(path.sep).join('/')] = fs.lstatSync(full).mtimeMs / 1000;
    }
    record.made = made;
    if (options.command) {
      const remake = (Array.isArray(record.remake) ? record.remake : []).filter((c) => c !== options.command);
      record.remake = [...remake, options.command].slice(-SPACE_REMAKE_LIMIT);
    }
    if (options.sources?.length) {
      const sources = new Set([...(Array.isArray(record.sources) ? record.sources : []), ...options.sources]);
      record.sources = [...sources].sort();
    }
  });
}

/**
 * Take a folder that already exists as a space, where it is. Its record goes in the spaces folder
 * and names the folder; nothing is written into the folder, moved, or ever removed. Adopting the same
 * folder again returns the space it already is. Returns the folder.
 */
export function adoptSpace(dirs: SpaceDirs, folder: string, name?: string, options: { note?: string; madeBy?: SpaceMadeBy } = {}): string {
  const given = path.resolve(expandHome(folder));
  let real: string;
  try {
    real = fs.realpathSync(given);
  } catch {
    throw new Error(`${folder} is not a folder`);
  }
  if (!fs.statSync(real).isDirectory()) throw new Error(`${folder} is not a folder`);
  const root = spacesRoot(dirs);
  let realRoot = path.resolve(root);
  try {
    realRoot = fs.realpathSync(root);
  } catch {
    // not made yet
  }
  if (real === realRoot || real.startsWith(realRoot + path.sep)) throw new Error(`${real} is in the spaces folder already`);
  const already = every(dirs).find((l) => typeof l.record.adopted === 'string' && samePath(l.record.adopted, real));
  if (already) {
    return update(dirs, already.home, (record) => {
      if (options.note !== undefined) record.note = options.note;
    });
  }
  const slug = spaceSlug(name ?? path.basename(real));
  const home = path.join(root, `${today()}_${slug}`);
  const taken = () => new Error(`a space called ${slug} was made today; adopt ${real} under another name`);
  if (exists(home)) throw taken();
  return locked(home, () => {
    // Checked again under the lock: another process may have adopted something under this name.
    const current = load(home);
    if (!current.missing) {
      if (typeof current.record.adopted === 'string' && samePath(current.record.adopted, real)) return real;
      throw taken();
    }
    const record = freshRecord(slug, options.madeBy ?? detectMadeBy());
    record.note = options.note ?? null;
    record.last_used = record.created;
    record.kept = true;
    record.adopted = real;
    save(home, record);
    return real;
  });
}

/**
 * Remove one space chosen to go, unless it changed since: under its lock, its record is read and the
 * kept rules checked again, and the folder is renamed out of the way before the lock is let go, so
 * a writer that keeps or uses it either finishes first (and it stays) or finds it gone. Then the
 * renamed folder is removed. Returns whether it went.
 */
function removeSpace(dirs: SpaceDirs, chosen: SpaceInfo): boolean {
  const removing = path.join(spacesRoot(dirs), `.removing-${path.basename(chosen.home)}-${process.pid}`);
  let moved = false;
  try {
    locked(
      chosen.home,
      () => {
        const fresh = info(load(chosen.home));
        if (fresh.adopted || fresh.keptWhy !== null || fresh.lastUsed > chosen.lastUsed) return;
        fs.renameSync(chosen.home, removing);
        moved = true;
      },
      { create: false }
    );
  } catch {
    // gone already, locked for too long, or cannot be renamed: it stays
  }
  if (!moved) return false;
  removeTree(removing);
  return true;
}

/** Remove what an earlier removal left half done: `.removing-…` folders of processes that have ended. */
function clearRemovals(dirs: SpaceDirs): void {
  const root = spacesRoot(dirs);
  let names: string[];
  try {
    if (!fs.lstatSync(root).isDirectory()) return;
    names = fs.readdirSync(root);
  } catch {
    return;
  }
  for (const name of names) {
    const match = REMOVING.exec(name);
    if (match && Number(match[1]) !== process.pid && !alive(Number(match[1]))) removeTree(path.join(root, name));
  }
}

/**
 * Every space with its size, and which would go to bring the spaces (adopted ones not counted)
 * within `capBytes`, the least lately used first: never one kept (`keptWhy`), nor one used in the last
 * `recentMs`. Without `dryRun` they go, each looked at again first. Whole spaces go, never parts.
 */
export function pruneSpaces(dirs: SpaceDirs, options: PruneSpacesOptions = {}): SpacesReport {
  const { capBytes, recentMs = SPACE_RECENT_MS, dryRun = false, now = Date.now() } = options;
  if (capBytes !== undefined && !(typeof capBytes === 'number' && capBytes >= 0 && Number.isFinite(capBytes))) {
    throw new Error('capBytes must be a number of at least 0');
  }
  const list = listSpaces(dirs, { sized: true }).map((one) => ({ ...one, bytes: one.bytes ?? 0, going: false }));
  const bytes = list.filter((one) => !one.adopted).reduce((sum, one) => sum + one.bytes, 0);
  const going: typeof list = [];
  let remaining = bytes;
  if (capBytes !== undefined && bytes > capBytes) {
    const oldestFirst = [...list].sort((a, b) => a.lastUsed - b.lastUsed || (a.home < b.home ? -1 : 1));
    for (const one of oldestFirst) {
      if (remaining <= capBytes) break;
      if (one.adopted || one.keptWhy !== null || now - one.lastUsed < recentMs) continue;
      one.going = true;
      going.push(one);
      remaining -= one.bytes;
    }
  }
  let goingBytes = going.reduce((sum, one) => sum + one.bytes, 0);
  let gone = going;
  if (!dryRun) {
    gone = [];
    goingBytes = 0;
    clearRemovals(dirs);
    for (const one of going) {
      if (removeSpace(dirs, one)) {
        gone.push(one);
        goingBytes += one.bytes;
      } else {
        one.going = false;
      }
    }
  }
  const left = bytes - goingBytes;
  return {
    root: spacesRoot(dirs),
    capBytes: capBytes ?? null,
    bytes,
    list,
    going: gone,
    goingBytes,
    dryRun,
    held: capBytes !== undefined && left > capBytes ? 'over the cap; the rest is kept or in use' : null,
  };
}
