import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import {
  appstash,
  KEPT_MARKER,
  scratch,
  SCRATCH_NAME,
  surveyScratch,
  sweep,
  sweepNowAndThen,
  SWEPT_STAMP,
  withScratch,
} from '../src';

const MINUTE = 60 * 1000;
const SRC = path.resolve(__dirname, '..', 'src');
const TS_NODE = require.resolve('ts-node/register/transpile-only');

/** The id of a process that has ended. */
function deadPid(): number {
  const child = spawnSync(process.execPath, ['-e', '']);
  return child.pid as number;
}

function age(p: string, ms: number): void {
  const when = new Date(Date.now() - ms);
  fs.utimesSync(p, when, when);
}

describe('scratch', () => {
  let tempBase: string;
  let dirs: ReturnType<typeof appstash>;

  beforeEach(() => {
    tempBase = fs.mkdtempSync(path.join(os.tmpdir(), 'appstash-scratch-test-'));
    dirs = appstash('tool', { baseDir: tempBase, tmpRoot: path.join(tempBase, 'tmp') });
  });

  afterEach(() => {
    fs.rmSync(tempBase, { recursive: true, force: true });
  });

  describe('making and releasing', () => {
    it('makes <tmp>/<tool>/<pid>-<what>-<random>, private to the user', () => {
      const work = scratch(dirs, 'Render Scene!');
      expect(path.dirname(work.path)).toBe(dirs.tmp);
      const name = path.basename(work.path);
      expect(name.startsWith(`${process.pid}-render-scene-`)).toBe(true);
      expect(SCRATCH_NAME.test(name)).toBe(true);
      if (process.platform !== 'win32') {
        expect(fs.statSync(work.path).mode & 0o777).toBe(0o700);
        expect(fs.statSync(dirs.tmp).mode & 0o022).toBe(0);
      }
      work.release();
    });

    it('names a folder "work" when what has no letters or digits', () => {
      const work = scratch(dirs, '!!!');
      expect(path.basename(work.path).startsWith(`${process.pid}-work-`)).toBe(true);
      work.release();
    });

    it('removes the folder on release, and release can be called twice', () => {
      const work = scratch(dirs, 'job');
      fs.writeFileSync(path.join(work.path, 'a.txt'), 'x');
      work.release();
      expect(fs.existsSync(work.path)).toBe(false);
      expect(() => work.release()).not.toThrow();
    });

    it('leaves a kept folder in place, marked kept', () => {
      const work = scratch(dirs, 'job', { keep: true });
      work.release();
      expect(work.kept).toBe(true);
      expect(fs.existsSync(path.join(work.path, KEPT_MARKER))).toBe(true);
    });

    it('works in a given folder instead when keep is a path, and never removes it', () => {
      const mine = path.join(tempBase, 'mine', 'here');
      const work = scratch(dirs, 'job', { keep: mine });
      expect(work.path).toBe(mine);
      work.release();
      expect(fs.existsSync(mine)).toBe(true);
    });

    it('takes the group and world write bits off the root', () => {
      if (process.platform === 'win32') return;
      fs.mkdirSync(dirs.tmp, { recursive: true });
      fs.chmodSync(dirs.tmp, 0o777);
      scratch(dirs, 'job').release();
      expect(fs.statSync(dirs.tmp).mode & 0o022).toBe(0);
    });

    it('refuses a root that is a link', () => {
      if (process.platform === 'win32') return;
      const target = path.join(tempBase, 'target');
      fs.mkdirSync(target, { mode: 0o777 });
      fs.mkdirSync(path.dirname(dirs.tmp), { recursive: true });
      fs.symlinkSync(target, dirs.tmp);
      expect(() => scratch(dirs, 'job')).toThrow(/is a link/);
      expect(fs.readdirSync(target)).toEqual([]);
    });

    it('refuses a root that is not a folder', () => {
      fs.mkdirSync(path.dirname(dirs.tmp), { recursive: true });
      fs.writeFileSync(dirs.tmp, 'not a folder');
      expect(() => scratch(dirs, 'job')).toThrow(/is not a folder/);
    });
  });

  describe('withScratch', () => {
    it('removes the folder after fn returns', () => {
      let seen = '';
      const result = withScratch(dirs, 'sync', (folder) => {
        seen = folder;
        fs.writeFileSync(path.join(folder, 'f'), 'x');
        return 42;
      });
      expect(result).toBe(42);
      expect(fs.existsSync(seen)).toBe(false);
    });

    it('removes the folder after fn throws', () => {
      let seen = '';
      expect(() =>
        withScratch(dirs, 'sync', (folder) => {
          seen = folder;
          throw new Error('boom');
        })
      ).toThrow('boom');
      expect(fs.existsSync(seen)).toBe(false);
    });

    it('removes the folder after an async fn resolves or rejects', async () => {
      let seen = '';
      await expect(
        withScratch(dirs, 'async', async (folder) => {
          seen = folder;
          return 'ok';
        })
      ).resolves.toBe('ok');
      expect(fs.existsSync(seen)).toBe(false);

      await expect(
        withScratch(dirs, 'async', async (folder) => {
          seen = folder;
          throw new Error('nope');
        })
      ).rejects.toThrow('nope');
      expect(fs.existsSync(seen)).toBe(false);
    });
  });

  describe('surveying and sweeping', () => {
    function leftover(pid: number, what: string, ageMs: number, kept = false): string {
      const folder = path.join(dirs.tmp, `${pid}-${what}-AbC123`);
      fs.mkdirSync(folder, { recursive: true });
      fs.writeFileSync(path.join(folder, 'data.bin'), Buffer.alloc(1000));
      if (kept) fs.writeFileSync(path.join(folder, KEPT_MARKER), '');
      age(folder, ageMs);
      return folder;
    }

    it('says whose each folder is', () => {
      const dead = deadPid();
      leftover(dead, 'ended', 11 * MINUTE);
      leftover(dead, 'young', 2 * MINUTE);
      leftover(dead, 'kept', 60 * MINUTE, true);
      leftover(process.pid, 'mine', 60 * MINUTE);
      fs.mkdirSync(path.join(dirs.tmp, 'not-a-scratch-folder'));
      const states = Object.fromEntries(surveyScratch(dirs).map((one) => [one.what, one.state]));
      expect(states).toEqual({ ended: 'ended', young: 'young', kept: 'kept', mine: 'running' });
      const ended = surveyScratch(dirs).find((one) => one.what === 'ended');
      expect(ended?.bytes).toBe(1000);
      expect(ended?.pid).toBe(dead);
    });

    it('sweeps only folders whose process has ended and that are unchanged for ten minutes', () => {
      const dead = deadPid();
      const ended = leftover(dead, 'ended', 11 * MINUTE);
      const young = leftover(dead, 'young', 2 * MINUTE);
      const kept = leftover(dead, 'kept', 60 * MINUTE, true);
      const mine = leftover(process.pid, 'mine', 60 * MINUTE);
      const other = path.join(dirs.tmp, 'other');
      fs.mkdirSync(other);
      age(other, 60 * MINUTE);

      const result = sweep(dirs);
      expect(result.removed).toEqual([ended]);
      expect(result.freed).toBe(1000);
      for (const stays of [young, kept, mine, other]) expect(fs.existsSync(stays)).toBe(true);

      expect(sweep(dirs, { keptToo: true }).removed).toEqual([kept]);
    });

    it('never follows or removes a link named like a scratch folder', () => {
      if (process.platform === 'win32') return;
      const target = path.join(tempBase, 'precious');
      fs.mkdirSync(target);
      fs.mkdirSync(dirs.tmp, { recursive: true });
      const link = path.join(dirs.tmp, `${deadPid()}-link-AbC123`);
      fs.symlinkSync(target, link);
      expect(surveyScratch(dirs)).toEqual([]);
      sweep(dirs);
      expect(fs.existsSync(target)).toBe(true);
    });

    it('returns nothing when the root does not exist', () => {
      expect(surveyScratch(dirs)).toEqual([]);
      expect(sweep(dirs)).toEqual({ removed: [], freed: 0 });
    });

    it('sweeps now and then: at most once per period', () => {
      const dead = deadPid();
      const first = leftover(dead, 'first', 11 * MINUTE);
      expect(sweepNowAndThen(dirs)).toBe(1000);
      expect(fs.existsSync(first)).toBe(false);
      expect(fs.existsSync(path.join(dirs.tmp, SWEPT_STAMP))).toBe(true);
      const second = leftover(dead, 'second', 11 * MINUTE);
      expect(sweepNowAndThen(dirs)).toBe(0);
      expect(fs.existsSync(second)).toBe(true);
      expect(sweepNowAndThen(dirs, { everyMs: 0 })).toBe(1000);
    });
  });

  describe('when the process ends', () => {
    function runChild(body: string): { status: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string } {
      const script = path.join(tempBase, 'child.js');
      fs.writeFileSync(
        script,
        `require(${JSON.stringify(TS_NODE)});\n` +
          `const lib = require(${JSON.stringify(SRC)});\n` +
          `const dirs = { tmp: ${JSON.stringify(dirs.tmp)} };\n` +
          body
      );
      const child = spawnSync(process.execPath, [script], { cwd: path.resolve(__dirname, '..'), encoding: 'utf8', timeout: 60_000 });
      return { status: child.status, signal: child.signal, stdout: child.stdout, stderr: child.stderr };
    }

    const folders = () => (fs.existsSync(dirs.tmp) ? fs.readdirSync(dirs.tmp).filter((n) => SCRATCH_NAME.test(n)) : []);

    it('removes unreleased folders on exit, and leaves kept ones', () => {
      const child = runChild(`lib.scratch(dirs, 'gone'); lib.scratch(dirs, 'stays', { keep: true });`);
      expect(child.stderr).toBe('');
      expect(child.status).toBe(0);
      expect(folders().map((n) => n.split('-')[1])).toEqual(['stays']);
    });

    it('removes them on SIGTERM when no other handler is installed, and dies of the signal', () => {
      if (process.platform === 'win32') return;
      const child = runChild(`lib.scratch(dirs, 'job'); process.kill(process.pid, 'SIGTERM'); setTimeout(() => {}, 5000);`);
      expect(child.signal).toBe('SIGTERM');
      expect(folders()).toEqual([]);
    });

    it('leaves a signal to a handler installed before, and cleans up when it exits', () => {
      if (process.platform === 'win32') return;
      const child = runChild(
        `process.on('SIGTERM', () => { console.log('theirs'); process.exit(7); });\n` +
          `lib.scratch(dirs, 'job'); process.kill(process.pid, 'SIGTERM'); setTimeout(() => {}, 5000);`
      );
      expect(child.status).toBe(7);
      expect(child.stdout.trim()).toBe('theirs');
      expect(folders()).toEqual([]);
    });

    it('leaves a signal to a handler installed after, and cleans up when it exits', () => {
      if (process.platform === 'win32') return;
      const child = runChild(
        `lib.scratch(dirs, 'job');\n` +
          `process.on('SIGTERM', () => { console.log('theirs'); setTimeout(() => process.exit(3), 50); });\n` +
          `process.kill(process.pid, 'SIGTERM'); setTimeout(() => {}, 5000);`
      );
      expect(child.status).toBe(3);
      expect(child.stdout.trim()).toBe('theirs');
      expect(folders()).toEqual([]);
    });

    it("never removes a parent's folders from a forked child", () => {
      fs.writeFileSync(
        path.join(tempBase, 'kid.js'),
        `require(${JSON.stringify(TS_NODE)});\n` +
          `const lib = require(${JSON.stringify(SRC)});\n` +
          `lib.scratch({ tmp: ${JSON.stringify(dirs.tmp)} }, 'kid');\n`
      );
      const child = runChild(
        `const fs = require('fs');\n` +
          `const mine = lib.scratch(dirs, 'parent');\n` +
          `const kid = require('child_process').fork(require('path').join(__dirname, 'kid.js'));\n` +
          `kid.on('exit', () => {\n` +
          `  const names = fs.readdirSync(dirs.tmp).filter((n) => lib.SCRATCH_NAME.test(n)).map((n) => n.split('-')[1]);\n` +
          `  console.log(JSON.stringify({ parent: fs.existsSync(mine.path), names }));\n` +
          `});`
      );
      expect(child.stderr).toBe('');
      expect(JSON.parse(child.stdout)).toEqual({ parent: true, names: ['parent'] });
      expect(folders()).toEqual([]);
    });
  });
});
