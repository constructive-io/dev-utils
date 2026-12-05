import * as fs from 'fs';
import * as path from 'path';

import type { AppStashResult } from './index';
import { KEPT_MARKER } from './scratch';
import { exists, formatBytes, lastUsedOf, removeTree, sizeOf } from './storage-utils';

/**
 * Cache caps: each kind of cache is a folder in `<cache>`, and each entry in it (a file or a folder)
 * is removed whole, least lately used first, past the kind's age (`ttlMs`) or size (`capBytes`).
 * See SPEC.md.
 */

/** The folder in `<cache>` that holds spaces; it is pruned by `pruneSpaces`, never as a plain kind. */
export const SPACES_FOLDER = 'spaces';
/** An entry used this lately is in use and never goes. */
export const CACHE_RECENT_MS = 10 * 60 * 1000;

export type CacheDirs = Pick<AppStashResult, 'cache'>;

export interface CachePolicy {
  /** The most bytes the kind may hold; past it, the least lately used entries go. */
  capBytes?: number;
  /** Entries not used for this long go, whatever the size. */
  ttlMs?: number;
  /** Keep the whole kind: nothing in it goes. */
  keep?: boolean;
}

export interface PruneOptions {
  kinds: Record<string, CachePolicy>;
  /** Report what would go without removing it. Default: false. */
  dryRun?: boolean;
  /** An entry used within this many milliseconds never goes. Default: ten minutes. */
  recentMs?: number;
  /** For tests: the time to judge age against. */
  now?: number;
}

export interface CacheEntry {
  name: string;
  path: string;
  bytes: number;
  /** Epoch milliseconds. */
  lastUsed: number;
  kept: boolean;
  /** Why it goes, or null when it stays. */
  going: 'ttl' | 'cap' | null;
}

export interface CacheKindReport {
  kind: string;
  path: string;
  bytes: number;
  entries: CacheEntry[];
  capBytes: number | null;
  ttlMs: number | null;
  /** The whole kind is kept (`keep`, or a `.kept` file in its folder). */
  kept: boolean;
  /** No policy was given for this kind: it is only measured. */
  unmanaged: boolean;
  /** What goes (or went), least lately used first. */
  going: CacheEntry[];
  goingBytes: number;
  /** Why the kind is still over its cap after trimming, if it is. */
  held: string | null;
}

export interface PruneReport {
  dryRun: boolean;
  root: string;
  kinds: CacheKindReport[];
  /** Bytes freed, or that would be freed in a dry run. */
  freed: number;
}

/** Throws when `kind` is not a plain folder name in `<cache>`, or is the spaces folder. */
export function assertKindName(kind: string): void {
  if (typeof kind !== 'string' || kind === '' || kind.startsWith('.') || /[/\\\0]/.test(kind)) {
    throw new Error(`${JSON.stringify(kind)} is not a cache kind: use a plain folder name that does not start with "."`);
  }
  // Any spelling: on a case-insensitive filesystem `Spaces` is the same folder.
  if (kind.toLowerCase() === SPACES_FOLDER) {
    throw new Error(`"${SPACES_FOLDER}" holds spaces; prune them with pruneSpaces(), which keeps a person's work`);
  }
}

function assertPolicy(kind: string, policy: CachePolicy): void {
  for (const key of ['capBytes', 'ttlMs'] as const) {
    const value = policy[key];
    if (value !== undefined && !(typeof value === 'number' && value >= 0 && Number.isFinite(value))) {
      throw new Error(`${kind}.${key} must be a number of at least 0`);
    }
  }
}

/** Whether one entry of a kind is marked kept: `<kind>/.<name>.kept`, or `.kept` inside a folder entry. */
export function cacheEntryKept(kindDir: string, name: string): boolean {
  return exists(path.join(kindDir, `.${name}${KEPT_MARKER}`)) || exists(path.join(kindDir, name, KEPT_MARKER));
}

