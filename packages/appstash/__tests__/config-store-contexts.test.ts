import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { createConfigStore } from '../src';

describe('context files as network definitions', () => {
  let tempBase: string;
  let contextPath: string;

  beforeEach(() => {
    tempBase = fs.mkdtempSync(path.join(os.tmpdir(), 'appstash-contexts-test-'));
    contextPath = path.join(tempBase, '.testapp', 'config', 'contexts', 'localnet.json');
  });

  afterEach(() => {
    fs.rmSync(tempBase, { recursive: true, force: true });
  });

  function createStore() {
    return createConfigStore('testapp', { baseDir: tempBase });
  }

  it('writes only the network definition, with no apps array', () => {
    const store = createStore();

    store.createContext('localnet', {
      endpoint: 'http://api.localhost/graphql',
      targets: { auth: { endpoint: 'http://auth.localhost/graphql' } },
    });

    const onDisk = JSON.parse(fs.readFileSync(contextPath, 'utf8'));
    expect(onDisk).toMatchObject({
      name: 'localnet',
      endpoint: 'http://api.localhost/graphql',
      targets: { auth: { endpoint: 'http://auth.localhost/graphql' } },
    });
    expect(onDisk).not.toHaveProperty('apps');
    expect(store.loadContext('localnet')).not.toHaveProperty('apps');
  });

  it('keeps unknown fields when the context is created again and adds no apps array', () => {
    const store = createStore();
    const first = store.createContext('localnet', { endpoint: 'http://api.localhost/graphql' });
    const onDisk = JSON.parse(fs.readFileSync(contextPath, 'utf8'));
    onDisk.someFutureField = { kept: true };
    fs.writeFileSync(contextPath, JSON.stringify(onDisk));

    const again = store.createContext('localnet', { endpoint: 'http://api.localhost/graphql' });

    expect(again.createdAt).toBe(first.createdAt);
    expect((again as unknown as Record<string, unknown>).someFutureField).toEqual({ kept: true });
    expect(JSON.parse(fs.readFileSync(contextPath, 'utf8'))).not.toHaveProperty('apps');
  });
});
