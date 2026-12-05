import * as fs from 'fs';
import * as path from 'path';

import type { AppStashResult } from './index';
import { CacheKindReport, CachePolicy, measureCacheKind, prune, SPACES_FOLDER } from './prune';
import { SCRATCH_GRACE_MS, ScratchLeftover, surveyScratch, sweep } from './scratch';
import { pruneSpaces, SpacesReport } from './spaces';
import { formatBytes, formatDuration } from './storage-utils';

/**
 * Tidy: what a tool's scratch folders, caches and spaces hold, and what can be given back. A dry run
 * unless told otherwise. See SPEC.md.
 */

export type TidyDirs = Pick<AppStashResult, 'cache' | 'tmp'>;

export interface TidyOptions {
  /** Report only. Default: true. Pass false to remove what the report says goes. */
  dryRun?: boolean;
  /** Policies for cache kinds. Kinds found on disk without one are measured, never trimmed. */
  kinds?: Record<string, CachePolicy>;
  /** The spaces' cap. Without `capBytes`, no space goes. */
  spaces?: { capBytes?: number; recentMs?: number };
  /** How long a scratch folder of an ended process is left after it last changed. Default: ten minutes. */
  graceMs?: number;
  /** A cache entry used within this many milliseconds never goes. Default: ten minutes. */
  recentMs?: number;
  /** For tests: the time to judge age against. */
  now?: number;
}

export interface TidyReport {
  dryRun: boolean;
  scratch: {
    root: string;
    folders: Array<ScratchLeftover & { going: boolean }>;
    bytes: number;
    goingBytes: number;
  };
  cache: {
    root: string;
    kinds: CacheKindReport[];
    bytes: number;
    goingBytes: number;
  };
  spaces: SpacesReport;
  /** Bytes freed, or that would be freed in a dry run. */
  freed: number;
}

function cacheKindsOnDisk(cache: string): string[] {
  try {
    return fs
      .readdirSync(cache, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith('.') && d.name !== SPACES_FOLDER)
      .map((d) => d.name);
  } catch {
    return [];
  }
}

/**
 * Report a tool's scratch folders, cache kinds and spaces, with sizes and what would go; with
 * `dryRun: false`, remove it: scratch folders whose process has ended (kept ones too), cache entries
 * past their kind's policy, and spaces past their cap. Format the result with `formatTidy`.
 */
export function tidy(dirs: TidyDirs, options: TidyOptions = {}): TidyReport {
  const { dryRun = true, kinds = {}, graceMs = SCRATCH_GRACE_MS, recentMs, now = Date.now() } = options;

  const folders = surveyScratch(dirs, { graceMs, now }).map((one) => ({
    ...one,
    going: one.state === 'ended' || one.state === 'kept',
  }));
  let scratchGoing = folders.filter((f) => f.going).reduce((sum, f) => sum + f.bytes, 0);
  if (!dryRun) {
    const swept = sweep(dirs, { graceMs, keptToo: true, now });
    const removed = new Set(swept.removed);
    for (const folder of folders) folder.going = removed.has(folder.path);
    scratchGoing = folders.filter((f) => f.going).reduce((sum, f) => sum + f.bytes, 0);
  }

  const managed = prune(dirs, { kinds, dryRun, recentMs, now });
  const byKind = new Map(managed.kinds.map((k) => [k.kind, k]));
  for (const kind of cacheKindsOnDisk(dirs.cache)) {
    if (!byKind.has(kind)) byKind.set(kind, measureCacheKind(dirs, kind, undefined, { recentMs, now }));
  }
  const cacheKinds = [...byKind.values()].sort((a, b) => (a.kind < b.kind ? -1 : 1));

  const spaces = pruneSpaces(dirs, { ...options.spaces, dryRun, now });

  return {
    dryRun,
    scratch: {
      root: path.resolve(dirs.tmp),
      folders,
      bytes: folders.reduce((sum, f) => sum + f.bytes, 0),
      goingBytes: scratchGoing,
    },
    cache: {
      root: dirs.cache,
      kinds: cacheKinds,
      bytes: cacheKinds.reduce((sum, k) => sum + k.bytes, 0),
      goingBytes: managed.freed,
    },
    spaces,
    freed: scratchGoing + managed.freed + spaces.goingBytes,
  };
}

const STATE_MEANING: Record<string, string> = {
  ended: 'left by processes that have ended',
  young: 'of ended processes, changed in the last minutes',
  kept: 'kept to look into, their processes ended',
  running: 'in use',
};

const pad = (text: string, width: number) => text + ' '.repeat(Math.max(0, width - text.length));
const padStart = (text: string, width: number) => ' '.repeat(Math.max(0, width - text.length)) + text;

/** A tidy report as plain lines to print. */
export function formatTidy(report: TidyReport): string {
  const lines: string[] = [];
  const goes = report.dryRun ? 'would go' : 'went';

  lines.push(`temporary folders  ${report.scratch.root}`);
  for (const state of ['ended', 'young', 'kept', 'running']) {
    const found = report.scratch.folders.filter((f) => f.state === state);
    if (!found.length) continue;
    const bytes = found.reduce((sum, f) => sum + f.bytes, 0);
    lines.push(`  ${padStart(formatBytes(bytes), 9)}  ${found.length} ${STATE_MEANING[state]}`);
  }
  if (!report.scratch.folders.length) lines.push('  nothing');

  lines.push(`cache              ${report.cache.root}`);
  for (const kind of report.cache.kinds) {
    const policy = kind.kept
      ? 'kept'
      : kind.unmanaged
        ? 'no policy'
        : [kind.capBytes !== null ? `cap ${formatBytes(kind.capBytes)}` : '', kind.ttlMs !== null ? `ttl ${formatDuration(kind.ttlMs)}` : '']
          .filter(Boolean)
          .join(', ') || 'no limit';
    lines.push(`  ${padStart(formatBytes(kind.bytes), 9)}  ${pad(kind.kind, 14)} ${policy}`.trimEnd());
    if (kind.going.length) {
      lines.push(`  ${' '.repeat(9)}  ${pad('', 14)} ${goes}: ${kind.going.length} entries, ${formatBytes(kind.goingBytes)}`);
    }
    if (kind.held) lines.push(`  ${' '.repeat(9)}  ${pad('', 14)} ${kind.held}`);
  }
  if (!report.cache.kinds.length) lines.push('  nothing');

  const cap = report.spaces.capBytes !== null ? `cap ${formatBytes(report.spaces.capBytes)}` : 'no cap';
  lines.push(`spaces             ${report.spaces.root}  (${cap})`);
  for (const one of report.spaces.list) {
    const state = one.going ? goes : one.keptWhy ? `kept: ${one.keptWhy}` : 'cache';
    lines.push(`  ${padStart(formatBytes(one.bytes), 9)}  ${pad(path.basename(one.home), 30)} ${state}`);
  }
  if (!report.spaces.list.length) lines.push('  nothing');
  if (report.spaces.held) lines.push(`  ${report.spaces.held}`);

  if (!report.dryRun) lines.push(`gave back ${formatBytes(report.freed)}`);
  else if (report.freed) lines.push(`${formatBytes(report.freed)} can be given back (run tidy with dryRun: false)`);
  else lines.push('nothing to give back');
  return lines.join('\n');
}
