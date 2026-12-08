import * as fs from 'fs';
import * as path from 'path';

import { appstash, DIRECTORY_MODE, resolve } from './index';
import { sleepSync } from './storage-utils';

export interface ContextTargetEndpoint {
  endpoint: string;
  kind?: string;
  tags?: string[];
  metadata?: Record<string, unknown>;
}

export interface ContextConfig {
  name: string;
  endpoint: string;
  targets?: Record<string, ContextTargetEndpoint>;
  createdAt: string;
  updatedAt: string;
}

/** One endpoint family of an embedded database, e.g. its data plane and its auth plane. */
export interface ProjectApiEndpoint {
  name: string;
  kind?: string;
  url: string;
  tags?: string[];
  metadata?: Record<string, unknown>;
}

/** One database that a project uses, with the cached endpoints of that database. */
export interface ProjectApi {
  network: string;
  app: string;
  name: string;
  endpoints: ProjectApiEndpoint[];
}

/** The account that owns a project and the network it signs in to. */
export interface ProjectScope {
  userId: string;
  network: string;
}

/** A project entry in the shared store. Unknown top-level fields belong to their owning app. */
export interface ProjectEntry {
  id: string;
  name: string;
  /** Epoch milliseconds. */
  createdAt: number;
  scope: ProjectScope;
  /** The project folder path, machine-local. Core, because every tool that binds a folder writes it. */
  cwd?: string;
  /** Parent project of a worktree entry. */
  parentId?: string;
  /** Branch a worktree entry was made for. */
  branch?: string;
  apis: ProjectApi[];
  [key: string]: unknown;
}

/** A database reference in the old keyed-object store, resolved through a context file. */
export interface LegacyProjectApi {
  network: string;
  app: string;
}

/** An entry of the old keyed-object store, returned as migration input. */
export interface LegacyProjectEntry {
  id: string;
  name: string;
  apis: LegacyProjectApi[];
  [key: string]: unknown;
}

/** Shared fields to write into a project entry. Fields absent from the input stay unchanged. */
export type ProjectEntryInput = Partial<ProjectEntry>;

export interface ContextCredentials {
  token: string;
  expiresAt?: string;
  refreshToken?: string;
  /** Identity the token belongs to. */
  userId?: string;
  email?: string;
  /** Long-lived API key minted for this context, and its server-side id. */
  apiKey?: string;
  keyId?: string;
  apiKeyExpiresAt?: string;
  /** Epoch millis of the sign-in that produced these credentials. */
  signedInAt?: number;
}

/** At-rest transform for the secret fields of stored credentials (`token`, `refreshToken`, `apiKey`). */
export interface SecretCodec {
  /** Recorded on disk, so a file written by a different codec is detected. */
  name: string;
  encode(plaintext: string): string;
  decode(encoded: string): string;
}

const SECRET_FIELDS = ['token', 'refreshToken', 'apiKey'] as const;
const PLAINTEXT_CODEC = 'plaintext';

export interface Credentials {
  tokens: Record<string, ContextCredentials>;
  /** Name of the codec that encoded the secret fields. */
  codec?: string;
}

export interface GlobalSettings {
  currentContext?: string;
}

export interface ConfigStoreOptions {
  baseDir?: string;
  /**
   * Directory identity to store under, when it differs from the tool name.
   * Several CLIs that are one product pass the same `stashName`, so signing in
   * through one signs you in everywhere, while `toolName` still drives env-var
   * prefixes and the commands named in error messages. Defaults to `toolName`.
   */
  stashName?: string;
  /** At-rest transform for secret fields. Defaults to plaintext. */
  codec?: SecretCodec;
}

export interface ClientConfig {
  endpoint: string;
  headers: Record<string, string>;
}

export interface ConfigStore {
  loadSettings(): GlobalSettings;
  saveSettings(settings: GlobalSettings): void;

  createContext(name: string, options: { endpoint: string; targets?: Record<string, ContextTargetEndpoint> }): ContextConfig;
  loadContext(name: string): ContextConfig | null;
  listContexts(): ContextConfig[];
  deleteContext(name: string): boolean;
  getCurrentContext(): ContextConfig | null;
  setCurrentContext(name: string): boolean;
  getTargetEndpoint(targetName: string, contextName?: string): string | null;

