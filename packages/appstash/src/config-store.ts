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

/** One endpoint of an app on a network, e.g. its data plane and its auth plane. */
export interface ContextAppEndpoint {
  name: string;
  kind?: string;
  url: string;
  tags?: string[];
  metadata?: Record<string, unknown>;
}

/** An app (a database) on a network, keyed by database id inside that network's context. */
export interface ContextApp {
  id: string;
  name: string;
  ownerId?: string;
  endpoints: ContextAppEndpoint[];
  metadata?: Record<string, unknown>;
}

export interface ContextConfig {
  name: string;
  endpoint: string;
  targets?: Record<string, ContextTargetEndpoint>;
  apps?: ContextApp[];
  createdAt: string;
  updatedAt: string;
}

/** One database that a project uses on one network. */
export interface ProjectApi {
  network: string;
  app: string;
}

/** A project entry in the shared store. Unknown top-level fields belong to their owning app. */
export interface ProjectEntry {
  id: string;
  name: string;
  apis: ProjectApi[];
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

  upsertContextApp(contextName: string, app: ContextApp): ContextConfig;
  removeContextApp(contextName: string, id: string): ContextConfig;

  listProjects(): ProjectEntry[];
  getProject(id: string): ProjectEntry | null;
  upsertProject(id: string, entry: ProjectEntryInput): ProjectEntry;
  removeProject(id: string): boolean;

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

function projectEntryProblem(entry: unknown): string | null {
  if (!isRecord(entry)) return 'the entry must be an object.';
  if (typeof entry.id !== 'string' || entry.id === '') return 'id must be a non-empty string.';
  if (typeof entry.name !== 'string' || entry.name === '') return 'name must be a non-empty string.';
  if (!Array.isArray(entry.apis)) return 'apis must be a list.';

  const networks = new Set<string>();
  for (const [index, api] of entry.apis.entries()) {
    const where = `apis[${index}]`;
    if (!isRecord(api)) return `${where} must be an object.`;
    if (typeof api.network !== 'string' || api.network === '') return `${where} must have a non-empty network string.`;
    if (typeof api.app !== 'string' || api.app === '') return `${where} must have a non-empty app string.`;
    if (networks.has(api.network)) return `apis has more than one entry for network "${api.network}".`;
    networks.add(api.network);
  }
  return null;
}

function validateProjectEntry(entry: unknown, projectId: string, filePath: string): asserts entry is ProjectEntry {
  const problem = projectEntryProblem(entry);
  if (problem) throw new Error(`Invalid project entry "${projectId}" in ${filePath}: ${problem}`);
}

function contextAppProblem(app: unknown): string | null {
  if (!isRecord(app)) return 'the app must be an object.';
  if (typeof app.id !== 'string' || app.id === '') return 'id must be a non-empty string.';
  if (typeof app.name !== 'string' || app.name === '') return 'name must be a non-empty string.';
  if (app.ownerId !== undefined && typeof app.ownerId !== 'string') return 'ownerId must be a string when present.';
  if (app.metadata !== undefined && !isRecord(app.metadata)) return 'metadata must be an object when present.';
  if (!Array.isArray(app.endpoints)) return 'endpoints must be a list.';

  for (const [index, endpoint] of app.endpoints.entries()) {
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

function validateContextApp(app: unknown, contextName: string, filePath: string): asserts app is ContextApp {
  const problem = contextAppProblem(app);
  if (problem) throw new Error(`Invalid context app for context "${contextName}" in ${filePath}: ${problem}`);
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
      const endpointChanged = existing !== null && existing.endpoint !== options.endpoint;
      // A context that exists keeps its creation time and any field a newer writer added.
      const context = {
        ...(existing ?? {}),
        name,
        endpoint: options.endpoint,
        createdAt: (existing?.createdAt as string | undefined) ?? now,
        updatedAt: now,
      } as ContextConfig;
      if (endpointChanged) delete context.apps;
      if (options.targets) context.targets = options.targets;
      else delete context.targets;
      writeJson(filePath, context);
      return context;
    });
  }

  function updateContextApps(
    contextName: string,
    missingMessage: string,
    update: (apps: ContextApp[]) => ContextApp[]
  ): ContextConfig {
    const filePath = contextPath(contextName);
    return locked(filePath, () => {
      const context = loadContext(contextName);
      if (!context) throw new Error(missingMessage);
      const storedApps = Array.isArray(context.apps) ? context.apps : [];
      const updated: ContextConfig = { ...context, apps: update(storedApps), updatedAt: new Date().toISOString() };
      writeJson(filePath, updated);
      return updated;
    });
  }

  /** Add an app to a context, or replace the app with the same id. */
  function upsertContextApp(contextName: string, app: ContextApp): ContextConfig {
    validateContextApp(app, contextName, contextPath(contextName));
    return updateContextApps(
      contextName,
      `No context named "${contextName}" is stored, so the app could not be added to it.`,
      (stored) => {
        const apps = [...stored];
        const index = apps.findIndex((entry) => entry.id === app.id);
        if (index === -1) apps.push(app);
        else apps[index] = app;
        return apps;
      }
    );
  }

  /** Drop an app from a context by its database id. */
  function removeContextApp(contextName: string, id: string): ContextConfig {
    return updateContextApps(
      contextName,
      `No context named "${contextName}" is stored, so no app could be removed from it.`,
      (apps) => apps.filter((entry) => entry.id !== id)
    );
  }

  function readProjectsStore(): Record<string, unknown> {
    const stored = readJson<unknown>(projectsFile, {});
    if (!isRecord(stored)) throw new Error(`Invalid projects store in ${projectsFile}: the top level must be an object.`);
    return stored;
  }

  function loadProjects(): Record<string, ProjectEntry> {
    const projects: Record<string, ProjectEntry> = Object.create(null);
    for (const [key, entry] of Object.entries(readProjectsStore())) {
      const problem = projectEntryProblem(entry);
      if (problem) {
        console.warn(`Skipping invalid project entry "${key}" in ${projectsFile}: ${problem}`);
        continue;
      }
      projects[key] = { ...(entry as ProjectEntry), id: key };
    }
    return projects;
  }

  function saveProjects(projects: Record<string, unknown>): void {
    writeJson(projectsFile, keyedMap(projects));
  }

  function listProjects(): ProjectEntry[] {
    return Object.values(loadProjects());
  }

  function getProject(id: string): ProjectEntry | null {
    assertProjectId(id);
    return ownValue(loadProjects(), id) ?? null;
  }

  function upsertProject(id: string, entry: ProjectEntryInput): ProjectEntry {
    assertProjectId(id);
    return locked(projectsFile, () => {
      const projects = readProjectsStore();
      const existing = ownValue(projects, id);
      const merged = {
        ...(isRecord(existing) ? existing : {}),
        ...definedFields(entry),
        id,
      } as ProjectEntry;
      validateProjectEntry(merged, id, projectsFile);
      projects[id] = merged;
      saveProjects(projects);
      return merged;
    });
  }

  function removeProject(id: string): boolean {
    assertProjectId(id);
    return locked(projectsFile, () => {
      const projects = readProjectsStore();
      if (!ownValue(projects, id)) return false;
      delete projects[id];
      saveProjects(projects);
      return true;
    });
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
    upsertContextApp,
    removeContextApp,
    listProjects,
    getProject,
    upsertProject,
    removeProject,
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
