const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve, delimiter } = require('node:path');

const cli = resolve(__dirname, '../dist/cli.js');
const site = 'example-org/example-site';
const targets = {
  AWS_REGION: 'us-east-1',
  AWS_S3_BUCKET: 'example-site-bucket',
  AWS_CLOUDFRONT_DISTRIBUTION_ID: 'EXAMPLE123',
  SITE_URL: 'https://example.test/',
  AWS_PROFILE: 'example-local',
};

const tempDirectories = [];
afterEach(() => {
  for (const cwd of tempDirectories.splice(0)) rmSync(cwd, { recursive: true, force: true });
});

function fixture() {
  const cwd = mkdtempSync(join(tmpdir(), 'static-site-deploy-'));
  tempDirectories.push(cwd);
  const env = {
    APPSTASH_BASE_DIR: cwd,
    PATH: [cwd, process.env.PATH].join(delimiter),
    CALLS: join(cwd, 'calls.log'),
  };
  const cliRun = (args, extra = {}) => spawnSync(process.execPath, [cli, ...args], {
    cwd, env: { ...env, ...extra }, encoding: 'utf8',
  });
  const mock = (name, body) => writeFileSync(join(cwd, name), '#!/usr/bin/env node\n' + body, { mode: 0o755 });
  const calls = () => readFileSync(env.CALLS, 'utf8').trim().split('\n').map(JSON.parse);
  calls.path = env.CALLS;
  return { cwd, env, cliRun, mock, calls };
}

test('setup stores only targets and profile for the selected site; env overrides the stash', () => {
  const { cliRun, cwd } = fixture();
  const setup = cliRun(['setup', '--site', site, '--yes'], { ...targets, FAKE_SECRET: 'not-for-the-store' });
  assert.equal(setup.status, 0, setup.stderr);
  const local = cliRun(['check', '--site', site]);
  assert.equal(local.status, 0, local.stderr);
  const invalid = cliRun(['check', '--site', site], { AWS_S3_BUCKET: 's3://not-a-bucket-name' });
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /AWS_S3_BUCKET/);
  const unrelated = cliRun(['check', '--site', 'example-org/other-site']);
  assert.notEqual(unrelated.status, 0);
  const ci = cliRun(['check', '--site', site], { CI: 'true' });
  assert.notEqual(ci.status, 0);
  assert.match(ci.stderr, /AWS_REGION/);
  const file = readFileSync(join(cwd, '.static-site-deploy', 'config', 'vars', 'example-org%2Fexample-site.json'), 'utf8');
  assert.doesNotMatch(file, /FAKE_SECRET|not-for-the-store/);
});

test('setup preserves a saved AWS profile when ambient credentials make it optional', () => {
  const { cliRun, cwd } = fixture();
  const args = ['setup', '--site', site, '--yes'];
  const original = cliRun(args, targets);
  assert.equal(original.status, 0, original.stderr);
  const updated = cliRun(args, {
    ...targets, AWS_PROFILE: undefined, AWS_REGION: 'us-west-2',
    AWS_ACCESS_KEY_ID: 'example-key', AWS_SECRET_ACCESS_KEY: 'example-secret',
  });
  assert.equal(updated.status, 0, updated.stderr);
  const local = cliRun(['check', '--site', site]);
  assert.equal(local.status, 0, local.stderr);
  const file = readFileSync(join(cwd, '.static-site-deploy', 'config', 'vars', 'example-org%2Fexample-site.json'), 'utf8');
  assert.match(file, /example-local/);
  assert.match(file, /us-west-2/);
  assert.doesNotMatch(file, /example-key|example-secret/);
});

test('checks the exported directory without AWS settings and exits nonzero for issues', () => {
  const { cliRun, cwd } = fixture();
  mkdirSync(join(cwd, 'out'));
  writeFileSync(join(cwd, 'out', 'index.html'), '<a href="/missing">Missing</a>');
  writeFileSync(join(cwd, 'out', 'sitemap.xml'), '<urlset><url><loc>https://example.com/</loc></url></urlset>');
  const result = cliRun(['check', 'out']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Static export check failed \(3 issues\)/);
  assert.match(result.stderr, /Missing twitter:card meta tag/);
  assert.match(result.stderr, /Broken internal link/);
  assert.match(result.stderr, /Orphan sitemap page/);
});