/** Measure one kind and choose what goes, without removing anything. */
export function measureCacheKind(
  dirs: CacheDirs,
  kind: string,
  policy: CachePolicy | undefined,
  options: { recentMs?: number; now?: number } = {}
): CacheKindReport {
  const { recentMs = CACHE_RECENT_MS, now = Date.now() } = options;
  const kindDir = path.join(dirs.cache, kind);
  const report: CacheKindReport = {
    kind,
    path: kindDir,
    bytes: 0,
    entries: [],
    capBytes: policy?.capBytes ?? null,
    ttlMs: policy?.ttlMs ?? null,
    kept: Boolean(policy?.keep) || exists(path.join(kindDir, KEPT_MARKER)),
    unmanaged: policy === undefined,
    going: [],
    goingBytes: 0,
    held: null,
  };
  let names: string[];
  try {
    // A kind folder that is a link is not followed: what it points at is not this cache's.
    if (!fs.lstatSync(kindDir).isDirectory()) return report;
    names = fs.readdirSync(kindDir);
  } catch {
    return report;
  }
  for (const name of names.sort()) {
    if (name.startsWith('.')) continue;
    const entryPath = path.join(kindDir, name);
    const entry: CacheEntry = {
      name,
      path: entryPath,
      bytes: sizeOf(entryPath),
      lastUsed: lastUsedOf(entryPath),
      kept: cacheEntryKept(kindDir, name),
      going: null,
    };
    report.entries.push(entry);
    report.bytes += entry.bytes;
  }
  if (!policy || report.kept) return report;

  const oldestFirst = [...report.entries].sort((a, b) => a.lastUsed - b.lastUsed || (a.name < b.name ? -1 : 1));
  const movable = (entry: CacheEntry) => !entry.kept && entry.going === null && now - entry.lastUsed >= recentMs;
  if (policy.ttlMs !== undefined) {
    for (const entry of oldestFirst) {
      if (movable(entry) && now - entry.lastUsed > policy.ttlMs) entry.going = 'ttl';
    }
  }
  let remaining = report.bytes - oldestFirst.filter((e) => e.going).reduce((sum, e) => sum + e.bytes, 0);
  if (policy.capBytes !== undefined) {
    for (const entry of oldestFirst) {
      if (remaining <= policy.capBytes) break;
      if (!movable(entry)) continue;
      entry.going = 'cap';
      remaining -= entry.bytes;
    }
    if (remaining > policy.capBytes) {
      report.held = `over its cap by ${formatBytes(remaining - policy.capBytes)}; the rest is kept or in use`;
    }
  }
  report.going = oldestFirst.filter((e) => e.going !== null);
  report.goingBytes = report.going.reduce((sum, e) => sum + e.bytes, 0);
  return report;
}

/** Remove what `measureCacheKind` chose, each entry looked at again first. Returns the bytes freed. */
function trimKind(report: CacheKindReport): number {
  let freed = 0;
  const went: CacheEntry[] = [];
  for (const entry of report.going) {
    // Used since it was measured, or it or its kind marked kept since: it stays.
    if (exists(path.join(report.path, KEPT_MARKER))) break;
    if (lastUsedOf(entry.path) > entry.lastUsed || cacheEntryKept(report.path, entry.name)) continue;
    removeTree(entry.path);
    if (exists(entry.path)) continue;
    removeTree(path.join(report.path, `.${entry.name}${KEPT_MARKER}`));
    went.push(entry);
    freed += entry.bytes;
  }
  report.going = went;
  report.goingBytes = freed;
  report.bytes -= freed;
  return freed;
}

/**
 * Trim each named kind of cache to its policy: entries past `ttlMs` go, then the least lately used
 * go until the kind is within `capBytes`. A kind or entry marked kept, and an entry used in the last
 * `recentMs`, never goes. Returns what was freed (or, with `dryRun`, what would be).
 */
export function prune(dirs: CacheDirs, options: PruneOptions): PruneReport {
  const { kinds, dryRun = false } = options;
  const reports: CacheKindReport[] = [];
  for (const [kind, policy] of Object.entries(kinds ?? {})) {
    assertKindName(kind);
    assertPolicy(kind, policy ?? {});
  }
  for (const [kind, policy] of Object.entries(kinds ?? {})) {
    const report = measureCacheKind(dirs, kind, policy ?? {}, options);
    if (!dryRun && report.going.length) trimKind(report);
    reports.push(report);
  }
  return {
    dryRun,
    root: dirs.cache,
    kinds: reports,
    freed: reports.reduce((sum, r) => sum + r.goingBytes, 0),
  };
}