  listProjects(): ProjectEntry[];
  getProject(id: string): ProjectEntry | null;
  upsertProject(id: string, entry: ProjectEntryInput): ProjectEntry;
  removeProject(id: string): boolean;
  /** Replace the whole store, for a migration pass. Every entry is validated before anything is written. */
  replaceProjects(entries: ProjectEntry[]): ProjectEntry[];
  /** Read the old keyed-object store as migration input. `null` when the file is absent or already migrated. */
  readLegacyProjects(): LegacyProjectEntry[] | null;

  setCredentials(contextName: string, creds: ContextCredentials): void;
  getCredentials(contextName: string): ContextCredentials | null;
  removeCredentials(contextName: string): boolean;
  hasValidCredentials(contextName: string): boolean;

  setVar(key: string, value: string, contextName?: string): void;
  getVar(key: string, contextName?: string): string | null;
  deleteVar(key: string, contextName?: string): boolean;
  listVars(contextName?: string): Record<string, string>;

  getClientConfig(targetName: string, contextName?: string): ClientConfig;
}

/**
 * Read stored JSON, or `fallback` when the file does not exist. A file that
 * exists but does not parse throws with the path instead of quietly resetting
 * the caller's configuration.
 */
function readJson<T>(filePath: string, fallback: T): T {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return fallback;
    throw err;
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`Malformed JSON in ${filePath}: ${(err as Error).message}`);
  }
}

