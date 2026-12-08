import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { createConfigStore, ProjectEntry } from '../src';

const SRC = path.resolve(__dirname, '..', 'src');
const TS_NODE = require.resolve('ts-node/register/transpile-only');

const PROJECT: ProjectEntry = {
  id: 'project-1',
  name: 'Airpage demo',
  apis: [{ network: 'localnet', app: '01a2f7c0-0000-7000-8000-000000000001' }],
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

  it('keys the file by project id and makes each entry self-describing', () => {
    const store = createStore();

    store.upsertProject(PROJECT.id, { ...PROJECT, id: 'stale-id' });

    const onDisk = JSON.parse(fs.readFileSync(projectsPath, 'utf8'));
    expect(Object.keys(onDisk)).toEqual([PROJECT.id]);
    expect(onDisk[PROJECT.id].id).toBe(PROJECT.id);
    expect(store.getProject(PROJECT.id)?.id).toBe(PROJECT.id);
  });

  it('preserves app-owned objects when shared fields are written', () => {
    const store = createStore();
    const desktop = { order: 2, status: 'ready', parentId: 'parent-1' };
    store.upsertProject(PROJECT.id, { ...PROJECT, desktop, otherApp: { private: true } });

    const updated = store.upsertProject(PROJECT.id, {
      name: 'Renamed project',
      apis: [{ network: 'testnet', app: 'database-2' }],
    });

    expect(updated.name).toBe('Renamed project');
    expect(updated.apis).toEqual([{ network: 'testnet', app: 'database-2' }]);
    expect(updated.desktop).toEqual(desktop);
    expect(updated.otherApp).toEqual({ private: true });

    const onDisk = JSON.parse(fs.readFileSync(projectsPath, 'utf8'));
    expect(onDisk[PROJECT.id].desktop).toEqual(desktop);
    expect(onDisk[PROJECT.id].otherApp).toEqual({ private: true });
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

  it('uses the key when a stored entry id does not match it', () => {
    const store = createStore();
    store.upsertProject(PROJECT.id, PROJECT);
    const onDisk = JSON.parse(fs.readFileSync(projectsPath, 'utf8'));
    onDisk[PROJECT.id].id = 'stale-id';
    fs.writeFileSync(projectsPath, JSON.stringify(onDisk));

    expect(store.getProject(PROJECT.id)?.id).toBe(PROJECT.id);
  });

  it('rejects a new entry without a name', () => {
    const store = createStore();

    expect(() => store.upsertProject(PROJECT.id, { apis: [] })).toThrow(/name must be a non-empty string/);
  });

  it('rejects a new entry without an apis list', () => {
    const store = createStore();

    expect(() => store.upsertProject(PROJECT.id, { name: PROJECT.name })).toThrow(/apis must be a list/);
  });

  it('rejects api entries without a network or app', () => {
    const store = createStore();

    expect(() =>
      store.upsertProject(PROJECT.id, { ...PROJECT, apis: [{ network: '', app: 'database-1' }] })
    ).toThrow(/apis\[0\] must have a non-empty network string/);
    expect(() =>
      store.upsertProject(PROJECT.id, { ...PROJECT, apis: [{ network: 'localnet', app: '' }] })
    ).toThrow(/apis\[0\] must have a non-empty app string/);
  });

  it('rejects more than one api entry for the same network', () => {
    const store = createStore();

    expect(() =>
      store.upsertProject(PROJECT.id, {
        ...PROJECT,
        apis: [
          { network: 'localnet', app: 'database-1' },
          { network: 'localnet', app: 'database-2' },
        ],
      })
    ).toThrow(/more than one entry for network "localnet"/);
  });

  it('skips and reports invalid entries on read without blocking project calls', () => {
    const store = createStore();
    const invalid = { id: 'bad-project', apis: [] as unknown[] };
    fs.mkdirSync(path.dirname(projectsPath), { recursive: true });
    fs.writeFileSync(projectsPath, JSON.stringify({ [PROJECT.id]: PROJECT, 'bad-project': invalid }));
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
    fs.mkdirSync(path.dirname(projectsPath), { recursive: true });
    fs.writeFileSync(projectsPath, JSON.stringify({ 'bad-project': invalid }));
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    const added = store.upsertProject(PROJECT.id, PROJECT);

    expect(added).toEqual(PROJECT);
    const onDisk = JSON.parse(fs.readFileSync(projectsPath, 'utf8'));
    expect(onDisk['bad-project']).toEqual(invalid);
    expect(onDisk[PROJECT.id]).toEqual(PROJECT);
    expect(store.removeProject('bad-project')).toBe(true);
    expect(JSON.parse(fs.readFileSync(projectsPath, 'utf8'))['bad-project']).toBeUndefined();
  });

  it('rejects a store file whose top level is not an object', () => {
    const store = createStore();
    fs.mkdirSync(path.dirname(projectsPath), { recursive: true });
    fs.writeFileSync(projectsPath, JSON.stringify([]));

    expect(() => store.listProjects()).toThrow(/the top level must be an object/);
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
        `  store.upsertProject(id, { id, name: id, apis: [{ network: 'localnet', app: id }], filler: 'x'.repeat(2000) });\n` +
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
