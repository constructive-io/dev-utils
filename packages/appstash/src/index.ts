import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/** Result from appstash() containing all resolved directory paths. */
export interface AppStashResult {
  /** Root directory: ~/.<tool> */
  root: string;
  /** Config directory: ~/.<tool>/config */
  config: string;
  /** Cache directory: ~/.<tool>/cache */
  cache: string;
  /** Data directory: ~/.<tool>/data */
  data: string;
  /** Logs directory: ~/.<tool>/logs */
  logs: string;
  /** Temp directory: /tmp/<tool> */
  tmp: string;
  /** True if XDG or tmp fallback was used during ensure */
  usedFallback?: boolean;
}

/** Options for appstash(). */
export interface AppStashOptions {
  /** Base directory (defaults to APPSTASH_BASE_DIR env var, then os.homedir()) */
  baseDir?: string;
  /** Use XDG fallback if home fails (default: true) */
  useXdgFallback?: boolean;
  /** Automatically create directories (default: false) */
  ensure?: boolean;
  /** Root for temp directory (defaults to os.tmpdir()) */
  tmpRoot?: string;
}

/** Result from ensure() containing created directories. */
export interface EnsureResult {
  /** Directories that were created */
  created: string[];
  /** True if XDG or tmp fallback was used */
  usedFallback: boolean;
}

/** Directories appstash creates are private to the user, as the XDG base directory spec asks. */
export const DIRECTORY_MODE = 0o700;

function getHomeDir(): string | null {
  try {
    const home = os.homedir();
    return home && home !== '/' ? home : null;
  } catch {
    return null;
  }
}

function getXdgDirs(): { config: string; cache: string; data: string; state: string } | null {
  const home = getHomeDir();
  const dirs = {
    config: process.env.XDG_CONFIG_HOME || (home ? path.join(home, '.config') : undefined),
    cache: process.env.XDG_CACHE_HOME || (home ? path.join(home, '.cache') : undefined),
    data: process.env.XDG_DATA_HOME || (home ? path.join(home, '.local', 'share') : undefined),
    state: process.env.XDG_STATE_HOME || (home ? path.join(home, '.local', 'state') : undefined),
  };
  return dirs.config && dirs.cache && dirs.data && dirs.state
    ? (dirs as { config: string; cache: string; data: string; state: string })
    : null;
}

function directoryTree(root: string, tmp: string): AppStashResult {
  return {
    root,
    config: path.join(root, 'config'),
    cache: path.join(root, 'cache'),
    data: path.join(root, 'data'),
    logs: path.join(root, 'logs'),
    tmp,
  };
}

function primaryDirs(tool: string, base: string, tmpRoot: string): AppStashResult {
  return directoryTree(path.join(base, `.${tool}`), path.join(tmpRoot, tool));
}

function xdgDirs(tool: string, xdg: NonNullable<ReturnType<typeof getXdgDirs>>, tmpRoot: string): AppStashResult {
  const config = path.join(xdg.config, tool);
  return {
    root: config,
    config,
    cache: path.join(xdg.cache, tool),
    data: path.join(xdg.data, tool),
    logs: path.join(xdg.state, tool, 'logs'),
    tmp: path.join(tmpRoot, tool),
  };
}

function tmpDirs(tool: string, tmpRoot: string): AppStashResult {
  const root = path.join(tmpRoot, tool);
  return directoryTree(root, root);
}

function persistentDirs(dirs: AppStashResult): string[] {
  return [...new Set([dirs.root, dirs.config, dirs.cache, dirs.data, dirs.logs])];
}

function createPersistentDirs(dirs: AppStashResult, created: string[]): void {
  for (const dir of persistentDirs(dirs)) {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: DIRECTORY_MODE });
      created.push(dir);
    }
  }
}

/**
 * Resolve application directories for a tool.
 *
 * Primary: ~/.<tool>/{config,cache,data,logs}. When directory creation fails,
 * appstash tries XDG and then the system temp directory. Directory resolution
 * itself never throws.
 */
