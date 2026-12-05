import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import type { AppStashResult } from './index';
import { alive, exists, expandHome, removeTree, sizeOf, slugify } from './storage-utils';

/**
 * Scratch folders: every temporary folder a tool makes, in `<tmp>/<tool>`, named for the process
 * that made it (`<pid>-<what>-<random>`). Released folders are removed; folders never released are
 * removed when the process exits; folders a killed process left are swept later. See SPEC.md.
 */

/** A folder whose process has ended is left this long after it last changed before it is swept. */
export const SCRATCH_GRACE_MS = 10 * 60 * 1000;
/** How often `sweepNowAndThen` really sweeps. */
export const SCRATCH_SWEEP_EVERY_MS = 60 * 60 * 1000;
/** A file of this name in a folder marks it kept: nothing removes it while its process runs, and a sweep passes it by. */
export const KEPT_MARKER = '.kept';
/** Written in the scratch root when it was last swept. */
export const SWEPT_STAMP = '.swept';
/** A scratch folder's name: `<pid>-<what>-<random>`. */
export const SCRATCH_NAME = /^(\d+)-([a-z0-9-]+)-([A-Za-z0-9_]+)$/;

export type ScratchDirs = Pick<AppStashResult, 'tmp'>;

export interface ScratchOptions {
  /**
   * `true`: mark the folder kept, so `release()`, process exit and `sweep` leave it to look into
   * (`tidy` removes it once its process has ended). A string: work in that folder instead, made if
   * missing and never removed, as a command's `--keep DIR` asks.
   */
  keep?: boolean | string;
}

export interface Scratch {
  /** The folder to work in. */
  path: string;
  /** True when the folder is left in place (`keep`). */
  kept: boolean;
  /** Remove the folder now, unless it is kept. Safe to call more than once. */
  release(): void;
}

export type ScratchState = 'running' | 'kept' | 'young' | 'ended';

export interface ScratchLeftover {
  path: string;
  name: string;
  pid: number;
  what: string;
  /**
   * `running`: its process is still going (or is this one). `kept`: marked kept and its process has
   * ended. `young`: its process has ended but the folder changed within the grace period. `ended`:
   * its process has ended and the folder is old enough to sweep.
   */
  state: ScratchState;
  bytes: number;
  /** The folder's own change time, epoch milliseconds. */
  changedMs: number;
}

export interface SweepOptions {
  graceMs?: number;
  /** Also remove folders marked kept, once their process has ended. */
  keptToo?: boolean;
  /** For tests: the time to judge age against. */
  now?: number;
}

export interface SweepResult {
  removed: string[];
  freed: number;
}

// Folders made and not released, with the process that made each.
const held = new Map<string, number>();
let exitHooked = false;
const SIGNALS: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];
const signalHooks = new Map<NodeJS.Signals, (signal: NodeJS.Signals) => void>();

function isKept(folder: string): boolean {
  return exists(path.join(folder, KEPT_MARKER));
}

/** Remove every folder this process made and did not release. Never a parent's: each is checked against its pid. */
function cleanupHeld(): void {
  for (const [folder, pid] of held) {
    if (pid === process.pid && !isKept(folder)) removeTree(folder);
  }
  held.clear();
}

function unhookSignals(): void {
  for (const [signal, hook] of signalHooks) process.removeListener(signal, hook);
  signalHooks.clear();
}

function onSignal(signal: NodeJS.Signals): void {
  // Someone added their own handler after ours: the signal is theirs to handle, and the exit hook
  // cleans up when they end the process.
  if (process.listenerCount(signal) > 1) return;
  cleanupHeld();
  unhookSignals();
  // Die of the same signal, as the default handler would, so the exit status says what happened.
  try {
    process.kill(process.pid, signal);
  } catch {
    process.exit(128 + (os.constants.signals[signal] ?? 1));
  }
}

function hookProcess(): void {
  if (!exitHooked) {
    process.on('exit', cleanupHeld);
    exitHooked = true;
  }
  for (const signal of SIGNALS) {
    if (signalHooks.has(signal)) continue;
    // Only a signal nobody handles: one the program handles is left to it.
    if (process.listenerCount(signal) > 0) continue;
    try {
      process.on(signal, onSignal);
      signalHooks.set(signal, onSignal);
    } catch {
      // the platform does not have this signal
    }
  }
}

/**
 * Make the scratch root if needed, private to this user, and make sure it is: a folder this user
 * owns that nobody else can write in. Throws otherwise.
 */
export function scratchRoot(dirs: ScratchDirs): string {
  const root = path.resolve(dirs.tmp);
  try {
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EEXIST' || code === 'ENOTDIR') throw new Error(`${root} is not a folder; scratch folders cannot be made in it`);
    throw err;
  }
  // lstat: a link at the root is refused, never followed (its target's modes are not ours to change).
  const seen = fs.lstatSync(root);
  if (seen.isSymbolicLink()) throw new Error(`${root} is a link; scratch folders are only made in a real folder`);
  if (!seen.isDirectory()) throw new Error(`${root} is not a folder; scratch folders cannot be made in it`);
  if (typeof process.getuid === 'function') {
    if (seen.uid !== process.getuid()) throw new Error(`${root} belongs to another user; point tmpRoot at a folder of your own`);
    if (seen.mode & 0o022) fs.chmodSync(root, seen.mode & 0o7777 & ~0o022);
  }
  return root;
}

