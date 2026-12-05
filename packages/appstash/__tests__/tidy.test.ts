import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { appstash, formatTidy, recordMade, space, SPACE_RECORD, tidy } from '../src';

const DAY = 24 * 60 * 60 * 1000;

function age(p: string, ms: number): void {
  const when = new Date(Date.now() - ms);
  if (fs.lstatSync(p).isDirectory()) {
    for (const name of fs.readdirSync(p)) age(path.join(p, name), ms);
  }
  fs.utimesSync(p, when, when);
}

describe('tidy', () => {
  let tempBase: string;
  let dirs: ReturnType<typeof appstash>;
  let ended: string;
  let stale: string;
  let unmanaged: string;
  let oldSpace: string;

  beforeEach(() => {
    tempBase = fs.mkdtempSync(path.join(os.tmpdir(), 'appstash-tidy-test-'));
    dirs = appstash('tool', { baseDir: tempBase, tmpRoot: path.join(tempBase, 'tmp'), ensure: true });

    const dead = spawnSync(process.execPath, ['-e', '']).pid as number;
    ended = path.join(dirs.tmp, `${dead}-render-AbC123`);
    fs.mkdirSync(ended, { recursive: true });
    fs.writeFileSync(path.join(ended, 'frame.png'), Buffer.alloc(300));
    age(ended, DAY);

    stale = path.join(dirs.cache, 'repos', 'old');
    fs.mkdirSync(stale, { recursive: true });
    fs.writeFileSync(path.join(stale, 'pack'), Buffer.alloc(200));
    age(stale, 10 * DAY);

    unmanaged = path.join(dirs.cache, 'metadata', 'old.json');
    fs.mkdirSync(path.dirname(unmanaged), { recursive: true });
    fs.writeFileSync(unmanaged, Buffer.alloc(50));
    age(unmanaged, 10 * DAY);

    oldSpace = space(dirs, 'old-work');
    fs.writeFileSync(path.join(oldSpace, 'out.bin'), Buffer.alloc(100));
    recordMade(dirs, 'old-work', ['out.bin']);
    const record = JSON.parse(fs.readFileSync(path.join(oldSpace, SPACE_RECORD), 'utf8'));
    record.last_used = new Date(Date.now() - 5 * DAY).toISOString();
    fs.writeFileSync(path.join(oldSpace, SPACE_RECORD), JSON.stringify(record));
  });

  afterEach(() => {
    fs.rmSync(tempBase, { recursive: true, force: true });
  });

  const options = { kinds: { repos: { ttlMs: 7 * DAY } }, spaces: { capBytes: 0 } };

  it('reports temp leftovers, cache kinds and spaces, removing nothing by default', () => {
    const report = tidy(dirs, options);
    expect(report.dryRun).toBe(true);
    expect(report.scratch.folders.map((f) => [f.what, f.state, f.going])).toEqual([['render', 'ended', true]]);
    expect(report.scratch.goingBytes).toBe(300);
    expect(report.cache.kinds.map((k) => [k.kind, k.unmanaged, k.going.length])).toEqual([
      ['metadata', true, 0],
      ['repos', false, 1],
    ]);
    expect(report.cache.bytes).toBe(250);
    expect(report.spaces.going.map((s) => s.name)).toEqual(['old-work']);
    expect(report.freed).toBe(300 + 200 + report.spaces.goingBytes);
    for (const stays of [ended, stale, unmanaged, oldSpace]) expect(fs.existsSync(stays)).toBe(true);
  });

  it('removes what the report says goes with dryRun: false', () => {
    const report = tidy(dirs, { ...options, dryRun: false });
    expect(report.dryRun).toBe(false);
    expect(fs.existsSync(ended)).toBe(false);
    expect(fs.existsSync(stale)).toBe(false);
    expect(fs.existsSync(oldSpace)).toBe(false);
    expect(fs.existsSync(unmanaged)).toBe(true);
    expect(report.freed).toBeGreaterThanOrEqual(600);
  });

  it('formats a report as lines to print', () => {
    const text = formatTidy(tidy(dirs, options));
    expect(text).toContain(`temporary folders  ${dirs.tmp}`);
    expect(text).toContain('1 left by processes that have ended');
    expect(text).toMatch(/repos\s+ttl 7d/);
    expect(text).toMatch(/would go: 1 entries, 200 B/);
    expect(text).toMatch(/metadata\s+no policy/);
    expect(text).toMatch(/_old-work\s+would go/);
    expect(text).toMatch(/can be given back/);
    const done = formatTidy(tidy(dirs, { ...options, dryRun: false }));
    expect(done).toMatch(/^gave back /m);
  });

  it('reports nothing for a tool that has never run', () => {
    const fresh = appstash('fresh', { baseDir: tempBase, tmpRoot: path.join(tempBase, 'tmp2') });
    const report = tidy(fresh);
    expect(report.freed).toBe(0);
    expect(formatTidy(report)).toMatch(/nothing to give back$/);
  });
});
