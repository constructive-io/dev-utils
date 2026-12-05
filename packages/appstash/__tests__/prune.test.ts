import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { appstash, KEPT_MARKER, prune } from '../src';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

/** Set a file's or folder's times, and those of everything in it, to `ms` ago. */
function age(p: string, ms: number): void {
  const when = new Date(Date.now() - ms);
  if (fs.lstatSync(p).isDirectory()) {
    for (const name of fs.readdirSync(p)) age(path.join(p, name), ms);
  }
  fs.utimesSync(p, when, when);
}

describe('prune', () => {
  let tempBase: string;
  let dirs: ReturnType<typeof appstash>;

  beforeEach(() => {
    tempBase = fs.mkdtempSync(path.join(os.tmpdir(), 'appstash-prune-test-'));
    dirs = appstash('tool', { baseDir: tempBase, tmpRoot: path.join(tempBase, 'tmp'), ensure: true });
  });

  afterEach(() => {
    fs.rmSync(tempBase, { recursive: true, force: true });
  });

  /** A folder entry of `bytes` bytes in `<cache>/<kind>`, last used `ago` ms ago. */
  function entry(kind: string, name: string, bytes: number, ago: number): string {
    const dir = path.join(dirs.cache, kind, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'blob'), Buffer.alloc(bytes));
    age(dir, ago);
    return dir;
  }

  it('trims the least lately used entries first, down to the cap', () => {
    const oldest = entry('repos', 'a', 400, 3 * DAY);
    const middle = entry('repos', 'b', 400, 2 * DAY);
    const newest = entry('repos', 'c', 400, 1 * DAY);
    const report = prune(dirs, { kinds: { repos: { capBytes: 500 } } });
    expect(report.dryRun).toBe(false);
    expect(report.freed).toBe(800);
    const [repos] = report.kinds;
    expect(repos.going.map((e) => e.name)).toEqual(['a', 'b']);
    expect(repos.going.every((e) => e.going === 'cap')).toBe(true);
    expect(repos.held).toBeNull();
    expect(fs.existsSync(oldest)).toBe(false);
    expect(fs.existsSync(middle)).toBe(false);
    expect(fs.existsSync(newest)).toBe(true);
  });

  it('removes nothing in a dry run, and says what would go', () => {
    const oldest = entry('repos', 'a', 400, 3 * DAY);
    entry('repos', 'b', 400, 1 * DAY);
    const report = prune(dirs, { kinds: { repos: { capBytes: 500 } }, dryRun: true });
    expect(report.dryRun).toBe(true);
    expect(report.freed).toBe(400);
    expect(report.kinds[0].going.map((e) => e.path)).toEqual([oldest]);
    expect(fs.existsSync(oldest)).toBe(true);
  });

  it('removes entries past their ttl whatever the size', () => {
    const stale = entry('responses', 'old.json', 10, 8 * DAY);
    const fresh = entry('responses', 'new.json', 10, 1 * DAY);
    const report = prune(dirs, { kinds: { responses: { ttlMs: 7 * DAY } } });
    expect(report.kinds[0].going.map((e) => [e.name, e.going])).toEqual([['old.json', 'ttl']]);
    expect(fs.existsSync(stale)).toBe(false);
    expect(fs.existsSync(fresh)).toBe(true);
  });

  it('trims file entries as well as folder entries', () => {
    const file = path.join(dirs.cache, 'files', 'one.bin');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, Buffer.alloc(100));
    age(file, 2 * DAY);
    prune(dirs, { kinds: { files: { capBytes: 0 } } });
    expect(fs.existsSync(file)).toBe(false);
  });

  it('never trims an entry marked kept, inside a folder or beside a file', () => {
    const keptFolder = entry('repos', 'a', 400, 3 * DAY);
    fs.writeFileSync(path.join(keptFolder, KEPT_MARKER), '');
    const keptFile = path.join(dirs.cache, 'repos', 'b.bin');
    fs.writeFileSync(keptFile, Buffer.alloc(400));
    fs.writeFileSync(path.join(dirs.cache, 'repos', `.b.bin${KEPT_MARKER}`), '');
    age(keptFile, 3 * DAY);
    const plain = entry('repos', 'c', 400, 2 * DAY);
    const report = prune(dirs, { kinds: { repos: { capBytes: 100 } } });
    expect(report.kinds[0].going.map((e) => e.name)).toEqual(['c']);
    expect(report.kinds[0].held).toMatch(/over its cap/);
    expect(fs.existsSync(keptFolder)).toBe(true);
    expect(fs.existsSync(keptFile)).toBe(true);
    expect(fs.existsSync(plain)).toBe(false);
  });

  it('never trims a kind marked kept, by policy or by a .kept file in its folder', () => {
    const a = entry('models', 'a', 400, 3 * DAY);
    const b = entry('pinned', 'b', 400, 3 * DAY);
    fs.writeFileSync(path.join(dirs.cache, 'pinned', KEPT_MARKER), '');
    const report = prune(dirs, { kinds: { models: { capBytes: 0, keep: true }, pinned: { capBytes: 0 } } });
    expect(report.freed).toBe(0);
    expect(report.kinds.map((k) => k.kept)).toEqual([true, true]);
    expect(fs.existsSync(a)).toBe(true);
    expect(fs.existsSync(b)).toBe(true);
  });

  it('never trims an entry used in the last ten minutes', () => {
    const inUse = entry('repos', 'a', 400, 60 * 1000);
    const report = prune(dirs, { kinds: { repos: { capBytes: 0, ttlMs: 0 } } });
    expect(report.freed).toBe(0);
    expect(fs.existsSync(inUse)).toBe(true);
    expect(prune(dirs, { kinds: { repos: { capBytes: 0 } }, recentMs: 0 }).freed).toBe(400);
  });

  it('counts a file used inside an old folder as use of the folder', () => {
    const repo = entry('repos', 'a', 400, 3 * DAY);
    const other = entry('repos', 'b', 400, 2 * DAY);
    const touched = path.join(repo, 'blob');
    const now = new Date();
    fs.utimesSync(touched, now, new Date(Date.now() - 3 * DAY));
    // a was read just now (its file's access time), so b is the least lately used.
    prune(dirs, { kinds: { repos: { capBytes: 500 } }, recentMs: 0 });
    expect(fs.existsSync(repo)).toBe(true);
    expect(fs.existsSync(other)).toBe(false);
  });

  it('ignores dot files and does not touch kinds it was not given', () => {
    entry('repos', 'a', 400, 3 * DAY);
    const hidden = path.join(dirs.cache, 'repos', '.index');
    fs.writeFileSync(hidden, 'x');
    const other = entry('other', 'z', 400, 3 * DAY);
    prune(dirs, { kinds: { repos: { capBytes: 0 } } });
    expect(fs.existsSync(hidden)).toBe(true);
    expect(fs.existsSync(other)).toBe(true);
  });

  it('never follows a kind folder that is a link', () => {
    if (process.platform === 'win32') return;
    const elsewhere = path.join(tempBase, 'elsewhere');
    fs.mkdirSync(path.join(elsewhere, 'precious'), { recursive: true });
    fs.writeFileSync(path.join(elsewhere, 'precious', 'f'), Buffer.alloc(100));
    age(path.join(elsewhere, 'precious'), 3 * DAY);
    fs.symlinkSync(elsewhere, path.join(dirs.cache, 'linked'));
    expect(prune(dirs, { kinds: { linked: { capBytes: 0 } } }).freed).toBe(0);
    expect(fs.existsSync(path.join(elsewhere, 'precious'))).toBe(true);
  });

  it('reports a kind that does not exist yet as empty', () => {
    const report = prune(dirs, { kinds: { nothing: { capBytes: 0 } } });
    expect(report.kinds[0]).toMatchObject({ kind: 'nothing', bytes: 0, going: [], held: null });
  });

  it('refuses the spaces folder and names that are not plain folder names', () => {
    expect(() => prune(dirs, { kinds: { spaces: { capBytes: 0 } } })).toThrow(/pruneSpaces/);
    expect(() => prune(dirs, { kinds: { Spaces: { capBytes: 0 } } })).toThrow(/pruneSpaces/);
    for (const bad of ['', '.', '..', '.hidden', 'a/b', 'a\\b']) {
      expect(() => prune(dirs, { kinds: { [bad]: { capBytes: 0 } } })).toThrow(/not a cache kind/);
    }
    expect(() => prune(dirs, { kinds: { repos: { capBytes: -1 } } })).toThrow(/at least 0/);
  });
});