function fakeDeploy() {
  const fixtureState = fixture();
  const { cwd, mock } = fixtureState;
  mkdirSync(join(cwd, 'out', 'new-page'), { recursive: true });
  for (const key of ['index.html', 'new-page/index.html', 'asset.js']) {
    writeFileSync(join(cwd, 'out', key), '');
  }
  const log = "const args = process.argv.slice(2); require('node:fs').appendFileSync(process.env.CALLS, JSON.stringify([";
  mock('aws', log + `'aws', ...args]) + '\\n');
const [service, command] = args;
if (process.env.FAIL_ALIAS && args.includes(process.env.FAIL_ALIAS)) process.exit(7);
if (command === 'create-invalidation') console.log('{"Invalidation":{"Id":"EXAMPLE"}}');
if (command === 'wait' && process.env.WAIT_FAILURE) process.exit(9);
if (command === 'list-objects-v2') {
  if (args.includes('--continuation-token')) {
    console.log(JSON.stringify({Contents: [{Key: 'manual/data.json'}, ...(process.env.EXTRA_KEY ? [{Key: process.env.EXTRA_KEY}] : [])]}));
  } else {
    console.log(JSON.stringify({
      Contents: [...['old.html', '_next/static/old.js', 'new-page', 'asset.js', 'old-lesson.md', 'llms.txt'].map(Key => ({Key})),
        ...JSON.parse(process.env.LISTED_OBJECTS ?? '[]')],
      IsTruncated: true, NextContinuationToken: process.env.TOKEN ?? 'page-2',
    }));
  }
}
if (command === 'delete-objects') console.log(process.env.DELETE_ERROR ?? '{}');
`);
  mock('curl', log + `'curl', ...args]) + '\\n');
if (process.env.HOME_BODY) process.stdout.write(Buffer.from(process.env.HOME_BODY, 'base64'));
else process.stdout.write('<html></html>');
process.stdout.write('\\n' + (process.env.HTTP_STATUS ?? '200 text/html'));
`);
  return fixtureState;
}

