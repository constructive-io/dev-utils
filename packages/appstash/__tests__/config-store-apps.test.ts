import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { ContextApp, createConfigStore } from '../src';

const APP: ContextApp = {
  id: '01a2f7c0-0000-7000-8000-000000000001',
  name: 'air340014404',
  ownerId: '00000000-0000-0000-0000-000000000032',
  endpoints: [
    { name: 'app', kind: 'graphql', url: 'http://api-air340014404.localhost/graphql', tags: ['role:data', 'sdk:app'] },
    { name: 'auth', kind: 'graphql', url: 'http://auth-air340014404.localhost/graphql', tags: ['role:auth', 'sdk:auth'] },
  ],
};

describe('context apps', () => {
  let tempBase: string;
  let contextPath: string;

  beforeEach(() => {
    tempBase = fs.mkdtempSync(path.join(os.tmpdir(), 'appstash-apps-test-'));
    contextPath = path.join(tempBase, '.testapp', 'config', 'contexts', 'localnet.json');
  });

  afterEach(() => {
    fs.rmSync(tempBase, { recursive: true, force: true });
  });

  function createStore() {
    return createConfigStore('testapp', { baseDir: tempBase });
  }

  it('adds an app to an existing context', () => {
    const store = createStore();
    store.createContext('localnet', { endpoint: 'http://api.localhost/graphql' });

    const updated = store.upsertContextApp('localnet', APP);

    expect(updated.apps).toEqual([APP]);
    expect(store.loadContext('localnet')?.apps).toEqual([APP]);
  });

  it('replaces an app with the same id instead of appending it', () => {
    const store = createStore();
    store.createContext('localnet', { endpoint: 'http://api.localhost/graphql' });
    store.upsertContextApp('localnet', APP);

    const renamed = { ...APP, name: 'air340014405' };
    const updated = store.upsertContextApp('localnet', renamed);

    expect(updated.apps).toEqual([renamed]);
  });

  it('keeps other apps when one is upserted', () => {
    const store = createStore();
    store.createContext('localnet', { endpoint: 'http://api.localhost/graphql' });
    const other = { ...APP, id: '01a2f7c0-0000-7000-8000-000000000002', name: 'other' };
    store.upsertContextApp('localnet', APP);
    store.upsertContextApp('localnet', other);

    expect(store.loadContext('localnet')?.apps).toEqual([APP, other]);
  });

  it('removes an app by id and leaves the others', () => {
    const store = createStore();
    store.createContext('localnet', { endpoint: 'http://api.localhost/graphql' });
    const other = { ...APP, id: '01a2f7c0-0000-7000-8000-000000000002', name: 'other' };
    store.upsertContextApp('localnet', APP);
    store.upsertContextApp('localnet', other);

    const updated = store.removeContextApp('localnet', APP.id);

    expect(updated.apps).toEqual([other]);
    expect(store.loadContext('localnet')?.apps).toEqual([other]);
  });

  it('throws when the context does not exist', () => {
    const store = createStore();

    expect(() => store.upsertContextApp('missing', APP)).toThrow(/No context named "missing"/);
    expect(() => store.removeContextApp('missing', APP.id)).toThrow(/No context named "missing"/);
  });

  it('writes the context file with mode 0600', () => {
    const store = createStore();
    store.createContext('localnet', { endpoint: 'http://api.localhost/graphql' });
    store.upsertContextApp('localnet', APP);

    expect(fs.statSync(contextPath).mode & 0o777).toBe(0o600);
  });

  it('keeps apps, createdAt, and unknown fields when the context is created again at the same endpoint', () => {
    const store = createStore();
    const first = store.createContext('localnet', { endpoint: 'http://api.localhost/graphql' });
    store.upsertContextApp('localnet', APP);

    const onDisk = JSON.parse(fs.readFileSync(contextPath, 'utf8'));
    onDisk.someFutureField = { kept: true };
    fs.writeFileSync(contextPath, JSON.stringify(onDisk));

    const again = store.createContext('localnet', { endpoint: 'http://api.localhost/graphql' });

    expect(again.endpoint).toBe('http://api.localhost/graphql');
    expect(again.createdAt).toBe(first.createdAt);
    expect(again.apps).toEqual([APP]);
    expect((again as unknown as Record<string, unknown>).someFutureField).toEqual({ kept: true });
  });

  it('drops apps when the context is created again at a different endpoint', () => {
    const store = createStore();
    store.createContext('localnet', { endpoint: 'http://api.localhost/graphql' });
    store.upsertContextApp('localnet', APP);

    const again = store.createContext('localnet', { endpoint: 'http://api2.localhost/graphql' });

    expect(again.endpoint).toBe('http://api2.localhost/graphql');
    expect(again.apps).toBeUndefined();
    expect(store.loadContext('localnet')?.apps).toBeUndefined();
  });

  it('rejects an app without the required shape', () => {
    const store = createStore();
    store.createContext('localnet', { endpoint: 'http://api.localhost/graphql' });

    expect(() => store.upsertContextApp('localnet', { id: APP.id } as ContextApp)).toThrow(
      /Invalid context app for context "localnet".*name must be a non-empty string/
    );
    expect(() => store.upsertContextApp('localnet', { ...APP, endpoints: undefined } as unknown as ContextApp)).toThrow(
      /endpoints must be a list/
    );
    expect(store.loadContext('localnet')?.apps).toBeUndefined();
  });

  it('rejects malformed app endpoints on write', () => {
    const store = createStore();
    store.createContext('localnet', { endpoint: 'http://api.localhost/graphql' });

    expect(() =>
      store.upsertContextApp('localnet', {
        ...APP,
        endpoints: [{ name: 'app', url: '' }],
      })
    ).toThrow(/endpoints\[0\] must have a non-empty url string/);
    expect(store.loadContext('localnet')?.apps).toBeUndefined();
  });

  it('treats a non-list apps value as empty when removing an app', () => {
    const store = createStore();
    store.createContext('localnet', { endpoint: 'http://api.localhost/graphql' });
    const onDisk = JSON.parse(fs.readFileSync(contextPath, 'utf8'));
    onDisk.apps = { [APP.id]: APP };
    fs.writeFileSync(contextPath, JSON.stringify(onDisk));

    const updated = store.removeContextApp('localnet', APP.id);

    expect(updated.apps).toEqual([]);
    expect(store.loadContext('localnet')?.apps).toEqual([]);
  });

  it('treats a non-list apps value as empty when upserting an app', () => {
    const store = createStore();
    store.createContext('localnet', { endpoint: 'http://api.localhost/graphql' });
    const onDisk = JSON.parse(fs.readFileSync(contextPath, 'utf8'));
    onDisk.apps = { [APP.id]: APP };
    fs.writeFileSync(contextPath, JSON.stringify(onDisk));

    const updated = store.upsertContextApp('localnet', APP);

    expect(updated.apps).toEqual([APP]);
  });
});