export function appstash(tool: string, options: AppStashOptions = {}): AppStashResult {
  const { baseDir, useXdgFallback = true, ensure: ensureNow = false, tmpRoot = os.tmpdir() } = options;
  const candidates: AppStashResult[] = [];
  const base = baseDir || process.env.APPSTASH_BASE_DIR || getHomeDir();

  if (base) candidates.push(primaryDirs(tool, base, tmpRoot));
  if (useXdgFallback) {
    const xdg = getXdgDirs();
    if (xdg) candidates.push(xdgDirs(tool, xdg, tmpRoot));
  }
  candidates.push(tmpDirs(tool, tmpRoot));

  if (!ensureNow) return base ? candidates[0] : { ...candidates[0], usedFallback: true };

  for (const [index, candidate] of candidates.entries()) {
    try {
      createPersistentDirs(candidate, []);
      return { ...candidate, usedFallback: index > 0 };
    } catch {
      // Try the next fallback. If every candidate fails, the tmp paths are still valid return values.
    }
  }
  return { ...candidates[candidates.length - 1], usedFallback: true };
}

/**
 * Ensure directories exist, creating them if needed. Never throws; a failure
 * reports usedFallback so callers can resolve a fresh fallback with appstash().
 */
export function ensure(dirs: AppStashResult): EnsureResult {
  const created: string[] = [];
  try {
    createPersistentDirs(dirs, created);
    return { created, usedFallback: false };
  } catch {
    return { created, usedFallback: true };
  }
}

/** Resolve a path within a specific directory kind. */
export function resolve(
  dirs: AppStashResult,
  kind: 'config' | 'cache' | 'data' | 'logs' | 'tmp',
  ...parts: string[]
): string {
  return path.join(dirs[kind], ...parts);
}

export type {
  ClientConfig,
  ConfigStore,
  ConfigStoreOptions,
  ContextConfig,
  ContextCredentials,
  ContextTargetEndpoint,
  Credentials,
  GlobalSettings,
  LegacyProjectApi,
  LegacyProjectEntry,
  ProjectApi,
  ProjectApiEndpoint,
  ProjectEntry,
  ProjectEntryInput,
  ProjectScope,
  SecretCodec,
} from './config-store';
export { assertContextName, createConfigStore } from './config-store';
export type { CacheDirs, CacheEntry, CacheKindReport, CachePolicy, PruneOptions, PruneReport } from './prune';
export { assertKindName, CACHE_RECENT_MS, cacheEntryKept, measureCacheKind, prune, SPACES_FOLDER } from './prune';
export type { Scratch, ScratchDirs, ScratchLeftover, ScratchOptions, ScratchState, SweepOptions, SweepResult } from './scratch';
export {
  KEPT_MARKER,
  scratch,
  SCRATCH_GRACE_MS,
  SCRATCH_NAME,
  SCRATCH_SWEEP_EVERY_MS,
  scratchRoot,
  scratchWhat,
  surveyScratch,
  sweep,
  sweepNowAndThen,
  SWEPT_STAMP,
  withScratch,
} from './scratch';
export type {
  PruneSpacesOptions,
  SpaceDirs,
  SpaceInfo,
  SpaceMadeBy,
  SpaceOptions,
  SpaceRecord,
  SpacesReport,
} from './spaces';
export {
  adoptSpace,
  detectMadeBy,
  getSpace,
  keepSpace,
  listSpaces,
  pruneSpaces,
  recordMade,
  space,
  SPACE_FOLDER_NAME,
  SPACE_RECENT_MS,
  SPACE_RECORD,
  SPACE_REMAKE_LIMIT,
  SPACE_VERSION,
  spaceSlug,
  spacesRoot,
  touchSpace,
  unkeepSpace,
} from './spaces';
export { alive, formatBytes, formatDuration, sizeOf } from './storage-utils';
export type { TidyDirs, TidyOptions, TidyReport } from './tidy';
export { formatTidy, tidy } from './tidy';