/** Write JSON atomically, with mode 0600 before the rename. */
function writeJson(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: DIRECTORY_MODE });
  const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.tmp`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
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

const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 10_000;

/** Hold one file while it is read and written again, so two writers lose nothing. */
function locked<T>(filePath: string, fn: () => T): T {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: DIRECTORY_MODE });
  const lock = `${filePath}.lock`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      fs.mkdirSync(lock, { mode: DIRECTORY_MODE });
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') throw new Error(`the folder for ${filePath} is not there`);
      if (code !== 'EEXIST') throw err;
      let stale = false;
      try {
        stale = Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS;
      } catch {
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
      if (Date.now() > deadline) throw new Error(`${filePath} is locked by another writer (${lock}); remove it if no writer is running`);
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

// `\` separates paths on Windows; NUL ends a path in the system calls.
const PATH_CHARACTERS = ['/', '\\', '\0'];

/** Throw when `name` could reach a file outside the store's directory. */
export function assertContextName(name: string): void {
  if (typeof name === 'string' && name !== '' && name !== '.' && name !== '..' && !PATH_CHARACTERS.some((c) => name.includes(c))) return;
  const shown = typeof name === 'string' && name.length > 100 ? `${name.slice(0, 100)}...` : name;
  throw new Error(
    `${JSON.stringify(shown)} is not a valid context name, because a context name becomes a file name in the store. ` +
      'Use a name that is not empty, is not "." or "..", and has no "/", "\\" or NUL character.'
  );
}

const ownValue = <T>(map: Record<string, T>, key: string): T | undefined =>
  Object.hasOwn(map, key) ? map[key] : undefined;

/** A map the store writes by a caller's key; with no prototype, a key such as `__proto__` is a plain entry. */
const keyedMap = <T>(entries: Record<string, T>): Record<string, T> => Object.assign(Object.create(null), entries);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function assertProjectId(id: string): void {
  if (typeof id !== 'string' || id === '') throw new Error('A project id must be a non-empty string.');
}

function projectScopeProblem(scope: unknown): string | null {
  if (!isRecord(scope)) return 'scope must be an object.';
  if (typeof scope.userId !== 'string' || scope.userId === '') return 'scope.userId must be a non-empty string.';
  if (typeof scope.network !== 'string' || scope.network === '') return 'scope.network must be a non-empty string.';
  return null;
}

function projectApiProblem(api: unknown): string | null {
  if (!isRecord(api)) return 'must be an object.';
  if (typeof api.network !== 'string' || api.network === '') return 'must have a non-empty network string.';
  if (typeof api.app !== 'string' || api.app === '') return 'must have a non-empty app string.';
  if (typeof api.name !== 'string' || api.name === '') return 'must have a non-empty name string.';
  if (!Array.isArray(api.endpoints)) return 'must have an endpoints list.';

  for (const [index, endpoint] of api.endpoints.entries()) {
    const where = `endpoints[${index}]`;
    if (!isRecord(endpoint)) return `${where} must be an object.`;
    if (typeof endpoint.name !== 'string' || endpoint.name === '') return `${where} must have a non-empty name string.`;
    if (typeof endpoint.url !== 'string' || endpoint.url === '') return `${where} must have a non-empty url string.`;
    if (endpoint.kind !== undefined && typeof endpoint.kind !== 'string') return `${where} kind must be a string when present.`;
    if (endpoint.tags !== undefined && (!Array.isArray(endpoint.tags) || endpoint.tags.some((tag) => typeof tag !== 'string'))) {
      return `${where} tags must be a list of strings when present.`;
    }
    if (endpoint.metadata !== undefined && !isRecord(endpoint.metadata)) return `${where} metadata must be an object when present.`;
  }
  return null;
}

function projectEntryProblem(entry: unknown): string | null {
  if (!isRecord(entry)) return 'the entry must be an object.';
  if (typeof entry.id !== 'string' || entry.id === '') return 'id must be a non-empty string.';
  if (typeof entry.name !== 'string' || entry.name === '') return 'name must be a non-empty string.';
  if (typeof entry.createdAt !== 'number' || !Number.isFinite(entry.createdAt)) return 'createdAt must be a number of epoch milliseconds.';
  const scopeProblem = projectScopeProblem(entry.scope);
  if (scopeProblem) return scopeProblem;
  if (entry.parentId !== undefined && typeof entry.parentId !== 'string') return 'parentId must be a string when present.';
  if (entry.branch !== undefined && typeof entry.branch !== 'string') return 'branch must be a string when present.';
  if (entry.cwd !== undefined && (typeof entry.cwd !== 'string' || entry.cwd === '')) return 'cwd must be a non-empty string when present.';
  if (!Array.isArray(entry.apis)) return 'apis must be a list.';

  const bindings = new Set<string>();
  for (const [index, api] of entry.apis.entries()) {
    const problem = projectApiProblem(api);
    if (problem) return `apis[${index}] ${problem}`;
    const { network, app } = api as ProjectApi;
    const binding = `${network}/${app}`;
    if (bindings.has(binding)) return `apis has more than one entry for database "${app}" on network "${network}".`;
    bindings.add(binding);
  }
  return null;
}

function validateProjectEntry(entry: unknown, projectId: string, filePath: string): asserts entry is ProjectEntry {
  const problem = projectEntryProblem(entry);
  if (problem) throw new Error(`Invalid project entry "${projectId}" in ${filePath}: ${problem}`);
}

function legacyProjectEntryProblem(entry: unknown): string | null {
  if (!isRecord(entry)) return 'the entry must be an object.';
  if (typeof entry.name !== 'string' || entry.name === '') return 'name must be a non-empty string.';
  if (!Array.isArray(entry.apis)) return 'apis must be a list.';
  for (const [index, api] of entry.apis.entries()) {
    if (!isRecord(api)) return `apis[${index}] must be an object.`;
    if (typeof api.network !== 'string' || api.network === '') return `apis[${index}] must have a non-empty network string.`;
    if (typeof api.app !== 'string' || api.app === '') return `apis[${index}] must have a non-empty app string.`;
  }
  return null;
}

const definedFields = (entry: ProjectEntryInput): Record<string, unknown> =>
  Object.fromEntries(Object.entries(entry).filter(([, value]) => value !== undefined));

export function createConfigStore(toolName: string, options?: ConfigStoreOptions): ConfigStore {
  const codec = options?.codec;
  const codecName = codec?.name ?? PLAINTEXT_CODEC;
  const dirs = appstash(options?.stashName ?? toolName, { ensure: true, baseDir: options?.baseDir });

  // Directories that already exist may be readable by others; tighten only the ones this store owns.
  const owned = [dirs.root, dirs.config, dirs.cache, dirs.data, dirs.logs, resolve(dirs, 'config', 'contexts'), resolve(dirs, 'config', 'vars')];
  const skipped: string[] = [];
  for (const dir of new Set(owned)) {
    if (skipped.some((parent) => dir.startsWith(parent + path.sep))) continue;
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!stat?.isDirectory()) {
      skipped.push(dir);
      continue;
    }
    if ((stat.mode & 0o777) !== DIRECTORY_MODE) fs.chmodSync(dir, DIRECTORY_MODE);
  }

  const settingsFile = resolve(dirs, 'config', 'settings.json');
  const credentialsFile = resolve(dirs, 'config', 'credentials.json');
  const projectsFile = resolve(dirs, 'config', 'projects.json');

  function namedConfigFile(collection: 'contexts' | 'vars', name: string): string {
    assertContextName(name);
    const dir = resolve(dirs, 'config', collection);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: DIRECTORY_MODE });
    return path.join(dir, `${name}.json`);
  }

  const contextPath = (name: string) => namedConfigFile('contexts', name);
  const varsPath = (name: string) => namedConfigFile('vars', name);

  function loadSettings(): GlobalSettings {
    return readJson(settingsFile, {});
  }

  function saveSettings(settings: GlobalSettings): void {
    writeJson(settingsFile, settings);
  }

  function loadContext(name: string): ContextConfig | null {
    return readJson(contextPath(name), null);
  }

  function createContext(name: string, options: { endpoint: string; targets?: Record<string, ContextTargetEndpoint> }): ContextConfig {
    const filePath = contextPath(name);
    return locked(filePath, () => {
      const now = new Date().toISOString();
      const existing = readJson<Record<string, unknown> | null>(filePath, null);
      // A context that exists keeps its creation time and any field a newer writer added.
      const context = {
        ...(existing ?? {}),
        name,
        endpoint: options.endpoint,
        createdAt: (existing?.createdAt as string | undefined) ?? now,
        updatedAt: now,
      } as ContextConfig;
      if (options.targets) context.targets = options.targets;
      else delete context.targets;
      writeJson(filePath, context);
      return context;
    });
  }

  function readProjectsRoot(): Record<string, unknown> {
    const stored = readJson<unknown>(projectsFile, { projects: [] });
    if (!isRecord(stored)) throw new Error(`Invalid projects store in ${projectsFile}: the top level must be an object.`);
    if (!Object.hasOwn(stored, 'projects')) {
      if (Object.keys(stored).length === 0) return { projects: [] };
      throw new Error(
        `The projects store in ${projectsFile} is in the old keyed-object form. ` +
          'Read it with readLegacyProjects() and write the migrated entries back with replaceProjects().'
      );
    }
    if (!Array.isArray(stored.projects)) throw new Error(`Invalid projects store in ${projectsFile}: projects must be a list.`);
    return stored;
  }

  /** Valid entries only. An invalid entry is reported and skipped, never thrown. */
  function loadProjects(): ProjectEntry[] {
    const entries: ProjectEntry[] = [];
    for (const [index, entry] of (readProjectsRoot().projects as unknown[]).entries()) {
      const problem = projectEntryProblem(entry);
      if (problem) {
        const label = isRecord(entry) && typeof entry.id === 'string' ? entry.id : `at index ${index}`;
        console.warn(`Skipping invalid project entry "${label}" in ${projectsFile}: ${problem}`);
        continue;
      }
      entries.push(entry as ProjectEntry);
    }
    return entries;
  }

  function listProjects(): ProjectEntry[] {
    return loadProjects();
  }

  function getProject(id: string): ProjectEntry | null {
    assertProjectId(id);
    return loadProjects().find((entry) => entry.id === id) ?? null;
  }

  function upsertProject(id: string, entry: ProjectEntryInput): ProjectEntry {
    assertProjectId(id);
    return locked(projectsFile, () => {
      const root = readProjectsRoot();
      const entries = root.projects as unknown[];
      const index = entries.findIndex((item) => isRecord(item) && item.id === id);
      const merged = {
        ...(index === -1 ? {} : (entries[index] as Record<string, unknown>)),
        ...definedFields(entry),
        id,
      } as ProjectEntry;
      if (merged.createdAt === undefined) merged.createdAt = Date.now();
      validateProjectEntry(merged, id, projectsFile);
      if (index === -1) entries.push(merged);
      else entries[index] = merged;
      writeJson(projectsFile, { ...root, projects: entries });
      return merged;
    });
  }

  function removeProject(id: string): boolean {
    assertProjectId(id);
    return locked(projectsFile, () => {
      const root = readProjectsRoot();
      const entries = root.projects as unknown[];
      const index = entries.findIndex((item) => isRecord(item) && item.id === id);
      if (index === -1) return false;
      entries.splice(index, 1);
      writeJson(projectsFile, { ...root, projects: entries });
      return true;
    });
  }

  function replaceProjects(entries: ProjectEntry[]): ProjectEntry[] {
    return locked(projectsFile, () => {
      const ids = new Set<string>();
      for (const [index, entry] of entries.entries()) {
        const label = isRecord(entry) && typeof entry.id === 'string' && entry.id !== '' ? entry.id : `at index ${index}`;
        const problem = projectEntryProblem(entry);
        if (problem) throw new Error(`Invalid project entry "${label}" in ${projectsFile}: ${problem}`);
        if (ids.has(entry.id)) throw new Error(`Invalid project entry "${entry.id}" in ${projectsFile}: the id appears more than once.`);
        ids.add(entry.id);
      }
      const existing = readJson<unknown>(projectsFile, null);
      const root = isRecord(existing) && Object.hasOwn(existing, 'projects') ? existing : {};
      writeJson(projectsFile, { ...root, projects: entries });
      return entries;
    });
  }

  /** The pre-array store: one object keyed by project id, each entry holding database references. */
  function readLegacyProjects(): LegacyProjectEntry[] | null {
    const stored = readJson<unknown>(projectsFile, null);
    if (stored === null) return null;
    if (!isRecord(stored)) throw new Error(`Invalid projects store in ${projectsFile}: the top level must be an object.`);
    if (Object.hasOwn(stored, 'projects')) return null;

    const entries: LegacyProjectEntry[] = [];
    for (const [key, value] of Object.entries(stored)) {
      const problem = legacyProjectEntryProblem(value);
      if (problem) {
        console.warn(`Skipping invalid legacy project entry "${key}" in ${projectsFile}: ${problem}`);
        continue;
      }
      entries.push({ ...(value as Record<string, unknown>), id: key } as LegacyProjectEntry);
    }
    return entries;
  }

  function listContexts(): ContextConfig[] {
    const contextsDir = resolve(dirs, 'config', 'contexts');
    if (!fs.existsSync(contextsDir)) return [];
    return fs
      .readdirSync(contextsDir)
      .filter((file) => file.endsWith('.json'))
      .map((file) => readJson<ContextConfig | null>(path.join(contextsDir, file), null))
      .filter((ctx): ctx is ContextConfig => ctx !== null);
  }

  function deleteContext(name: string): boolean {
    const filePath = contextPath(name);
    if (!fs.existsSync(filePath)) return false;
    fs.unlinkSync(filePath);
    const settings = loadSettings();
    if (settings.currentContext === name) {
      settings.currentContext = undefined;
      saveSettings(settings);
    }
    return true;
  }

  function getCurrentContext(): ContextConfig | null {
    const name = loadSettings().currentContext;
    return name ? loadContext(name) : null;
  }

  function setCurrentContext(name: string): boolean {
    if (!loadContext(name)) return false;
    saveSettings({ ...loadSettings(), currentContext: name });
    return true;
  }

  /** Map the secret fields of one entry through `transform`. */
  function mapSecrets(creds: ContextCredentials, transform: (value: string) => string): ContextCredentials {
    const mapped: ContextCredentials = { ...creds };
    for (const field of SECRET_FIELDS) {
      const value = mapped[field];
      if (typeof value === 'string') mapped[field] = transform(value);
    }
    return mapped;
  }

  /** Stored credentials, still encoded. */
  function loadCredentials(): Credentials {
    const credentials = readJson<Credentials>(credentialsFile, { tokens: {} });
    credentials.tokens = keyedMap(credentials.tokens);
    const fileCodec = credentials.codec ?? PLAINTEXT_CODEC;
    if (Object.keys(credentials.tokens).length > 0 && fileCodec !== codecName) {
      throw new Error(
        `Credentials in ${credentialsFile} were written with the "${fileCodec}" codec, ` +
          `but this store uses "${codecName}". Sign in again to rewrite them.`
      );
    }
    return credentials;
  }

  function saveCredentials(credentials: Credentials): void {
    writeJson(credentialsFile, { ...credentials, codec: codecName });
  }

  function setCredentials(contextName: string, creds: ContextCredentials): void {
    assertContextName(contextName);
    const credentials = loadCredentials();
    credentials.tokens[contextName] = codec ? mapSecrets(creds, codec.encode) : creds;
    saveCredentials(credentials);
  }

  function getCredentials(contextName: string): ContextCredentials | null {
    assertContextName(contextName);
    const stored = ownValue(loadCredentials().tokens, contextName);
    return stored ? (codec ? mapSecrets(stored, codec.decode) : stored) : null;
  }

  function removeCredentials(contextName: string): boolean {
    assertContextName(contextName);
    const credentials = loadCredentials();
    if (!ownValue(credentials.tokens, contextName)) return false;
    delete credentials.tokens[contextName];
    saveCredentials(credentials);
    return true;
  }

  function validCredentials(contextName: string): ContextCredentials | null {
    const creds = getCredentials(contextName);
    if (!creds?.token) return null;
    if (creds.expiresAt && new Date(creds.expiresAt) <= new Date()) return null;
    return creds;
  }

  function hasValidCredentials(contextName: string): boolean {
    return validCredentials(contextName) !== null;
  }

  function endpointFor(context: ContextConfig, targetName: string): string {
    const target = context.targets && ownValue(context.targets, targetName);
    return target ? target.endpoint : context.endpoint;
  }

  function getTargetEndpoint(targetName: string, contextName?: string): string | null {
    const context = contextName ? loadContext(contextName) : getCurrentContext();
    return context ? endpointFor(context, targetName) : null;
  }

  function loadVars(contextName: string): Record<string, string> {
    return keyedMap(readJson<Record<string, string>>(varsPath(contextName), {}));
  }

  function saveVars(contextName: string, vars: Record<string, string>): void {
    writeJson(varsPath(contextName), vars);
  }

  function resolveContextName(contextName?: string): string | null {
    if (contextName) {
      assertContextName(contextName);
      return contextName;
    }
    return loadSettings().currentContext || null;
  }

  function setVar(key: string, value: string, contextName?: string): void {
    const name = resolveContextName(contextName);
    if (!name) throw new Error('No active context. Run "context create" or "context use" first.');
    const vars = loadVars(name);
    vars[key] = value;
    saveVars(name, vars);
  }

  function getVar(key: string, contextName?: string): string | null {
    const name = resolveContextName(contextName);
    return name ? (ownValue(loadVars(name), key) ?? null) : null;
  }

  function deleteVar(key: string, contextName?: string): boolean {
    const name = resolveContextName(contextName);
    if (!name) return false;
    const vars = loadVars(name);
    if (!Object.hasOwn(vars, key)) return false;
    delete vars[key];
    saveVars(name, vars);
    return true;
  }

  function listVars(contextName?: string): Record<string, string> {
    const name = resolveContextName(contextName);
    return name ? { ...loadVars(name) } : {};
  }

  function getClientConfig(targetName: string, contextName?: string): ClientConfig {
    const envPrefix = toolName.toUpperCase().replace(/[^A-Z0-9]/g, '_');
    const targetSuffix = targetName.toUpperCase().replace(/[^A-Z0-9]/g, '_');
    const context = contextName ? loadContext(contextName) : getCurrentContext();

    if (context) {
      const endpoint = endpointFor(context, targetName);
      if (endpoint) {
        const creds = validCredentials(context.name);
        return {
          endpoint,
          headers: creds?.token ? { Authorization: `Bearer ${creds.token}` } : {},
        };
      }
    }

    const envEndpoint = process.env[`${envPrefix}_${targetSuffix}_ENDPOINT`] || process.env[`${envPrefix}_ENDPOINT`];
    if (envEndpoint) {
      const envToken = process.env[`${envPrefix}_TOKEN`];
      return {
        endpoint: envEndpoint,
        headers: envToken ? { Authorization: `Bearer ${envToken}` } : {},
      };
    }

    throw new Error(
      `No configuration found for target "${targetName}". ` +
        `Set up a context with "${toolName} context create" and authenticate with "${toolName} auth", ` +
        `or set ${envPrefix}_${targetSuffix}_ENDPOINT and ${envPrefix}_TOKEN environment variables.`
    );
  }

  return {
    loadSettings,
    saveSettings,
    createContext,
    loadContext,
    listContexts,
    deleteContext,
    getCurrentContext,
    setCurrentContext,
    getTargetEndpoint,
    listProjects,
    getProject,
    upsertProject,
    removeProject,
    replaceProjects,
    readLegacyProjects,
    setCredentials,
    getCredentials,
    removeCredentials,
    hasValidCredentials,
    setVar,
    getVar,
    deleteVar,
    listVars,
    getClientConfig,
  };
}
