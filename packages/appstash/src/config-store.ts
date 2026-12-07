import * as fs from 'fs';
import * as path from 'path';

import { appstash, DIRECTORY_MODE, resolve } from './index';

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

/**
 * An app (a database) on a network, listed inside that network's context.
 * Keyed by the database id, with the database name for display and lookup.
 */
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

/**
 * At-rest transform for the secret-bearing fields of stored credentials
 * (`token`, `refreshToken`, `apiKey`). Hosts with a keychain supply one — e.g.
 * Electron `safeStorage` — so the same on-disk layout can be encrypted without
 * the store knowing how. `decode` receives exactly what `encode` produced.
 */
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
   * Several CLIs that are one product — a generated SDK CLI, an agent CLI, a
   * desktop app — pass the same `stashName`, so signing in through one signs
   * you in everywhere, while `toolName` still drives env-var prefixes and the
   * commands named in error messages. Defaults to `toolName`.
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
 * exists but does not parse is a real problem — a half-written credential file,
 * a hand-edit gone wrong — so it throws with the path instead of quietly
 * resetting the caller's configuration.
 */
function readJson<T>(filePath: string, fallback: T): T {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return JSON.parse(JSON.stringify(fallback));
    }
    throw err;
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`Malformed JSON in ${filePath}: ${(err as Error).message}`);
  }
}

/**
 * Write JSON atomically: a temp file in the destination directory, then
 * `rename`. A crash or a concurrent reader mid-write can never observe a
 * truncated file. `mode` is applied to the temp file before the rename so the
 * contents are never briefly world-readable.
 */