/** The `<what>` part of a scratch folder's name. */
export function scratchWhat(what: string): string {
  return slugify(what, 40) || 'work';
}

/**
 * A new folder, `<tmp>/<tool>/<pid>-<what>-<random>`, kept until `release()` or the end of the
 * process. On SIGINT, SIGTERM and SIGHUP it is removed too, when the program has no handler of its
 * own for that signal; with one, it is removed when the program exits.
 */
export function scratch(dirs: ScratchDirs, what: string, options: ScratchOptions = {}): Scratch {
  const { keep } = options;
  if (typeof keep === 'string') {
    const kept = path.resolve(expandHome(keep));
    fs.mkdirSync(kept, { recursive: true });
    return { path: kept, kept: true, release: () => undefined };
  }
  const root = scratchRoot(dirs);
  const made = fs.mkdtempSync(path.join(root, `${process.pid}-${scratchWhat(what)}-`));
  if (keep) fs.writeFileSync(path.join(made, KEPT_MARKER), '');
  held.set(made, process.pid);
  hookProcess();
  let released = false;
  return {
    path: made,
    kept: Boolean(keep),
    release() {
      if (released) return;
      released = true;
      held.delete(made);
      if (!isKept(made)) removeTree(made);
      if (held.size === 0) unhookSignals();
    },
  };
}

/**
 * Run `fn` in a new scratch folder and remove the folder however `fn` ends: returned, thrown, or
 * (for an async `fn`) resolved or rejected.
 */
export function withScratch<T>(dirs: ScratchDirs, what: string, fn: (folder: string) => Promise<T>, options?: ScratchOptions): Promise<T>;
export function withScratch<T>(dirs: ScratchDirs, what: string, fn: (folder: string) => T, options?: ScratchOptions): T;
export function withScratch<T>(
  dirs: ScratchDirs,
  what: string,
  fn: (folder: string) => T | Promise<T>,
  options?: ScratchOptions
): T | Promise<T> {
  const work = scratch(dirs, what, options);
  let result: T | Promise<T>;
  try {
    result = fn(work.path);
  } catch (err) {
    work.release();
    throw err;
  }
  if (result && typeof (result as Promise<T>).then === 'function') {
    return Promise.resolve(result).finally(() => work.release());
  }
  work.release();
  return result;
}

/** Every scratch folder in the root, and whose it is. Anything not named like one is not looked at. */
export function surveyScratch(dirs: ScratchDirs, options: { graceMs?: number; sized?: boolean; now?: number } = {}): ScratchLeftover[] {
  const { graceMs = SCRATCH_GRACE_MS, sized = true, now = Date.now() } = options;
  const root = path.resolve(dirs.tmp);
  let names: string[];
  try {
    names = fs.readdirSync(root).sort();
  } catch {
    return [];
  }
  const found: ScratchLeftover[] = [];
  for (const name of names) {
    const match = SCRATCH_NAME.exec(name);
    if (!match) continue;
    const folder = path.join(root, name);
    let seen: fs.Stats;
    try {
      seen = fs.lstatSync(folder);
    } catch {
      continue;
    }
    if (!seen.isDirectory()) continue;
    const pid = Number(match[1]);
    let state: ScratchState;
    if (pid === process.pid || alive(pid)) state = 'running';
    else if (isKept(folder)) state = 'kept';
    else if (now - seen.mtimeMs < graceMs) state = 'young';
    else state = 'ended';
    found.push({ path: folder, name, pid, what: match[2], state, bytes: sized ? sizeOf(folder) : 0, changedMs: seen.mtimeMs });
  }
  return found;
}

/**
 * Remove every scratch folder whose process has ended and that has not changed for `graceMs`
 * (ten minutes): a process id can be taken again, and a folder can be handed to a process that
 * outlives the one that made it. "Changed" is the folder's own modification time, which moves when
 * a file is added, removed or renamed directly in it, not when a file in it is rewritten or something
 * deeper changes. A process that takes over a folder from one that ends should mark it kept, or
 * touch the folder itself (`fs.utimesSync`) more often than the grace period. Never throws.
 */
export function sweep(dirs: ScratchDirs, options: SweepOptions = {}): SweepResult {
  const { keptToo = false } = options;
  const removed: string[] = [];
  let freed = 0;
  for (const left of surveyScratch(dirs, { ...options, sized: false })) {
    if (left.state !== 'ended' && !(keptToo && left.state === 'kept')) continue;
    const bytes = sizeOf(left.path);
    removeTree(left.path);
    if (!exists(left.path)) {
      removed.push(left.path);
      freed += bytes;
    }
  }
  return { removed, freed };
}

/**
 * `sweep`, if the root has not been swept in the last `everyMs` (an hour). Cheap when it has: one
 * file is looked at. Returns the bytes freed. Never throws, so a command can call it on its way in.
 */
export function sweepNowAndThen(dirs: ScratchDirs, options: SweepOptions & { everyMs?: number } = {}): number {
  const { everyMs = SCRATCH_SWEEP_EVERY_MS, now = Date.now() } = options;
  try {
    const stamp = path.join(path.resolve(dirs.tmp), SWEPT_STAMP);
    try {
      if (everyMs > 0 && now - fs.statSync(stamp).mtimeMs < everyMs) return 0;
    } catch {
      // never swept
    }
    scratchRoot(dirs);
    fs.writeFileSync(stamp, '');
    return sweep(dirs, options).freed;
  } catch {
    return 0;
  }
}
