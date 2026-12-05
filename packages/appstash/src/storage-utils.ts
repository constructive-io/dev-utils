import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * Small filesystem helpers shared by scratch folders, cache pruning, spaces and tidy.
 * Nothing here follows a symbolic link: a link is counted as itself, never as what it points at.
 */

/** Whether a process with this id is running, whoever owns it. */
export function alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process exists and belongs to someone else.
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function lstat(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

function readdir(p: string): fs.Dirent[] | null {
  try {
    return fs.readdirSync(p, { withFileTypes: true });
  } catch {
    return null;
  }
}

/**
 * Bytes of every file under `p` (or of `p` itself when it is not a folder), links not followed.
 * What cannot be read counts as nothing.
 */
export function sizeOf(p: string): number {
  const top = lstat(p);
  if (!top) return 0;
  if (!top.isDirectory()) return top.size;
  let total = 0;
  const stack = [p];
  while (stack.length) {
    const dir = stack.pop() as string;
    for (const entry of readdir(dir) ?? []) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else {
        total += lstat(full)?.size ?? 0;
      }
    }
  }
  return total;
}

/**
 * When `p` was last used, in epoch milliseconds: the newest of each file's access and change times
 * under it, and each folder's change time (a folder's access time moves whenever it is listed, so it
 * says nothing about use). 0 when nothing can be read.
 */
export function lastUsedOf(p: string): number {
  const top = lstat(p);
  if (!top) return 0;
  if (!top.isDirectory()) return Math.max(top.atimeMs, top.mtimeMs);
  let newest = top.mtimeMs;
  const stack = [p];
  while (stack.length) {
    const dir = stack.pop() as string;
    for (const entry of readdir(dir) ?? []) {
      const full = path.join(dir, entry.name);
      const seen = lstat(full);
      if (!seen) continue;
      if (seen.isDirectory()) {
        newest = Math.max(newest, seen.mtimeMs);
        stack.push(full);
      } else {
        newest = Math.max(newest, seen.atimeMs, seen.mtimeMs);
      }
    }
  }
  return newest;
}

/** Remove a file or folder tree. Never throws: another process may be removing it too. */
export function removeTree(p: string): void {
  try {
    fs.rmSync(p, { recursive: true, force: true });
  } catch {
    // left as it is; the caller checks whether it is gone
  }
}

/**
 * Whether anything is at `p` (links not followed). Only a confirmed absence is false: a path that
 * cannot be looked at (no permission on a folder above it) counts as there, so nothing is counted as
 * removed, or as not kept, on a guess.
 */
export function exists(p: string): boolean {
  try {
    fs.lstatSync(p);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code !== 'ENOENT' && code !== 'ENOTDIR';
  }
}

/** Bytes as a person reads them: `1.2 GB`, `340 MB`, `12 KB`, `512 B`. */
export function formatBytes(count: number): string {
  const units: Array<[string, number]> = [['TB', 40], ['GB', 30], ['MB', 20], ['KB', 10]];
  for (const [unit, power] of units) {
    const step = 2 ** power;
    if (count >= step) {
      const value = count / step;
      return `${value < 100 ? value.toFixed(1) : value.toFixed(0)} ${unit}`;
    }
  }
  return `${count} B`;
}

/** A duration as a person reads it: `7d`, `12h`, `30m`, `45s`. */
export function formatDuration(ms: number): string {
  const units: Array<[string, number]> = [['d', 86_400_000], ['h', 3_600_000], ['m', 60_000], ['s', 1000]];
  for (const [unit, size] of units) {
    if (ms >= size && ms % size === 0) return `${ms / size}${unit}`;
  }
  for (const [unit, size] of units) {
    if (ms >= size) return `${(ms / size).toFixed(1)}${unit}`;
  }
  return `${ms}ms`;
}

/** Lower-case letters, digits and single dashes, at most `max` long; '' when nothing is left. */
export function slugify(text: string, max: number): string {
  return String(text)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max)
    .replace(/-+$/g, '');
}

/** `~` and `~/…` as the home folder. */
export function expandHome(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2));
  return p;
}

/** Write JSON through a temp file in the same folder and a rename, so no reader sees half a file. */
export function writeJsonAtomic(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.tmp`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n');
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // the temp file may not exist; the original error is what matters
    }
    throw err;
  }
}

/** Block the thread for `ms` milliseconds, without spinning. */
export function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** A time as RFC 3339 in UTC with whole seconds and an explicit offset: `2026-01-02T03:04:05+00:00`. */
export function isoNow(now = Date.now()): string {
  return new Date(now).toISOString().replace(/\.\d{3}Z$/, '+00:00');
}

/** Epoch milliseconds of an RFC 3339 time, or 0 when it is missing or does not parse. */
export function parseTime(value: unknown): number {
  if (typeof value !== 'string' || value === '') return 0;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : 0;
}