function writeJson(filePath: string, data: unknown, mode = 0o600): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: DIRECTORY_MODE });
  const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.tmp`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode });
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

// `\` separates paths on Windows; NUL ends a path in the system calls.
const PATH_CHARACTERS = ['/', '\\', '\0'];

/**
 * Throws when `name` could reach a file outside the store's directory, because a context name becomes part of a
 * file path. Any other name is the caller's choice.
 */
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertProjectId(id: string): void {
  if (typeof id === 'string' && id !== '') return;
  throw new Error('A project id must be a non-empty string.');
}

function validateProjectApi(api: unknown, index: number, projectId: string, filePath: string): asserts api is ProjectApi {
  const where = `Invalid project entry "${projectId}" in ${filePath}: apis[${index}]`;
  if (!isRecord(api)) {
    throw new Error(`${where} must be an object.`);
  }
  if (typeof api.network !== 'string' || api.network === '') {
    throw new Error(`${where} must have a non-empty network string.`);
  }
  if (typeof api.app !== 'string' || api.app === '') {
    throw new Error(`${where} must have a non-empty app string.`);
  }
}

function validateProjectEntry(entry: unknown, projectId: string, filePath: string): asserts entry is ProjectEntry {
  const where = `Invalid project entry "${projectId}" in ${filePath}:`;
  if (!isRecord(entry)) {
    throw new Error(`${where} the entry must be an object.`);
  }
  if (typeof entry.id !== 'string' || entry.id === '') {
    throw new Error(`${where} id must be a non-empty string.`);
  }
  if (typeof entry.name !== 'string' || entry.name === '') {
    throw new Error(`${where} name must be a non-empty string.`);
  }
  if (!Array.isArray(entry.apis)) {
    throw new Error(`${where} apis must be a list.`);
  }
  const networks = new Set<string>();
  entry.apis.forEach((api, index) => {
    validateProjectApi(api, index, projectId, filePath);
    if (networks.has(api.network)) {
      throw new Error(`${where} apis has more than one entry for network "${api.network}".`);
    }
    networks.add(api.network);
  });
}

function definedFields(entry: ProjectEntryInput): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(entry)) {
    if (value !== undefined) fields[key] = value;
  }
  return fields;
}

export function createConfigStore(toolName: string, options?: ConfigStoreOptions): ConfigStore {
  const stashName = options?.stashName ?? toolName;
  const codec = options?.codec;
  const codecName = codec?.name ?? PLAINTEXT_CODEC;
  const dirs = appstash(stashName, { ensure: true, baseDir: options?.baseDir });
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

  function settingsPath(): string {
    return resolve(dirs, 'config', 'settings.json');
  }

  function credentialsPath(): string {
    return resolve(dirs, 'config', 'credentials.json');
  }

  function projectsPath(): string {
    return resolve(dirs, 'config', 'projects.json');
  }

  function contextPath(name: string): string {
    assertContextName(name);
    const contextsDir = resolve(dirs, 'config', 'contexts');
    if (!fs.existsSync(contextsDir)) {
      fs.mkdirSync(contextsDir, { recursive: true, mode: DIRECTORY_MODE });
    }
    return path.join(contextsDir, `${name}.json`);
  }

  function loadSettings(): GlobalSettings {
    return readJson<GlobalSettings>(settingsPath(), {});
  }

  function saveSettings(settings: GlobalSettings): void {
    writeJson(settingsPath(), settings);
  }

  function loadContext(name: string): ContextConfig | null {
    return readJson<ContextConfig | null>(contextPath(name), null);
  }

  function createContext(name: string, options: { endpoint: string; targets?: Record<string, ContextTargetEndpoint> }): ContextConfig {
    const now = new Date().toISOString();
    const filePath = contextPath(name);
    const existing = readJson<Record<string, unknown> | null>(filePath, null);
    // A context that exists keeps its apps, its creation time, and any field a newer writer added.
    const context = {
      ...(existing ?? {}),
      name,
      endpoint: options.endpoint,
      createdAt: (existing?.createdAt as string | undefined) ?? now,
      updatedAt: now,
    } as ContextConfig;
    if (options.targets) {
      context.targets = options.targets;
    } else {
      delete context.targets;
    }
    writeJson(filePath, context);
    return context;
  }

  /** Add an app to a context, or replace the app with the same id. */
  function upsertContextApp(contextName: string, app: ContextApp): ContextConfig {
    const context = loadContext(contextName);
    if (!context) {
      throw new Error(`No context named "${contextName}" is stored, so the app could not be added to it.`);
    }
    const apps = Array.isArray(context.apps) ? [...context.apps] : [];
    const index = apps.findIndex((entry) => entry.id === app.id);
    if (index === -1) {
      apps.push(app);
    } else {
      apps[index] = app;
    }
    const updated: ContextConfig = { ...context, apps, updatedAt: new Date().toISOString() };
    writeJson(contextPath(contextName), updated);
    return updated;
  }

  /** Drop an app from a context by its database id. */
  function removeContextApp(contextName: string, id: string): ContextConfig {
    const context = loadContext(contextName);
    if (!context) {
      throw new Error(`No context named "${contextName}" is stored, so no app could be removed from it.`);
    }
    const apps = (context.apps ?? []).filter((entry) => entry.id !== id);
    const updated: ContextConfig = { ...context, apps, updatedAt: new Date().toISOString() };
    writeJson(contextPath(contextName), updated);
    return updated;
  }

  function loadProjects(): Record<string, ProjectEntry> {
    const filePath = projectsPath();
    const stored = readJson<unknown>(filePath, {});
    if (!isRecord(stored)) {
      throw new Error(`Invalid projects store in ${filePath}: the top level must be an object.`);
    }
    const projects: Record<string, ProjectEntry> = Object.create(null);
    for (const [key, entry] of Object.entries(stored)) {
      validateProjectEntry(entry, key, filePath);
      projects[key] = { ...entry, id: key };
    }
    return projects;
  }

  function saveProjects(projects: Record<string, ProjectEntry>): void {
    writeJson(projectsPath(), keyedMap(projects));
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
    const filePath = projectsPath();
    const projects = loadProjects();
    const merged = {
      ...(ownValue(projects, id) ?? {}),
      ...definedFields(entry),
      id,
    } as ProjectEntry;
    validateProjectEntry(merged, id, filePath);
    projects[id] = merged;
    saveProjects(projects);
    return merged;
  }

  function removeProject(id: string): boolean {
    assertProjectId(id);
    const projects = loadProjects();
    if (!ownValue(projects, id)) return false;
    delete projects[id];
    saveProjects(projects);
    return true;
  }

  function listContexts(): ContextConfig[] {
    const contextsDir = resolve(dirs, 'config', 'contexts');
    if (!fs.existsSync(contextsDir)) {
      return [];
    }
    return fs
      .readdirSync(contextsDir)
      .filter(f => f.endsWith('.json'))
      .map(f => readJson<ContextConfig | null>(path.join(contextsDir, f), null))
      .filter((ctx): ctx is ContextConfig => ctx !== null);
  }

  function deleteContext(name: string): boolean {
    const p = contextPath(name);
    if (fs.existsSync(p)) {
      fs.unlinkSync(p);
      const settings = loadSettings();
      if (settings.currentContext === name) {
        settings.currentContext = undefined;
        saveSettings(settings);
      }
      return true;
    }
    return false;
  }

  function getCurrentContext(): ContextConfig | null {
    const settings = loadSettings();
    if (settings.currentContext) {
      return loadContext(settings.currentContext);
    }
    return null;
  }

  function setCurrentContext(name: string): boolean {
    const context = loadContext(name);
    if (!context) {
      return false;
    }
    const settings = loadSettings();
    settings.currentContext = name;
    saveSettings(settings);
    return true;
  }

  /** Map the secret fields of one entry through `transform`. */
  function mapSecrets(
    creds: ContextCredentials,
    transform: (value: string) => string
  ): ContextCredentials {
    const mapped: ContextCredentials = { ...creds };
    for (const field of SECRET_FIELDS) {
      const value = mapped[field];
      if (typeof value === 'string') mapped[field] = transform(value);
    }
    return mapped;
  }

  /** Stored credentials, still encoded. */
  function loadCredentials(): Credentials {
    const credentials = readJson<Credentials>(credentialsPath(), { tokens: {} });
    credentials.tokens = keyedMap(credentials.tokens);
    const fileCodec = credentials.codec ?? PLAINTEXT_CODEC;
    if (Object.keys(credentials.tokens).length > 0 && fileCodec !== codecName) {
      throw new Error(
        `Credentials in ${credentialsPath()} were written with the "${fileCodec}" codec, ` +
        `but this store uses "${codecName}". Sign in again to rewrite them.`
      );
    }
    return credentials;
  }

  function saveCredentials(credentials: Credentials): void {
    writeJson(credentialsPath(), { ...credentials, codec: codecName }, 0o600);
  }

  function setCredentials(contextName: string, creds: ContextCredentials): void {
    assertContextName(contextName);
    const credentials = loadCredentials();
    credentials.tokens[contextName] = codec ? mapSecrets(creds, codec.encode) : creds;
    saveCredentials(credentials);
  }

  function getCredentials(contextName: string): ContextCredentials | null {
    assertContextName(contextName);
    const credentials = loadCredentials();
    const stored = ownValue(credentials.tokens, contextName);
    if (!stored) return null;
    return codec ? mapSecrets(stored, codec.decode) : stored;
  }

  function removeCredentials(contextName: string): boolean {
    assertContextName(contextName);
    const credentials = loadCredentials();
    if (ownValue(credentials.tokens, contextName)) {
      delete credentials.tokens[contextName];
      saveCredentials(credentials);
      return true;
    }
    return false;
  }

  function hasValidCredentials(contextName: string): boolean {
    const creds = getCredentials(contextName);
    if (!creds || !creds.token) {
      return false;
    }
    if (creds.expiresAt) {
      const expiresAt = new Date(creds.expiresAt);
      if (expiresAt <= new Date()) {
        return false;
      }
    }
    return true;
  }

  function getTargetEndpoint(targetName: string, contextName?: string): string | null {
    let ctx: ContextConfig | null;
    if (contextName) {
      ctx = loadContext(contextName);
    } else {
      ctx = getCurrentContext();
    }
    if (!ctx) return null;
    const target = ctx.targets && ownValue(ctx.targets, targetName);
    return target ? target.endpoint : ctx.endpoint;
  }

  function varsPath(ctxName: string): string {
    assertContextName(ctxName);
    const varsDir = resolve(dirs, 'config', 'vars');
    if (!fs.existsSync(varsDir)) {
      fs.mkdirSync(varsDir, { recursive: true, mode: DIRECTORY_MODE });
    }
    return path.join(varsDir, `${ctxName}.json`);
  }

  function loadVars(ctxName: string): Record<string, string> {
    return keyedMap(readJson<Record<string, string>>(varsPath(ctxName), {}));
  }

  function saveVars(ctxName: string, vars: Record<string, string>): void {
    writeJson(varsPath(ctxName), vars);
  }

  function resolveContextName(contextName?: string): string | null {
    if (contextName) {
      assertContextName(contextName);
      return contextName;
    }
    const settings = loadSettings();
    return settings.currentContext || null;
  }

  function setVar(key: string, value: string, contextName?: string): void {
    const ctxName = resolveContextName(contextName);
    if (!ctxName) {
      throw new Error('No active context. Run "context create" or "context use" first.');
    }
    const vars = loadVars(ctxName);
    vars[key] = value;
    saveVars(ctxName, vars);
  }

  function getVar(key: string, contextName?: string): string | null {
    const ctxName = resolveContextName(contextName);
    if (!ctxName) return null;
    const vars = loadVars(ctxName);
    return ownValue(vars, key) ?? null;
  }

  function deleteVar(key: string, contextName?: string): boolean {
    const ctxName = resolveContextName(contextName);
    if (!ctxName) return false;
    const vars = loadVars(ctxName);
    if (Object.hasOwn(vars, key)) {
      delete vars[key];
      saveVars(ctxName, vars);
      return true;
    }
    return false;
  }

  function listVars(contextName?: string): Record<string, string> {
    const ctxName = resolveContextName(contextName);
    if (!ctxName) return {};
    return { ...loadVars(ctxName) };
  }

  function getClientConfig(targetName: string, contextName?: string): ClientConfig {
    const envPrefix = toolName.toUpperCase().replace(/[^A-Z0-9]/g, '_');
    const targetSuffix = targetName.toUpperCase().replace(/[^A-Z0-9]/g, '_');

    // Tier 1: Try appstash store
    const ctx = contextName ? loadContext(contextName) : getCurrentContext();
    if (ctx) {
      const endpoint = getTargetEndpoint(targetName, ctx.name);
      const headers: Record<string, string> = {};
      if (hasValidCredentials(ctx.name)) {
        const creds = getCredentials(ctx.name);
        if (creds?.token) {
          headers['Authorization'] = `Bearer ${creds.token}`;
        }
      }
      if (endpoint) {
        return { endpoint, headers };
      }
    }

    // Tier 2: Try env vars
    const envToken = process.env[`${envPrefix}_TOKEN`];
    const envEndpoint =
      process.env[`${envPrefix}_${targetSuffix}_ENDPOINT`] ||
      process.env[`${envPrefix}_ENDPOINT`];

    if (envEndpoint) {
      const headers: Record<string, string> = {};
      if (envToken) {
        headers['Authorization'] = `Bearer ${envToken}`;
      }
      return { endpoint: envEndpoint, headers };
    }

    // Tier 3: Throw with actionable error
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
