import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import {
  adoptSpace,
  appstash,
  getSpace,
  keepSpace,
  listSpaces,
  pruneSpaces,
  recordMade,
  space,
  SPACE_RECORD,
  SPACE_VERSION,
  spacesRoot,
  touchSpace,
  unkeepSpace,
} from '../src';

const DAY = 24 * 60 * 60 * 1000;

function today(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function readRecord(folder: string): Record<string, any> {
  return JSON.parse(fs.readFileSync(path.join(folder, SPACE_RECORD), 'utf8'));
}

/** Make a space look as if it was last used `days` ago. */
function aged(folder: string, days: number): void {
  const record = readRecord(folder);
  record.last_used = new Date(Date.now() - days * DAY).toISOString();
  fs.writeFileSync(path.join(folder, SPACE_RECORD), JSON.stringify(record));
}

describe('spaces', () => {
  let tempBase: string;
  let dirs: ReturnType<typeof appstash>;
  const env = { ...process.env };

  beforeEach(() => {
    tempBase = fs.mkdtempSync(path.join(os.tmpdir(), 'appstash-spaces-test-'));
    dirs = appstash('tool', { baseDir: tempBase, tmpRoot: path.join(tempBase, 'tmp') });
    process.env.AI_AGENT = 'an-agent';
    process.env.CLAUDE_SESSION_ID = 'session-1';
  });

  afterEach(() => {
    process.env = { ...env };
    fs.rmSync(tempBase, { recursive: true, force: true });
  });

  describe('making', () => {
    it('makes <cache>/spaces/<YYYY-MM-DD>_<name>/ with a space.json', () => {
      const folder = space(dirs, 'Harbour shorts!', { note: 'three shorts' });
      expect(folder).toBe(path.join(dirs.cache, 'spaces', `${today()}_harbour-shorts`));
      expect(spacesRoot(dirs)).toBe(path.join(dirs.cache, 'spaces'));
      const record = readRecord(folder);
      expect(record).toMatchObject({
        version: SPACE_VERSION,
        name: 'harbour-shorts',
        note: 'three shorts',
        kept: false,
        adopted: null,
        sources: [],
        remake: [],
        made: {},
      });
      expect(record.made_by).toMatchObject({ agent: 'an-agent', session: 'session-1', cwd: process.cwd() });
      expect(typeof record.made_by.command).toBe('string');
      expect(record.created).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+00:00$/);
      expect(record.last_used).toMatch(/\+00:00$/);
    });

    it('reuses the newest space with that name', () => {
      const older = path.join(spacesRoot(dirs), '2020-01-02_takes');
      const newer = path.join(spacesRoot(dirs), '2021-05-06_takes');
      fs.mkdirSync(older, { recursive: true });
      fs.mkdirSync(newer, { recursive: true });
      fs.writeFileSync(path.join(newer, SPACE_RECORD), JSON.stringify({ name: 'takes', note: 'kept note', custom: 1 }));
      expect(space(dirs, 'takes')).toBe(newer);
      const record = readRecord(newer);
      expect(record.note).toBe('kept note');
      expect(record.custom).toBe(1);
    });

    it('refuses a name with no letters or digits, and a record it cannot read', () => {
      expect(() => space(dirs, '!!!')).toThrow(/not a name for a space/);
      const broken = path.join(spacesRoot(dirs), '2020-01-02_broken');
      fs.mkdirSync(broken, { recursive: true });
      fs.writeFileSync(path.join(broken, SPACE_RECORD), '{nope');
      expect(() => space(dirs, 'broken')).toThrow(/cannot be read/);
    });

    it('keeps, unkeeps and touches by name or by path', () => {
      const folder = space(dirs, 'cut');
      aged(folder, 3);
      keepSpace(dirs, 'cut');
      expect(readRecord(folder).kept).toBe(true);
      expect(getSpace(dirs, 'cut')?.keptWhy).toBe('kept');
      unkeepSpace(dirs, folder);
      expect(readRecord(folder).kept).toBe(false);
      expect(Date.now() - (getSpace(dirs, folder)?.lastUsed ?? 0)).toBeLessThan(DAY);
      aged(folder, 3);
      touchSpace(dirs, 'cut');
      expect(Date.now() - (getSpace(dirs, 'cut')?.lastUsed ?? 0)).toBeLessThan(DAY);
      expect(() => keepSpace(dirs, 'missing')).toThrow(/no space/);
    });

    it('finds a space by a relative path to its folder', () => {
      const folder = space(dirs, 'rel');
      const relative = path.relative(process.cwd(), folder);
      expect(getSpace(dirs, relative)?.home).toBe(folder);
      expect(keepSpace(dirs, relative)).toBe(folder);
    });

    it('never follows a spaces folder that is a link', () => {
      if (process.platform === 'win32') return;
      const elsewhere = path.join(tempBase, 'elsewhere');
      fs.mkdirSync(path.join(elsewhere, '2020-01-02_old'), { recursive: true });
      fs.writeFileSync(path.join(elsewhere, '2020-01-02_old', SPACE_RECORD), JSON.stringify({ name: 'old', last_used: '2020-01-02T00:00:00+00:00' }));
      fs.mkdirSync(dirs.cache, { recursive: true });
      fs.symlinkSync(elsewhere, spacesRoot(dirs));
      expect(listSpaces(dirs)).toEqual([]);
      pruneSpaces(dirs, { capBytes: 0 });
      expect(fs.existsSync(path.join(elsewhere, '2020-01-02_old'))).toBe(true);
    });

    it('lists spaces, the most lately used first, with sizes', () => {
      const a = space(dirs, 'a');
      const b = space(dirs, 'b');
      fs.writeFileSync(path.join(b, 'x.bin'), Buffer.alloc(100));
      aged(a, 2);
      aged(b, 1);
      const listed = listSpaces(dirs, { sized: true });
      expect(listed.map((s) => s.name)).toEqual(['b', 'a']);
      expect(listed[0].bytes).toBeGreaterThanOrEqual(100);
    });
  });

  describe('adopting', () => {
    it('records a folder where it is, writes nothing into it, and finds it again', () => {
      const mine = path.join(tempBase, 'work', 'shoot');
      fs.mkdirSync(mine, { recursive: true });
      fs.writeFileSync(path.join(mine, 'take.wav'), 'x');
      const real = fs.realpathSync(mine);
      expect(adoptSpace(dirs, mine, 'Shoot', { note: 'from before' })).toBe(real);
      expect(fs.readdirSync(mine)).toEqual(['take.wav']);
      const found = getSpace(dirs, 'shoot');
      expect(found).toMatchObject({ adopted: real, path: real, keptWhy: 'adopted where it is', note: 'from before' });
      expect(path.dirname(found!.home)).toBe(spacesRoot(dirs));
      expect(space(dirs, 'shoot')).toBe(real);
      expect(adoptSpace(dirs, mine)).toBe(real);
      expect(listSpaces(dirs)).toHaveLength(1);
    });

    it('refuses what is not a folder, and folders in the spaces folder', () => {
      expect(() => adoptSpace(dirs, path.join(tempBase, 'missing'))).toThrow(/not a folder/);
      const inside = space(dirs, 'inside');
      expect(() => adoptSpace(dirs, inside)).toThrow(/in the spaces folder/);
    });

    it('never trims an adopted folder, nor counts it against the cap', () => {
      const mine = path.join(tempBase, 'big');
      fs.mkdirSync(mine);
      fs.writeFileSync(path.join(mine, 'big.bin'), Buffer.alloc(5000));
      adoptSpace(dirs, mine);
      aged(getSpace(dirs, 'big')!.home, 30);
      const report = pruneSpaces(dirs, { capBytes: 0 });
      expect(report.bytes).toBe(0);
      expect(report.going).toEqual([]);
      expect(fs.existsSync(path.join(mine, 'big.bin'))).toBe(true);
    });
  });

  describe('what keeps a space', () => {
    it('is cache when every file in it is in the made manifest, unchanged', () => {
      const folder = space(dirs, 'renders');
      fs.mkdirSync(path.join(folder, 'out'));
      fs.writeFileSync(path.join(folder, 'out', 'a.mp4'), 'a');
      fs.writeFileSync(path.join(folder, 'b.wav'), 'b');
      recordMade(dirs, 'renders', [path.join(folder, 'out', 'a.mp4'), 'b.wav'], { command: 'tool render', sources: ['/in/x.mov'] });
      const record = readRecord(folder);
      expect(Object.keys(record.made).sort()).toEqual(['b.wav', 'out/a.mp4']);
      expect(record.remake).toEqual(['tool render']);
      expect(record.sources).toEqual(['/in/x.mov']);
      expect(getSpace(dirs, 'renders')?.keptWhy).toBeNull();
    });

    it('is kept when it holds a file not in the manifest', () => {
      const folder = space(dirs, 'script');
      fs.writeFileSync(path.join(folder, 'notes.conv'), 'by hand');
      expect(getSpace(dirs, 'script')?.keptWhy).toBe('holds notes.conv, which the tool did not write');
    });

    it('is kept when a file changed after the tool recorded it', () => {
      const folder = space(dirs, 'edit');
      const file = path.join(folder, 'cut.conv');
      fs.writeFileSync(file, 'tool');
      const past = new Date(Date.now() - DAY);
      fs.utimesSync(file, past, past);
      recordMade(dirs, 'edit', [file]);
      expect(getSpace(dirs, 'edit')?.keptWhy).toBeNull();
      fs.writeFileSync(file, 'person');
      expect(getSpace(dirs, 'edit')?.keptWhy).toBe('holds cut.conv, changed since the tool wrote it');
    });

    it('ignores dot files, and is kept when its record cannot be read', () => {
      const folder = space(dirs, 'dots');
      fs.writeFileSync(path.join(folder, '.DS_Store'), 'x');
      expect(getSpace(dirs, 'dots')?.keptWhy).toBeNull();
      fs.writeFileSync(path.join(folder, SPACE_RECORD), 'not json');
      expect(getSpace(dirs, 'dots')).toMatchObject({ unread: true, keptWhy: `its ${SPACE_RECORD} cannot be read` });
    });

    it('is kept, and not rewritten, when its record is a newer version', () => {
      const folder = space(dirs, 'future');
      const record = readRecord(folder);
      fs.writeFileSync(path.join(folder, SPACE_RECORD), JSON.stringify({ ...record, version: SPACE_VERSION + 1 }));
      expect(getSpace(dirs, 'future')?.keptWhy).toMatch(/newer than this tool reads/);
      expect(() => touchSpace(dirs, 'future')).toThrow(/update this tool/);
      expect(() => space(dirs, 'future')).toThrow(/update this tool/);
      expect(readRecord(folder).version).toBe(SPACE_VERSION + 1);
    });

    it('records a file called __proto__ like any other', () => {
      const folder = space(dirs, 'proto');
      fs.writeFileSync(path.join(folder, '__proto__'), 'x');
      recordMade(dirs, 'proto', ['__proto__']);
      expect(Object.keys(readRecord(folder).made)).toEqual(['__proto__']);
      expect(getSpace(dirs, 'proto')?.keptWhy).toBeNull();
    });

    it('refuses to record a file outside the space', () => {
      space(dirs, 'outside');
      expect(() => recordMade(dirs, 'outside', [path.join(tempBase, 'elsewhere.txt')])).toThrow(/not in the space/);
      expect(() => recordMade(dirs, 'outside', ['../x'])).toThrow(/not in the space/);
    });
  });

  describe('pruning', () => {
    function filled(name: string, bytes: number, days: number): string {
      const folder = space(dirs, name);
      const file = path.join(folder, 'out.bin');
      fs.writeFileSync(file, Buffer.alloc(bytes));
      recordMade(dirs, name, [file]);
      aged(folder, days);
      return folder;
    }

    it('lets the least lately used cache spaces go, whole, down to the cap', () => {
      const oldest = filled('oldest', 1000, 5);
      const kept = filled('kept', 1000, 4);
      keepSpace(dirs, 'kept');
      aged(kept, 4);
      const personal = filled('personal', 1000, 3);
      fs.writeFileSync(path.join(personal, 'mine.txt'), 'hand-made');
      const middle = filled('middle', 1000, 2);
      const recent = filled('recent', 1000, 0);

      const dry = pruneSpaces(dirs, { capBytes: 2500, dryRun: true });
      expect(dry.going.map((s) => s.name)).toEqual(['oldest', 'middle']);
      expect(fs.existsSync(oldest)).toBe(true);

      const report = pruneSpaces(dirs, { capBytes: 1500 });
      expect(report.going.map((s) => s.name)).toEqual(['oldest', 'middle']);
      expect(report.held).toMatch(/over the cap/);
      expect(fs.existsSync(oldest)).toBe(false);
      expect(fs.existsSync(middle)).toBe(false);
      for (const stays of [kept, personal, recent]) expect(fs.existsSync(stays)).toBe(true);
    });

    it('clears what a removal by a process that has ended left behind', () => {
      filled('a', 10, 0);
      const { spawnSync } = require('child_process');
      const dead = spawnSync(process.execPath, ['-e', '']).pid;
      const leftover = path.join(spacesRoot(dirs), `.removing-2020-01-02_x-${dead}`);
      fs.mkdirSync(leftover);
      expect(listSpaces(dirs).map((s) => s.name)).toEqual(['a']);
      pruneSpaces(dirs, { capBytes: 1 << 30 });
      expect(fs.existsSync(leftover)).toBe(false);
    });

    it('lets nothing go without a cap', () => {
      const folder = filled('a', 1000, 30);
      expect(pruneSpaces(dirs).going).toEqual([]);
      expect(fs.existsSync(folder)).toBe(true);
    });

    it('lets a space go no more once a person writes into it', () => {
      const folder = filled('busy', 1000, 5);
      const chosen = pruneSpaces(dirs, { capBytes: 0, dryRun: true });
      expect(chosen.going).toHaveLength(1);
      fs.writeFileSync(path.join(folder, 'new.txt'), 'a person just wrote this');
      const report = pruneSpaces(dirs, { capBytes: 0 });
      expect(report.going).toEqual([]);
      expect(fs.existsSync(folder)).toBe(true);
    });
  });
});
