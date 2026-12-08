import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { createConfigStore, ProjectEntry } from '../src';

const SRC = path.resolve(__dirname, '..', 'src');
const TS_NODE = require.resolve('ts-node/register/transpile-only');

const ENDPOINTS = [
  { name: 'app', kind: 'graphql', url: 'http://api-airpage.localhost/graphql', tags: ['role:data', 'sdk:app'] },
  { name: 'auth', kind: 'graphql', url: 'http://auth-airpage.localhost/graphql', tags: ['role:auth', 'sdk:auth'] },
];

const PROJECT: ProjectEntry = {
  id: 'project-1',
  name: 'Airpage demo',
  createdAt: 1796662957034,
  scope: { userId: '00000000-0000-0000-0000-000000000032', network: 'localnet' },
  apis: [
    {
      network: 'localnet',
      app: '01a2f7c0-0000-7000-8000-000000000001',
      name: 'airpage',
      endpoints: ENDPOINTS,
    },
  ],
};

describe('project entries', () => {
  let tempBase: string;
  let projectsPath: string;

  beforeEach(() => {
    tempBase = fs.mkdtempSync(path.join(os.tmpdir(), 'appstash-projects-test-'));
    projectsPath = path.join(tempBase, '.testapp', 'config', 'projects.json');
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(tempBase, { recursive: true, force: true });
  });

  function createStore() {
    return createConfigStore('testapp', { baseDir: tempBase });
  }

  function writeStoreFile(value: unknown): void {
    fs.mkdirSync(path.dirname(projectsPath), { recursive: true });
    fs.writeFileSync(projectsPath, JSON.stringify(value));
  }

  function readStoreFile(): Record<string, unknown> {
    return JSON.parse(fs.readFileSync(projectsPath, 'utf8'));
  }

  it('returns empty results when the store file does not exist', () => {
    const store = createStore();

    expect(store.listProjects()).toEqual([]);
    expect(store.getProject(PROJECT.id)).toBeNull();
    expect(store.removeProject(PROJECT.id)).toBe(false);
  });

  it('upserts, reads, lists, and removes a project entry', () => {
    const store = createStore();

    const written = store.upsertProject(PROJECT.id, PROJECT);

    expect(written).toEqual(PROJECT);
    expect(store.getProject(PROJECT.id)).toEqual(PROJECT);
    expect(store.listProjects()).toEqual([PROJECT]);
    expect(store.removeProject(PROJECT.id)).toBe(true);
    expect(store.getProject(PROJECT.id)).toBeNull();
  });

  it('writes one object root holding an array of self-describing entries, with no version field', () => {
    const store = createStore();

    store.upsertProject(PROJECT.id, { ...PROJECT, id: 'stale-id' });

    const onDisk = readStoreFile();
    expect(Object.keys(onDisk)).toEqual(['projects']);
    expect(onDisk.projects).toEqual([PROJECT]);
    expect((onDisk.projects as ProjectEntry[])[0].id).toBe(PROJECT.id);
    expect(store.getProject(PROJECT.id)?.id).toBe(PROJECT.id);
  });

  it('keeps unknown root properties when the file is rewritten', () => {
    const store = createStore();
    writeStoreFile({ projects: [], futureRoot: { kept: true } });

    store.upsertProject(PROJECT.id, PROJECT);

    expect(readStoreFile().futureRoot).toEqual({ kept: true });
    expect(store.listProjects()).toEqual([PROJECT]);
  });

  it('preserves app-owned objects when shared fields are written', () => {
    const store = createStore();
    const desktop = { order: 2, status: 'ready', rightTabs: ['git'] };
    store.upsertProject(PROJECT.id, { ...PROJECT, desktop, otherApp: { private: true } });

    const updated = store.upsertProject(PROJECT.id, {
      name: 'Renamed project',
      apis: [
        {
          network: 'testnet',
          app: 'database-2',
          name: 'renamed',
          endpoints: [{ name: 'app', kind: 'graphql', url: 'https://api-renamed.test/graphql' }],
        },
      ],
    });

    expect(updated.name).toBe('Renamed project');
    expect(updated.apis[0].network).toBe('testnet');
    expect(updated.desktop).toEqual(desktop);
    expect(updated.otherApp).toEqual({ private: true });

    const onDisk = readStoreFile();
    const entries = onDisk.projects as ProjectEntry[];
    expect(entries[0].desktop).toEqual(desktop);
    expect(entries[0].otherApp).toEqual({ private: true });
  });

  it('does not erase an app-owned object when a writer passes undefined', () => {
    const store = createStore();
    const desktop = { order: 2 };
    store.upsertProject(PROJECT.id, { ...PROJECT, desktop });

    const updated = store.upsertProject(PROJECT.id, { desktop: undefined });

    expect(updated.desktop).toEqual(desktop);
  });

  it('lets the owning app replace its own object', () => {
    const store = createStore();
    store.upsertProject(PROJECT.id, { ...PROJECT, desktop: { order: 2 } });

    const updated = store.upsertProject(PROJECT.id, { desktop: { order: 3, status: 'ready' } });

    expect(updated.desktop).toEqual({ order: 3, status: 'ready' });
  });

  it('stores worktree linkage fields', () => {
    const store = createStore();
    const child: ProjectEntry = {
      ...PROJECT,
      id: 'project-child',
      name: 'Airpage demo feature-login',
      parentId: PROJECT.id,
      branch: 'feature-login',
    };

    store.upsertProject(child.id, child);

    expect(store.getProject(child.id)).toEqual(child);
    expect(store.getProject(child.id)?.parentId).toBe(PROJECT.id);
    expect(store.getProject(child.id)?.branch).toBe('feature-login');
  });

  it('stores the project folder path as a core field', () => {
    const store = createStore();
    const entry = { ...PROJECT, cwd: '/Users/luca/constructive/airpage' };

    store.upsertProject(entry.id, entry);

    expect(store.getProject(entry.id)?.cwd).toBe('/Users/luca/constructive/airpage');
  });

  it('rejects a folder path that is empty or not a string', () => {
    const store = createStore();

    expect(() => store.upsertProject(PROJECT.id, { ...PROJECT, cwd: '' })).toThrow(
      /cwd must be a non-empty string when present/
    );
    expect(() => store.upsertProject(PROJECT.id, { ...PROJECT, cwd: 42 as unknown as string })).toThrow(
      /cwd must be a non-empty string when present/
    );
  });

  it('rejects a new entry without a name', () => {
    const store = createStore();

    expect(() => store.upsertProject(PROJECT.id, { apis: [] })).toThrow(/name must be a non-empty string/);
  });

  it('rejects a new entry without an apis list', () => {
    const store = createStore();

    expect(() => store.upsertProject(PROJECT.id, { ...PROJECT, apis: undefined })).toThrow(/apis must be a list/);
  });

  it('rejects a new entry without a scope', () => {
    const store = createStore();

    expect(() => store.upsertProject(PROJECT.id, { ...PROJECT, scope: undefined })).toThrow(/scope must be an object/);
  });

  it('rejects a scope that names a backend hash instead of a network', () => {
    const store = createStore();

    expect(() =>
      store.upsertProject(PROJECT.id, {
        ...PROJECT,
        scope: { userId: PROJECT.scope.userId, backend: 'ed2a3d93cb07' } as unknown as ProjectEntry['scope'],
      })
    ).toThrow(/scope\.network must be a non-empty string/);
  });

  it('fills createdAt on creation and keeps it on update', () => {
    const store = createStore();
    const before = Date.now();

    const created = store.upsertProject(PROJECT.id, { ...PROJECT, createdAt: undefined });

    expect(typeof created.createdAt).toBe('number');
    expect(created.createdAt).toBeGreaterThanOrEqual(before);
    const updated = store.upsertProject(PROJECT.id, { name: 'Renamed' });
    expect(updated.createdAt).toBe(created.createdAt);
  });

  it('rejects a createdAt that is not epoch milliseconds', () => {
    const store = createStore();

    expect(() =>
      store.upsertProject(PROJECT.id, { ...PROJECT, createdAt: '2026-12-08T00:00:00.000Z' as unknown as number })
    ).toThrow(/createdAt must be a number of epoch milliseconds/);
  });

  it('rejects worktree linkage fields that are not strings', () => {
    const store = createStore();

    expect(() => store.upsertProject(PROJECT.id, { ...PROJECT, parentId: 42 as unknown as string })).toThrow(
      /parentId must be a string when present/
    );
    expect(() => store.upsertProject(PROJECT.id, { ...PROJECT, branch: 42 as unknown as string })).toThrow(
      /branch must be a string when present/
    );
  });

  it('rejects api entries without a network, app, or name', () => {
    const store = createStore();
    const api = PROJECT.apis[0];

    expect(() => store.upsertProject(PROJECT.id, { ...PROJECT, apis: [{ ...api, network: '' }] })).toThrow(
      /apis\[0\] must have a non-empty network string/
    );
    expect(() => store.upsertProject(PROJECT.id, { ...PROJECT, apis: [{ ...api, app: '' }] })).toThrow(
      /apis\[0\] must have a non-empty app string/
    );
    expect(() => store.upsertProject(PROJECT.id, { ...PROJECT, apis: [{ ...api, name: '' }] })).toThrow(
      /apis\[0\] must have a non-empty name string/
    );
  });

  it('rejects an api entry whose endpoints are missing or malformed', () => {
    const store = createStore();
    const api = PROJECT.apis[0];

    expect(() => store.upsertProject(PROJECT.id, { ...PROJECT, apis: [{ ...api, endpoints: undefined }] })).toThrow(
      /apis\[0\] must have an endpoints list/
    );
    expect(() =>
      store.upsertProject(PROJECT.id, {
        ...PROJECT,
        apis: [{ ...api, endpoints: [{ name: 'app', url: '' }] }],
      })
    ).toThrow(/apis\[0\] endpoints\[0\] must have a non-empty url string/);
    expect(() =>
      store.upsertProject(PROJECT.id, {
        ...PROJECT,
        apis: [{ ...api, endpoints: [{ name: 'app', url: 'http://x', tags: [1] }] as never }],
      })
    ).toThrow(/apis\[0\] endpoints\[0\] tags must be a list of strings when present/);
  });

  it('accepts an endpoint family with no kind, so new families need no schema change', () => {
    const store = createStore();

    const written = store.upsertProject(PROJECT.id, {
      ...PROJECT,
      apis: [{ ...PROJECT.apis[0], endpoints: [{ name: 'compute', url: 'http://compute.localhost/graphql' }] }],
    });

    expect(written.apis[0].endpoints).toEqual([{ name: 'compute', url: 'http://compute.localhost/graphql' }]);
  });

  it('accepts two databases on one network', () => {
    const store = createStore();
    const second = {
      network: 'localnet',
      app: '01a2f7c0-0000-7000-8000-000000000002',
      name: 'hellothere',
      endpoints: [{ name: 'app', kind: 'graphql', url: 'http://api-hellothere.localhost/graphql' }],
    };

    const written = store.upsertProject(PROJECT.id, { ...PROJECT, apis: [...PROJECT.apis, second] });

    expect(written.apis).toHaveLength(2);
    expect(store.getProject(PROJECT.id)?.apis).toEqual([...PROJECT.apis, second]);
  });

  it('accepts one database per network, for staging and production', () => {
    const store = createStore();
    const production = {
      network: 'devnet',
      app: '01a2f7c0-0000-7000-8000-000000000003',
      name: 'airpage',
      endpoints: [{ name: 'app', kind: 'graphql', url: 'https://api-airpage.launchql.dev/graphql' }],
    };

    const written = store.upsertProject(PROJECT.id, { ...PROJECT, apis: [...PROJECT.apis, production] });

    expect(written.apis.map((api) => api.network)).toEqual(['localnet', 'devnet']);
  });

  it('rejects the same database twice in one entry', () => {
    const store = createStore();

    expect(() => store.upsertProject(PROJECT.id, { ...PROJECT, apis: [PROJECT.apis[0], PROJECT.apis[0]] })).toThrow(
      /more than one entry for database "01a2f7c0-0000-7000-8000-000000000001" on network "localnet"/
    );
  });

  it('skips and reports invalid entries on read without blocking project calls', () => {
    const store = createStore();
    const invalid = { id: 'bad-project', apis: [] as unknown[] };
    writeStoreFile({ projects: [PROJECT, invalid] });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    expect(store.listProjects()).toEqual([PROJECT]);
    expect(store.getProject(PROJECT.id)).toEqual(PROJECT);
    expect(store.getProject('bad-project')).toBeNull();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Skipping invalid project entry "bad-project"'));

    const added = { ...PROJECT, id: 'project-2', name: 'Second project' };
    expect(store.upsertProject(added.id, added)).toEqual(added);
    expect(store.listProjects()).toEqual([PROJECT, added]);
    expect(store.removeProject(PROJECT.id)).toBe(true);
    expect(store.getProject(PROJECT.id)).toBeNull();
  });

  it('keeps invalid entries untouched when another project is written, and can remove them', () => {
    const store = createStore();
    const invalid = { id: 'bad-project', apis: [] as unknown[] };
    writeStoreFile({ projects: [invalid] });
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    const added = store.upsertProject(PROJECT.id, PROJECT);

    expect(added).toEqual(PROJECT);
    const entries = readStoreFile().projects as unknown[];
    expect(entries[0]).toEqual(invalid);
    expect(entries[1]).toEqual(PROJECT);
    expect(store.removeProject('bad-project')).toBe(true);
    expect(readStoreFile().projects).toEqual([PROJECT]);
  });

  it('rejects a store file whose top level is not an object', () => {
    const store = createStore();
    writeStoreFile([]);

    expect(() => store.listProjects()).toThrow(/the top level must be an object/);
  });

  it('rejects a store file whose projects value is not a list', () => {
    const store = createStore();
    writeStoreFile({ projects: { 'project-1': PROJECT } });

    expect(() => store.listProjects()).toThrow(/projects must be a list/);
  });

  it('throws with the path when the store file is malformed', () => {
    const store = createStore();
    fs.mkdirSync(path.dirname(projectsPath), { recursive: true });
    fs.writeFileSync(projectsPath, '{ nope');

    expect(() => store.getProject(PROJECT.id)).toThrow(/Malformed JSON in .*projects\.json/);
  });

  it('writes the store file with mode 0600 and leaves no temp files behind', () => {
    const store = createStore();
    store.upsertProject(PROJECT.id, PROJECT);

    expect(fs.statSync(projectsPath).mode & 0o777).toBe(0o600);
    const leftovers = fs.readdirSync(path.dirname(projectsPath)).filter((file) => file.endsWith('.tmp'));
    expect(leftovers).toEqual([]);
  });

  describe('migration input', () => {
    const legacy = {
      [PROJECT.id]: {
        name: PROJECT.name,
        apis: [{ network: 'localnet', app: PROJECT.apis[0].app }],
        desktop: { cwd: '/Users/luca/constructive/airpage', createdByDesktop: true },
      },
      'project-2': { name: 'scripts', apis: [] as unknown[] },
    };

    it('returns null when the store file does not exist', () => {
      expect(createStore().readLegacyProjects()).toBeNull();
    });

    it('returns null when the store is already in the array form', () => {
      const store = createStore();
      store.upsertProject(PROJECT.id, PROJECT);

      expect(store.readLegacyProjects()).toBeNull();
    });

    it('reads keyed entries with the id from the key and every other field untouched', () => {
      writeStoreFile(legacy);

      expect(createStore().readLegacyProjects()).toEqual([
        { ...legacy[PROJECT.id], id: PROJECT.id },
        { ...legacy['project-2'], id: 'project-2' },
      ]);
    });

    it('reads without writing the file', () => {
      writeStoreFile(legacy);
      const before = fs.readFileSync(projectsPath, 'utf8');

      createStore().readLegacyProjects();

      expect(fs.readFileSync(projectsPath, 'utf8')).toBe(before);
    });

    it('skips invalid legacy entries with a warning', () => {
      writeStoreFile({ ...legacy, 'bad-project': { apis: [] } });
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

      expect(createStore().readLegacyProjects()).toEqual([
        { ...legacy[PROJECT.id], id: PROJECT.id },
        { ...legacy['project-2'], id: 'project-2' },
      ]);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('Skipping invalid legacy project entry "bad-project"'));
    });

    it('refuses to serve the legacy form through the current read path', () => {
      writeStoreFile(legacy);

      expect(() => createStore().listProjects()).toThrow(/old keyed-object form.*readLegacyProjects/);
    });

    it('lets a consumer embed the endpoints and rewrite the store in the array form', () => {
      writeStoreFile(legacy);
      const store = createStore();

      const migrated = (store.readLegacyProjects() ?? []).map((entry) => ({
        ...entry,
        createdAt: PROJECT.createdAt,
        scope: PROJECT.scope,
        apis: entry.id === PROJECT.id ? PROJECT.apis : [],
      }));
      store.replaceProjects(migrated as ProjectEntry[]);

      expect(store.getProject(PROJECT.id)).toEqual({ ...PROJECT, desktop: legacy[PROJECT.id].desktop });
      expect(store.getProject('project-2')?.apis).toEqual([]);
      expect(store.readLegacyProjects()).toBeNull();
      expect(readStoreFile().projects).toHaveLength(2);
    });

    it('validates every entry before replacing the store', () => {
      writeStoreFile(legacy);
      const store = createStore();
      const before = fs.readFileSync(projectsPath, 'utf8');

      expect(() =>
        store.replaceProjects([PROJECT, { ...PROJECT, id: 'project-3', scope: undefined } as unknown as ProjectEntry])
      ).toThrow(/Invalid project entry "project-3".*scope must be an object/);
      expect(fs.readFileSync(projectsPath, 'utf8')).toBe(before);
    });

    it('rejects duplicate ids when replacing the store', () => {
      const store = createStore();

      expect(() => store.replaceProjects([PROJECT, PROJECT])).toThrow(/the id appears more than once/);
    });

    it('keeps unknown root properties when replacing a store already in the array form', () => {
      const store = createStore();
      writeStoreFile({ projects: [], futureRoot: { kept: true } });

      store.replaceProjects([PROJECT]);

      expect(readStoreFile().futureRoot).toEqual({ kept: true });
      expect(store.listProjects()).toEqual([PROJECT]);
    });
  });

  it('does not lose entries when two processes write projects at once', async () => {
    const store = createStore();
    store.upsertProject('seed', { ...PROJECT, id: 'seed' });
    const writerScript = path.join(tempBase, 'project-writer.js');
    const startFile = path.join(tempBase, 'start-writing');
    fs.writeFileSync(
      writerScript,
      `require(${JSON.stringify(TS_NODE)});\n` +
        `const fs = require('fs');\n` +
        `const { createConfigStore } = require(${JSON.stringify(SRC)});\n` +
        `const [, , baseDir, prefix, startFile] = process.argv;\n` +
        `const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);\n` +
        `while (!fs.existsSync(startFile)) sleep(2);\n` +
        `const store = createConfigStore('testapp', { baseDir });\n` +
        `for (let index = 0; index < 20; index++) {\n` +
        `  const id = prefix + '-' + index;\n` +
        `  store.upsertProject(id, { id, name: id, createdAt: 1796662957034, scope: { userId: 'user-1', network: 'localnet' }, apis: [{ network: 'localnet', app: id, name: id, endpoints: [] }], filler: 'x'.repeat(2000) });\n` +
        `  sleep(10);\n` +
        `}\n`
    );

    const runWriter = (prefix: string) =>
      new Promise<void>((resolve, reject) => {
        const child = spawn(process.execPath, [writerScript, tempBase, prefix, startFile], {
          cwd: path.resolve(__dirname, '..'),
          stdio: ['ignore', 'ignore', 'pipe'],
        });
        let stderr = '';
        child.stderr.on('data', (chunk) => {
          stderr += chunk;
        });
        child.on('error', reject);
        child.on('close', (code) => {
          if (code === 0) resolve();
          else reject(new Error(`writer ${prefix} exited with ${code}: ${stderr}`));
        });
      });

    const writers = Promise.all([runWriter('a'), runWriter('b')]);
    fs.writeFileSync(startFile, 'go');
    await writers;

    const ids = store.listProjects().map((entry) => entry.id).sort();
    const written = (prefix: string) => Array.from({ length: 20 }, (_, index) => `${prefix}-${index}`);
    expect(ids).toEqual(['seed', ...written('a'), ...written('b')].sort());
    const locks = fs.readdirSync(path.dirname(projectsPath)).filter((file) => file.endsWith('.lock'));
    expect(locks).toEqual([]);
  }, 20_000);
});
