import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { createConfigStore, ProjectEntry } from '../src';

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

  it('rejects an invalid entry already in the store file', () => {
    const store = createStore();
    fs.mkdirSync(path.dirname(projectsPath), { recursive: true });
    fs.writeFileSync(projectsPath, JSON.stringify({ [PROJECT.id]: { id: PROJECT.id, apis: [] } }));

    expect(() => store.listProjects()).toThrow(/name must be a non-empty string/);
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
});