test('uploads and refreshes aliases before verifying and pruning across pages', () => {
  const { cliRun, calls } = fakeDeploy();
  const result = cliRun(['deploy', '--site', site, '--preserve', '*.md', '--preserve', 'llms.txt', '--preserve', 'manual/*'], {
    ...targets, AWS_PROFILE: undefined, GITHUB_ACTIONS: 'true',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(calls().map(([tool, service, command]) => tool === 'curl' ? 'check' : `${service} ${command}`), [
    's3api list-objects-v2', 's3api list-objects-v2', 's3 cp', 's3 cp', 's3 cp', 's3api copy-object',
    'cloudfront create-invalidation', 'cloudfront wait', 'check', 's3api delete-objects',
    'cloudfront create-invalidation',
  ]);
  const upload = calls().find(args => args[4] === 's3://example-site-bucket/index.html');
  assert.deepEqual(upload.slice(5), ['--cache-control', 'public, max-age=0, must-revalidate']);
  const copy = calls().find(args => args[2] === 'copy-object');
  assert.ok(copy.includes('--copy-source=example-site-bucket/new-page/index.html') && copy.includes('--key=new-page'));
  assert.equal(copy.at(-1), 'public, max-age=0, must-revalidate');
  const deleteArgs = calls().find(args => args[2] === 'delete-objects');
  assert.deepEqual(JSON.parse(deleteArgs[deleteArgs.indexOf('--delete') + 1]), {
    Objects: [{ Key: 'old.html' }, { Key: '_next/static/old.js' }],
  });
});

test('prefers the directory index when both forms produce the same extensionless alias', () => {
  const { cwd, cliRun, calls } = fakeDeploy();
  mkdirSync(join(cwd, 'out', '404'));
  writeFileSync(join(cwd, 'out', '404', 'index.html'), '');
  writeFileSync(join(cwd, 'out', '404.html'), '');
  const result = cliRun(['deploy', '--site', site], targets);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(calls().filter(args => args.includes('--key=404')).map(args => args[5]), [
    '--copy-source=example-site-bucket/404/index.html',
  ]);
});

test('copies aliases with bounded concurrency and waits for every copy before invalidating', () => {
  const { cwd, cliRun, calls } = fakeDeploy();
  for (let index = 0; index < 20; index++) writeFileSync(join(cwd, 'out', `page-${index}.html`), '');
  const preload = join(cwd, 'track-spawn.cjs');
  writeFileSync(preload, `
const childProcess = require('node:child_process');
const { appendFileSync } = require('node:fs');
const spawn = childProcess.spawn;
childProcess.spawn = (command, args, options) => {
  const child = spawn(command, args, options);
  if (command === 'aws' && args[1] === 'copy-object') {
    const record = event => appendFileSync(process.env.CALLS, JSON.stringify([event, args.find(arg => arg.startsWith('--key='))]) + '\\n');
    record('copy-start');
    child.once('close', () => record('copy-close'));
  }
  return child;
};
`);
  const result = cliRun(['deploy', '--site', site, '--trailing-slash-aliases'], {
    ...targets, NODE_OPTIONS: `--require="${preload}"`,
  });
  assert.equal(result.status, 0, result.stderr);
  const events = calls();
  assert.ok(events.findLastIndex(args => args[2] === 'cp') < events.findIndex(args => args[0] === 'copy-start'));
  const invalidation = events.findIndex(args => args[2] === 'create-invalidation');
  const active = new Set();
  let peak = 0;
  let completed = 0;
  for (const [event, destination] of events.slice(2, invalidation)) {
    if (event === 'copy-start') {
      active.add(destination);
      peak = Math.max(peak, active.size);
    } else if (event === 'copy-close') {
      assert.ok(active.delete(destination));
      completed++;
    }
  }
  assert.ok(peak > 1 && peak <= 16, `peak concurrent copies: ${peak}`);
  assert.equal(completed, 22);
  assert.equal(active.size, 0);
});

test('does not invalidate, health-check, or prune after an alias copy fails', () => {
  const { cliRun, calls } = fakeDeploy();
  const result = cliRun(['deploy', '--site', site, '--trailing-slash-aliases'], {
    ...targets, FAIL_ALIAS: '--key=new-page/',
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /AWS s3api copy-object failed for alias "new-page\/" \(7\)/);
  assert.ok(calls().some(args => args.includes('--key=new-page')));
  assert.ok(!calls().some(args => args[0] === 'curl' || args[1] === 'cloudfront' || args[2] === 'delete-objects'));
});

test('continues to invalidate when there are no aliases', () => {
  const { cwd, cliRun, calls } = fakeDeploy();
  rmSync(join(cwd, 'out', 'new-page'), { recursive: true });
  const result = cliRun(['deploy', '--site', site], targets);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(calls().slice(2, 5).map(args => args.slice(1, 3)), [
    ['s3', 'cp'], ['s3', 'cp'], ['cloudfront', 'create-invalidation'],
  ]);
});

test('dry run lists planned changes and only sends read-only S3 listing requests', () => {
  const { cliRun, calls } = fakeDeploy();
  const result = cliRun(['deploy', '--site', site, '--dry-run', '--trailing-slash-aliases', '--preserve', 'manual/*'], {
    ...targets, EXTRA_KEY: 'new-page/', HTTP_STATUS: '503 text/html',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Would upload "index.html"/);
  assert.match(result.stdout, /Would copy "new-page\/index.html" to "new-page\/"/);
  assert.match(result.stdout, /Would delete "old.html"/);
  assert.doesNotMatch(result.stdout, /Would delete "(?:manual\/data\.json|new-page\/|asset\.js)"/);
  assert.deepEqual(calls().map(args => args.slice(0, 3)), [
    ['aws', 's3api', 'list-objects-v2'], ['aws', 's3api', 'list-objects-v2'],
  ]);
});

test.each(['a space%', '-archive'])('copies a trailing-slash alias for %s and keeps it during pruning', route => {
  const { cwd, cliRun, calls } = fakeDeploy();
  mkdirSync(join(cwd, 'out', route));
  writeFileSync(join(cwd, 'out', route, 'index.html'), '');
  const result = cliRun(['deploy', '--site', site, '--trailing-slash-aliases'], {
    ...targets, EXTRA_KEY: `${route}/`,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(calls().some(args => args.includes(`--key=${route}`)));
  assert.deepEqual(calls().find(args => args[2] === 'copy-object' && args.includes(`--key=${route}/`)).slice(0, 7), [
    'aws', 's3api', 'copy-object', '--bucket', 'example-site-bucket',
    `--copy-source=example-site-bucket/${route}/index.html`, `--key=${route}/`,
  ]);
  const deleteArgs = calls().find(args => args[2] === 'delete-objects');
  assert.ok(!JSON.parse(deleteArgs.at(-3)).Objects.some(({ Key }) => Key === `${route}/`));
});

test('skips matching files and aliases and repairs stale aliases independently', () => {
  const { cliRun, calls } = fakeDeploy();
  const matches = ['index.html', 'new-page/index.html', 'asset.js', 'new-page'].map(Key => ({
    Key, Size: 0, ETag: '"d41d8cd98f00b204e9800998ecf8427e"',
  }));
  const result = cliRun(['deploy', '--site', site, '--trailing-slash-aliases'], {
    ...targets, LISTED_OBJECTS: JSON.stringify(matches), EXTRA_KEY: 'new-page/',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(calls().filter(args => args[2] === 'cp').length, 0);
  assert.deepEqual(calls().filter(args => args[2] === 'copy-object').map(args => args[6]), ['--key=new-page/']);
});

test('sets per-file cache headers and supports refreshing metadata on existing files', () => {
  const { cliRun, calls, cwd } = fakeDeploy();
  mkdirSync(join(cwd, 'out', '_next', 'static'), { recursive: true });
  for (const key of ['_next/static/chunk.js', 'example.png', 'notes.md']) writeFileSync(join(cwd, 'out', key), '');
  const result = cliRun(['deploy', '--site', site, '--refresh-cache-control', '--cache-control', '*.md=no-cache'], {
    ...targets, LISTED_OBJECTS: JSON.stringify([{ Key: 'notes.md', Size: 0, ETag: '"d41d8cd98f00b204e9800998ecf8427e"' }]),
  });
  assert.equal(result.status, 0, result.stderr);
  const upload = key => calls().find(args => args[4] === `s3://example-site-bucket/${key}`).slice(5);
  assert.deepEqual(upload('_next/static/chunk.js'), ['--cache-control', 'public, max-age=31536000, immutable']);
  assert.deepEqual(upload('example.png'), ['--cache-control', 'public, max-age=86400']);
  assert.deepEqual(upload('notes.md'), ['--cache-control', 'no-cache', '--content-type', 'text/plain; charset=utf-8']);
});

for (const [label, additional, error] of [
  ['invalidation fails', { WAIT_FAILURE: '1' }, /cloudfront wait failed/],
  ['homepage is unhealthy', { HTTP_STATUS: '503 text/html' }, /HTTP 200 with HTML/],
  ['object listing is incomplete', { TOKEN: '' }, /listing is incomplete/],
]) {
  test(`does not delete when ${label}`, () => {
    const { cliRun, calls } = fakeDeploy();
    const result = cliRun(['deploy', '--site', site], { ...targets, ...additional });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, error);
    assert.ok(!calls().find(args => args[2] === 'delete-objects'));
  });
}

test.each([
  ['exact bytes', 0x80, '200 text/html', null],
  ['different bytes that decode to the same text', 0x81, '200 text/html', /does not match the exported index.html/],
  ['matching bytes and unsuccessful status', 0x80, '503 text/html', /HTTP 200 with HTML/],
])('verifies the homepage before pruning: %s', (_label, remoteByte, status, error) => {
  const { cwd, cliRun, calls } = fakeDeploy();
  const home = byte => Buffer.concat([Buffer.from('<html>'), Buffer.from([byte]), Buffer.from('</html>\n')]);
  writeFileSync(join(cwd, 'out', 'index.html'), home(0x80));
  const result = cliRun(['deploy', '--site', site, '--verify-homepage'], {
    ...targets, HOME_BODY: home(remoteByte).toString('base64'), HTTP_STATUS: status,
  });
  if (error) {
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, error);
  } else {
    assert.equal(result.status, 0, result.stderr);
  }
  assert.equal(calls().some(args => args[2] === 'delete-objects'), !error);
});

test('fails on S3 per-key delete errors without a second invalidation', () => {
  const { cliRun, calls } = fakeDeploy();
  const result = cliRun(['deploy', '--site', site], {
    ...targets, DELETE_ERROR: '{"Errors":[{"Code":"AccessDenied","Key":"old.html"}]}',
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /S3 object deletion failed.*AccessDenied/);
  assert.equal(calls().filter(args => args[2] === 'create-invalidation').length, 1);
});

const provisionArgs = ['setup', '--site', site, '--provision', '--yes', '--reviewer', 'example-reviewer',
  '--account-id', '123456789012', '--role-name', 'example-deploy', '--branch', 'release'];

const discoveryArgs = ['setup', '--site', 'example-org/site.example', '--provision', '--yes',
  '--role-name', 'example-deploy', '--dry-run'];

function fakeDiscovery({
  origins = ['fixture-bucket.s3.amazonaws.com'],
  targetOriginId = 'origin-0',
  orderedOriginIds = [],
  aliases = [['www.site.example', 'SITE.EXAMPLE']],
  location = null,
  fail = [],
} = {}) {
  const state = fixture();
  const items = aliases.map((names, index) => ({
    Id: `FIXTURE${index}`,
    Aliases: { Items: names },
    DefaultCacheBehavior: { TargetOriginId: targetOriginId },
    CacheBehaviors: { Items: orderedOriginIds.map(TargetOriginId => ({ PathPattern: '/*', TargetOriginId })) },
    Origins: {
      Items: origins.map((origin, index) => ({
        Id: `origin-${index}`,
        ...(typeof origin === 'string' ? { DomainName: origin } : origin),
      })),
    },
  }));
  const responses = {
    'cloudfront list-distributions': { DistributionList: { Items: items } },
    's3api get-bucket-location': { LocationConstraint: location },
    'sts get-caller-identity': { Account: '123456789012' },
  };
  state.mock('aws', `
const args = process.argv.slice(2);
require('node:fs').appendFileSync(process.env.CALLS, JSON.stringify([
  process.env.AWS_PROFILE, process.env.AWS_CLI_AUTO_PROMPT, ...args,
]) + '\\n');
const command = args.slice(0, 2).join(' ');
const response = ${JSON.stringify(responses)}[command];
if (${JSON.stringify(fail)}.includes(command) || !response) process.exit(99);
console.log(JSON.stringify(response));
`);
  return state;
}

test.each([
  ['fixture-bucket.s3.amazonaws.com', null, 'us-east-1'],
  ['fixture-bucket.s3.us-west-2.amazonaws.com', 'us-west-2', 'us-west-2'],
  ['fixture-bucket.s3-website-us-east-1.amazonaws.com', '', 'us-east-1'],
  ['fixture-bucket.s3-website.eu-west-1.amazonaws.com', 'EU', 'eu-west-1'],
])('discovers targets with a profile and origin %s', (origin, location, region) => {
  const { cliRun, calls } = fakeDiscovery({
    origins: ['other-bucket.s3.amazonaws.com', origin], targetOriginId: 'origin-1', orderedOriginIds: ['origin-1'], location,
  });
  const result = cliRun(discoveryArgs, { AWS_PROFILE: targets.AWS_PROFILE });
  assert.equal(result.status, 0, result.stderr);
  for (const [key, value] of Object.entries({
    SITE_URL: 'https://site.example',
    AWS_CLOUDFRONT_DISTRIBUTION_ID: 'FIXTURE0',
    AWS_S3_BUCKET: 'fixture-bucket',
    AWS_REGION: region,
    AWS_ACCOUNT_ID: '123456789012',
  })) {
    assert.ok(result.stdout.includes(`Discovered ${key}: ${value}\n`));
  }
  assert.deepEqual(calls(), [
    [targets.AWS_PROFILE, 'off', 'cloudfront', 'list-distributions', '--output', 'json'],
    [targets.AWS_PROFILE, 'off', 's3api', 'get-bucket-location', '--bucket', 'fixture-bucket', '--output', 'json'],
    [targets.AWS_PROFILE, 'off', 'sts', 'get-caller-identity', '--output', 'json'],
  ]);
});

test('honors explicit targets and account ID without calling AWS', () => {
  const { cliRun, calls } = fakeDiscovery();
  const result = cliRun([...discoveryArgs, '--account-id', '234567890123'], { ...targets, AWS_ACCOUNT_ID: '123456789012' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /arn:aws:cloudfront::234567890123:distribution\/EXAMPLE123/);
  assert.doesNotMatch(result.stdout, /Discovered /);
  assert.equal(existsSync(calls.path), false);
});

test('uses the explicit distribution to discover a bucket and preserves an explicit region', () => {
  const { cliRun, calls } = fakeDiscovery({ aliases: [[], ['site.example']] });
  const result = cliRun(discoveryArgs, {
    AWS_PROFILE: targets.AWS_PROFILE, AWS_CLOUDFRONT_DISTRIBUTION_ID: 'FIXTURE0',
    AWS_REGION: 'us-west-2', AWS_ACCOUNT_ID: '123456789012',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Discovered AWS_S3_BUCKET: fixture-bucket/);
  assert.doesNotMatch(result.stdout, /Discovered AWS_(?:CLOUDFRONT|REGION|ACCOUNT)/);
  assert.deepEqual(calls().map(call => call.slice(2, 4)), [['cloudfront', 'list-distributions']]);
});

test.each([
  [{ aliases: [] }, 'AWS_CLOUDFRONT_DISTRIBUTION_ID'],
  [{ aliases: [['site.example'], ['site.example']] }, 'AWS_CLOUDFRONT_DISTRIBUTION_ID'],
  [{ origins: ['first-bucket.s3.amazonaws.com', 'other-bucket.s3.amazonaws.com'], targetOriginId: 'origin-group' }, 'AWS_S3_BUCKET'],
  [{ fail: ['s3api get-bucket-location'] }, 'AWS_REGION'],
  [{ fail: ['sts get-caller-identity'] }, 'AWS_ACCOUNT_ID'],
])('leaves unresolved values unset for unattended setup (%j)', (options, missing) => {
  const { cliRun } = fakeDiscovery(options);
  const result = cliRun(discoveryArgs, { AWS_PROFILE: targets.AWS_PROFILE });
  assert.notEqual(result.status, 0);
  assert.ok(result.stderr.includes(missing));
  assert.ok(!result.stdout.includes(`Discovered ${missing}:`));
});

test.each([
  [['custom.example', 'secondary-bucket.s3.amazonaws.com'], /default origin is not an S3 bucket endpoint/],
  [[{ DomainName: 'fixture-bucket.s3.amazonaws.com', OriginPath: '/prefix' }], /default origin serves an OriginPath prefix/],
])('does not infer a bucket when the default origin is unsuitable (%j)', (origins, reason) => {
  const { cliRun, calls } = fakeDiscovery({ origins });
  const result = cliRun(discoveryArgs, { AWS_PROFILE: targets.AWS_PROFILE });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, reason);
  assert.match(result.stdout, /Discovered AWS_CLOUDFRONT_DISTRIBUTION_ID: FIXTURE0/);
  assert.doesNotMatch(result.stdout, /Discovered AWS_S3_BUCKET:/);
  assert.deepEqual(calls().map(call => call.slice(2, 4)), [['cloudfront', 'list-distributions']]);
});

test('does not infer a bucket when an ordered cache behavior targets a different origin', () => {
  const { cliRun, calls } = fakeDiscovery({
    origins: ['fixture-bucket.s3.amazonaws.com', 'other.example'],
    orderedOriginIds: ['origin-1'],
  });
  const result = cliRun(discoveryArgs, { AWS_PROFILE: targets.AWS_PROFILE });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /ordered cache behavior targets a different origin/);
  assert.doesNotMatch(result.stdout, /Discovered AWS_S3_BUCKET:/);
  assert.deepEqual(calls().map(call => call.slice(2, 4)), [['cloudfront', 'list-distributions']]);
});

test('prompts for undiscovered values after an AWS failure, not for discovered values', () => {
  const { cliRun, cwd } = fakeDiscovery({ fail: ['cloudfront list-distributions', 'sts get-caller-identity'] });
  const preload = join(cwd, 'prompt.cjs');
  writeFileSync(preload, `
const { createRequire } = require('node:module');
const { Inquirerer } = createRequire(${JSON.stringify(cli)})('inquirerer');
const answers = ${JSON.stringify({
    AWS_S3_BUCKET: targets.AWS_S3_BUCKET,
    AWS_CLOUDFRONT_DISTRIBUTION_ID: targets.AWS_CLOUDFRONT_DISTRIBUTION_ID,
    AWS_REGION: targets.AWS_REGION,
    AWS_ACCOUNT_ID: '123456789012',
  })};
process.stdin.isTTY = process.stdout.isTTY = true;
Inquirerer.prototype.text = async question => {
  if (!Object.hasOwn(answers, question.name)) throw new Error('Unexpected prompt: ' + question.name);
  console.log('Prompted: ' + question.name);
  return answers[question.name];
};
`);
  const result = cliRun([...discoveryArgs.filter(arg => arg !== '--yes'), '--reviewer', 'example-reviewer'], {
    AWS_PROFILE: targets.AWS_PROFILE, NODE_OPTIONS: `--require="${preload}"`,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.match(/Prompted: \w+/g)?.sort(), [
    'Prompted: AWS_ACCOUNT_ID', 'Prompted: AWS_CLOUDFRONT_DISTRIBUTION_ID', 'Prompted: AWS_REGION', 'Prompted: AWS_S3_BUCKET',
  ]);
});

test.each([
  ['setup', 'site.example', { CI: 'true' }],
  ['setup', 'not-a-domain', {}],
  ['check', 'site.example', {}],
  ['deploy', 'site.example', {}],
])('does not discover site settings for %s on %s with %j', (command, repo, env) => {
  const { cliRun, calls } = fakeDiscovery();
  const result = cliRun([command, '--site', `example-org/${repo}`, ...(command === 'setup' ? ['--dry-run'] : [])], {
    ...targets, ...env, SITE_URL: undefined,
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /SITE_URL/);
  assert.equal(existsSync(calls.path), false);
});

test('rejects unattended provisioning without confirmation before saving local settings', () => {
  const { cliRun } = fixture();
  const result = cliRun(provisionArgs.filter(arg => arg !== '--yes'), targets);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Unattended cloud provisioning requires --provision --yes/);
  assert.notEqual(cliRun(['check', '--site', site]).status, 0);
});

test('dry run plans site-specific IAM and GitHub settings without mutating the stash', () => {
  const { cliRun } = fixture();
  const result = cliRun([...provisionArgs, '--dry-run'], targets);
  assert.equal(result.status, 0, result.stderr);
  const output = result.stdout.replace(/\\(.)/g, '$1');
  assert.match(output, /users\/example-reviewer/);
  assert.match(output, /repo:example-org\/example-site:environment:production:ref:refs\/heads\/release/);
  assert.match(output, /arn:aws:cloudfront::123456789012:distribution\/EXAMPLE123/);
  assert.match(output, /"include_claim_keys":\["repo","context","ref"\]/);
  assert.match(output, /gh variable set AWS_DEPLOY_ROLE_ARN --repo example-org\/example-site --env production/);
  assert.notEqual(cliRun(['check', '--site', site]).status, 0);
});

const noReviewerArgs = provisionArgs.filter((arg, index) => arg !== '--reviewer' && provisionArgs[index - 1] !== '--reviewer');
const reviewerPlanError = 'gh: Failed to create the environment protection rule. Please ensure the billing plan supports the required reviewers protection rule. (HTTP 422)';

test.each([null, '', '   '])('a blank reviewer prompt (%j) does not look up a GitHub user', answer => {
  const { cwd, cliRun } = fixture();
  const preload = join(cwd, 'prompt.cjs');
  writeFileSync(preload, `
const { createRequire } = require('node:module');
const { Inquirerer } = createRequire(${JSON.stringify(cli)})('inquirerer');
process.stdin.isTTY = process.stdout.isTTY = true;
Inquirerer.prototype.text = async question => {
  if (question.name !== 'SITE_REVIEWER' || question.required) throw new Error('Expected an optional reviewer prompt');
  return ${JSON.stringify(answer)};
};
`);
  const result = cliRun([...noReviewerArgs.filter(arg => arg !== '--yes'), '--dry-run'], {
    ...targets, NODE_OPTIONS: `--require="${preload}"`,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /users\/|reviewers/);
  assert.match(result.stderr, /no required reviewer/);
});

test('plans and checks configuration without a reviewer', () => {
  const { cliRun } = fixture();
  const result = cliRun([...noReviewerArgs, '--dry-run'], targets);
  assert.equal(result.status, 0, result.stderr);
  const output = result.stdout.replace(/\\(.)/g, '$1');
  assert.match(output, /"custom_branch_policies":true/);
  assert.match(output, /"can_admins_bypass":false/);
  assert.match(output, /"name":"release","type":"branch"/);
  assert.doesNotMatch(output, /users\/|reviewers/);
  assert.match(result.stderr, /no required reviewer/);
  assert.equal(cliRun(['check', '--site', site], { ...targets, CI: 'true' }).status, 0);
});

const immutablePrefix = 'repo:example-org@111/example-site@222';
for (const { bypass, firstRun = false, prefix, noReviewer = false, reviewerError } of [
  { bypass: true }, { bypass: false }, { bypass: false, firstRun: true },
  { bypass: false, prefix: immutablePrefix }, { bypass: false, firstRun: true, prefix: 'repo:EXAMPLE-ORG@111/Example-Site@222' },
  { bypass: false, firstRun: true, noReviewer: true },
  { bypass: false, noReviewer: true },
  { bypass: false, firstRun: true, reviewerError: reviewerPlanError },
  { bypass: true, firstRun: true, reviewerError: reviewerPlanError },
  { bypass: false, firstRun: true, reviewerError: 'gh: unrelated validation error (HTTP 422)' },
]) {
  const description = (firstRun ? 'creates missing provisioning resources when the approval gate is in place' :
    `preserves GitHub environment settings on rerun (admin bypass = ${bypass})`) +
    (prefix ? ' with immutable OIDC subjects' : '') +
    (noReviewer ? ' without specifying a reviewer' : '') +
    (reviewerError ? ` with ${reviewerError === reviewerPlanError ? 'unsupported reviewers' : 'an unrelated 422'} (admin bypass = ${bypass})` : '');
  test(description, () => {
    const { cliRun, mock, calls } = fixture();
    const log = "const args = process.argv.slice(2); require('node:fs').appendFileSync(process.env.CALLS, JSON.stringify([";
    mock('aws', log + `'aws', ...args]) + '\\n');
const [service, command] = args;
if (service === '--version') console.log('aws-cli/2.example');
else if (service === 'sts') console.log('arn:aws:iam::123456789012:role/example-admin');
else if (${firstRun} && ['get-open-id-connect-provider', 'get-role'].includes(command)) {
  console.error('An error occurred (NoSuchEntity)');
  process.exit(254);
}
else if (command === 'create-role') console.log('arn:aws:iam::123456789012:role/example-deploy');
else if (command === 'get-open-id-connect-provider') console.log('{"ClientIDList":["sts.amazonaws.com"]}');
else if (command === 'get-role') console.log('{"Role":{"Arn":"arn:aws:iam::123456789012:role/example-deploy"}}');
else if (command === 'list-attached-role-policies') console.log('{"AttachedPolicies":[]}');
else if (command === 'list-role-policies') console.log('{"PolicyNames":["SiteDeploy"]}');
else if (!['create-open-id-connect-provider','update-assume-role-policy','put-role-policy'].includes(command)) process.exit(99);
`);
    mock('gh', log + `'gh', ...args]) + '\\n');
const fs = require('node:fs');
const [command, endpoint, method, target] = args;
if (endpoint === 'repos/example-org/example-site') console.log('example-org/example-site');
else if (endpoint.endsWith('/customization/sub')) console.log(JSON.stringify(${JSON.stringify(prefix ?? null)} ?
  { use_default: true, use_immutable_subject: true, sub_claim_prefix: ${JSON.stringify(prefix ?? null)} } : { use_immutable_subject: false }));
else if (endpoint === 'users/example-reviewer') console.log('123');
else if (endpoint === '--paginate') console.log(${firstRun} ? '[{"branch_policies":[]}]' : '[{"branch_policies":[{"id":1,"name":"release","type":"branch"}]}]');
else if (${firstRun} && endpoint.endsWith('/environments/production') && !fs.existsSync(process.env.CALLS + '.changed')) {
  console.error('gh: Not Found (HTTP 404)');
  process.exit(1);
}
else if (endpoint.endsWith('/environments/production')) console.log(JSON.stringify({
  can_admins_bypass: ${bypass} || (fs.existsSync(process.env.CALLS + '.changed') &&
    JSON.parse(fs.readFileSync(process.env.CALLS + '.changed')).can_admins_bypass !== false),
  deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
  protection_rules: !${firstRun} || (!${noReviewer} && !${!!reviewerError}) ?
    [{ type: 'required_reviewers', prevent_self_review: false, reviewers: [{ type: 'User', reviewer: {id: 123} }] }] : [],
}));
else if (endpoint === '--method' && method === 'PUT') {
  if (target.endsWith('/environments/production')) {
    const body = JSON.parse(fs.readFileSync(0));
    fs.appendFileSync(process.env.CALLS + '.env', JSON.stringify(body) + '\\n');
    if (body.reviewers && ${JSON.stringify(reviewerError ?? null)}) {
      console.error(${JSON.stringify(reviewerError ?? null)});
      process.exit(1);
    }
    fs.writeFileSync(process.env.CALLS + '.changed', JSON.stringify(body));
  }
  if (target.endsWith('/customization/sub')) fs.writeFileSync(process.env.CALLS + '.sub', fs.readFileSync(0));
} else if (command !== 'variable' && !(method === 'POST' && target.endsWith('/deployment-branch-policies'))) process.exit(99);
`);
    const result = cliRun(noReviewer ? noReviewerArgs : provisionArgs, targets);
    const fallback = reviewerError === reviewerPlanError;
    const unexpectedError = reviewerError && !fallback;
    const blocked = bypass || unexpectedError;
    assert.equal(result.status, blocked ? 1 : 0, result.stderr);
    const commands = calls();
    assert.equal(commands.some(args => args.includes('PUT') && args[4].endsWith('/environments/production')), firstRun || bypass);
    assert.equal(commands.some(args => args.includes('users/example-reviewer')), !noReviewer);
    if (firstRun || bypass) {
      const payloads = readFileSync(calls.path + '.env', 'utf8').trim().split('\n').map(JSON.parse);
      const branchOnly = { can_admins_bypass: false, deployment_branch_policy: { protected_branches: false, custom_branch_policies: true } };
      const withReviewer = { ...branchOnly, wait_timer: 0, prevent_self_review: false, reviewers: [{ type: 'User', id: 123 }] };
      assert.deepEqual(payloads, fallback ? [withReviewer, branchOnly] : [noReviewer ? branchOnly : withReviewer]);
    }
    if (unexpectedError) assert.match(result.stderr, /unrelated validation error/);
    if (firstRun && (noReviewer || fallback)) assert.match(result.stderr, /no required reviewer/);
    else assert.doesNotMatch(result.stderr, /no required reviewer/);
    if (blocked) assert.ok(!commands.some(args => args[0] === 'aws' && args[1] === 'iam'));
    assert.equal(commands.some(args => args.includes('update-assume-role-policy')), !blocked && !firstRun);
    assert.equal(commands.some(args => args.includes('PUT') && args[4].endsWith('/customization/sub')), !blocked);
    if (firstRun && !unexpectedError) {
      assert.ok(commands.some(args => args.includes('POST') && args[4].endsWith('/deployment-branch-policies')));
    }
    if (firstRun && !blocked) {
      assert.ok(commands.some(args => args.includes('create-open-id-connect-provider')));
      assert.ok(commands.some(args => args.includes('create-role')));
    }
    if (bypass) assert.match(result.stderr, /did not confirm that administrator bypass is disabled/);
    else if (!blocked) {
      const trustArgs = commands.find(args => args.includes(firstRun ? 'create-role' : 'update-assume-role-policy'));
      const trust = JSON.parse(trustArgs[trustArgs.indexOf(firstRun ? '--assume-role-policy-document' : '--policy-document') + 1]);
      assert.equal(trust.Statement[0].Condition.StringEquals['token.actions.githubusercontent.com:sub'],
        `${prefix ?? 'repo:example-org/example-site'}:environment:production:ref:refs/heads/release`);
      assert.deepEqual(JSON.parse(readFileSync(calls.path + '.sub', 'utf8')), {
        use_default: false, include_claim_keys: ['repo', 'context', 'ref'], ...(prefix && { use_immutable_subject: true }),
      });
    }
  });
}

for (const prefix of [undefined, 'repo:example-org/example-site', 'repo:other-org@111/example-site@222']) {
  test(`fails before changes when the immutable OIDC subject prefix is ${prefix ?? 'missing'}`, () => {
    const { cliRun, mock, calls } = fixture();
    const log = "const args = process.argv.slice(2); require('node:fs').appendFileSync(process.env.CALLS, JSON.stringify([";
    mock('aws', log + `'aws', ...args]) + '\\n');
if (args[0] === '--version') console.log('aws-cli/2.example');
else if (args[0] === 'sts') console.log('arn:aws:iam::123456789012:role/example-admin');
else process.exit(99);
`);
    mock('gh', log + `'gh', ...args]) + '\\n');
if (args[1] === 'repos/example-org/example-site') console.log('example-org/example-site');
else if (args[1].endsWith('/customization/sub')) console.log(JSON.stringify({ use_immutable_subject: true, sub_claim_prefix: ${JSON.stringify(prefix)} }));
else process.exit(99);
`);
    const result = cliRun(provisionArgs, targets);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /did not return an immutable OIDC subject prefix/);
    assert.equal(calls().length, 4);
  });
}
