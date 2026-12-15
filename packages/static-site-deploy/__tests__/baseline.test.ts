import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

import { baseline, redirectCode } from '../src/baseline';

jest.mock('node:child_process');

const config = {
  AWS_REGION: 'us-east-1', AWS_S3_BUCKET: 'example-bucket',
  AWS_CLOUDFRONT_DISTRIBUTION_ID: 'EXAMPLE', SITE_URL: 'https://www.example.com/',
};
const fn = { Name: 'static-site-EXAMPLE', FunctionMetadata: { FunctionARN: 'example-function-arn' } };
const mockExec = jest.mocked(execFileSync);

function fakeCloudFront(conflict = false, behaviors: { PathPattern: string }[] = []) {
  let dev = '';
  let live = '';
  const policies = new Map();
  let distribution = {
    Aliases: { Quantity: 2, Items: ['example.com', 'www.example.com'] },
    DefaultCacheBehavior: {
      TargetOriginId: 'example-origin', ForwardedValues: {}, MinTTL: 0,
      ...(conflict ? { FunctionAssociations: { Quantity: 1, Items: [{ EventType: 'viewer-request', FunctionARN: 'other-function' }] } } : {}),
    },
    CacheBehaviors: { Quantity: behaviors.length, Items: behaviors },
    CustomErrorResponses: { Quantity: 1, Items: [{ ErrorCode: 404, ResponsePagePath: '/404.html' }] },
  };
  const writes: string[] = [];
  mockExec.mockImplementation((_, args) => {
    const command = args[1];
    const arg = (flag: string) => args[args.indexOf(flag) + 1];
    const json = (value: unknown) => JSON.stringify(value);
    if (/^(create|update|publish)-/.test(command)) writes.push(command);
    if (command === 'get-distribution-config') return json({ ETag: 'distribution-tag', DistributionConfig: distribution });
    if (command === 'update-distribution') {
      expect(arg('--if-match')).toBe('distribution-tag');
      distribution = JSON.parse(arg('--distribution-config'));
      return '{}';
    }
    if (command === 'list-functions') {
      const code = arg('--stage') === 'LIVE' ? live : dev;
      return json({ FunctionList: { Items: code ? [fn] : [] } });
    }
    if (command === 'get-function') {
      writeFileSync(args.at(-3), arg('--stage') === 'LIVE' ? live : dev);
      return json({ ETag: 'function-tag' });
    }
    if (command === 'create-function' || command === 'update-function') {
      dev = readFileSync(arg('--function-code').slice('fileb://'.length), 'utf8');
      return json({ ETag: 'function-tag', FunctionSummary: fn });
    }
    if (command === 'publish-function') {
      live = dev;
      return '{}';
    }
    const kind = command.includes('response-headers') ? 'ResponseHeadersPolicy' : 'CachePolicy';
    const key = kind + 'Config';
    if (command.startsWith('list-')) {
      const marker = args.includes('--marker') ? arg('--marker') : undefined;
      const items = [...policies.values()].filter(policy => policy[key]).map(policy => ({ [kind]: policy }));
      return json({ [kind + 'List']: marker ? { Items: items } : { NextMarker: 'page-2' } });
    }
    if (command.startsWith('get-')) return json({ ETag: 'policy-tag', [kind]: policies.get(arg('--id')) });
    const desired = JSON.parse(arg('--' + command.replace(/^(create|update)-/, '') + '-config'));
    const Id = desired.Name;
    const policy = { ...policies.get(Id), Id, [key]: desired };
    policies.set(Id, policy);
    return json({ [kind]: policy });
  });
  return { writes, policies, distribution: () => distribution };
}

beforeEach(() => jest.spyOn(console, 'log').mockImplementation(() => {}));
afterEach(() => {
  jest.restoreAllMocks();
  mockExec.mockReset();
});

test('redirects only apex and preserves the path and encoded, repeated query values', () => {
  const handler = runInNewContext(redirectCode('example.com', 'www.example.com') + '\nhandler');
  const request = {
    headers: { host: { value: 'EXAMPLE.com' } }, uri: '/a%20b/',
    querystring: { tag: { value: 'a%26b', multiValue: [{ value: 'a%26b' }, { value: '+' }] }, empty: { value: '' } },
  };
  expect(handler({ request })).toMatchObject({
    statusCode: 301,
    headers: { location: { value: 'https://www.example.com/a%20b/?tag=a%26b&tag=+&empty=' } },
  });
  request.headers.host.value = 'www.example.com';
  expect(handler({ request })).toBe(request);
});

test('requires a www SITE_URL before using AWS and refuses to replace existing viewer code', () => {
  expect(() => baseline({ ...config, SITE_URL: 'https://example.com/' })).toThrow('Set SITE_URL');
  expect(mockExec).not.toHaveBeenCalled();
  const state = fakeCloudFront(true);
  expect(() => baseline(config)).toThrow('Existing viewer-request association');
  expect(state.writes).toEqual([]);
});

test.each(['viewer-request', 'viewer-response'])('rejects a Lambda@Edge %s association before writing', EventType => {
  const behavior = { PathPattern: '/private/*', LambdaFunctionAssociations: { Quantity: 1, Items: [{ EventType }] } };
  const state = fakeCloudFront(false, [behavior]);
  expect(() => baseline(config)).toThrow(`Existing Lambda@Edge ${EventType} association on /private/*`);
  expect(mockExec.mock.calls.map(([, args]) => args[1])).toEqual(['get-distribution-config']);
  expect(state.writes).toEqual([]);
});

test('plans without writes, then applies once and preserves custom errors on subsequent runs', () => {
  const state = fakeCloudFront();
  baseline(config, { dryRun: true, nextStaticCache: true });
  expect(state.writes).toEqual([]);
  expect(console.log).toHaveBeenCalledWith(expect.stringContaining('Would update distribution'));

  baseline(config, { nextStaticCache: true });
  expect(state.writes).toEqual([
    'create-function', 'publish-function', 'create-response-headers-policy', 'create-response-headers-policy',
    'create-cache-policy', 'update-distribution',
  ]);
  expect(state.distribution()).toMatchObject({
    DefaultCacheBehavior: { FunctionAssociations: { Items: [{ FunctionARN: fn.FunctionMetadata.FunctionARN }] } },
    CustomErrorResponses: { Items: [{ ErrorCode: 404, ResponsePagePath: '/404.html' }] },
    CacheBehaviors: { Items: [{ PathPattern: '/_next/static/*', CachePolicyId: 'static-site-EXAMPLE-next-static' }] },
  });
  const headers = () => state.policies.get('static-site-EXAMPLE').ResponseHeadersPolicyConfig;
  expect(headers()).toMatchObject({
    SecurityHeadersConfig: {
      StrictTransportSecurity: { AccessControlMaxAgeSec: 86400, Preload: false },
      ContentTypeOptions: { Override: true },
      FrameOptions: { FrameOption: 'DENY' },
      ReferrerPolicy: { ReferrerPolicy: 'strict-origin-when-cross-origin' },
    },
    CustomHeadersConfig: { Items: expect.arrayContaining([
      { Header: 'Content-Security-Policy-Report-Only', Value: expect.any(String), Override: true },
      { Header: 'Permissions-Policy', Value: 'camera=(), microphone=(), geolocation=()', Override: true },
    ]) },
  });
  const staticPolicies = state.policies.get('static-site-EXAMPLE-next-static');
  expect(staticPolicies.CachePolicyConfig.DefaultTTL).toBe(31536000);
  state.writes.length = 0;
  baseline(config);
  expect(state.writes).toEqual([]);
  baseline(config, { enforceCsp: true, csp: "default-src 'self'", hstsSeconds: '31536000' });
  expect(state.writes).toEqual(['update-response-headers-policy', 'update-response-headers-policy']);
  expect(headers().SecurityHeadersConfig.ContentSecurityPolicy.ContentSecurityPolicy).toBe("default-src 'self'");
  expect(headers().SecurityHeadersConfig.StrictTransportSecurity.AccessControlMaxAgeSec).toBe(31536000);
});

test.each(['/_next/static/private/*', '_next/*/chunk.js', '/_next/stati?/file.js'])(
  'refuses to shadow overlapping behavior %s before writing to CloudFront', PathPattern => {
    const behavior = { PathPattern, TrustedKeyGroups: { Enabled: true, Quantity: 1, Items: ['example-key-group'] } };
    const state = fakeCloudFront(false, [behavior]);
    expect(() => baseline(config, { nextStaticCache: true })).toThrow(`it would shadow existing cache behavior ${PathPattern}`);
    expect(state.writes).toEqual([]);
  },
);

test('preserves existing behavior priority when updating an exact static cache rule', () => {
  const paths = ['/_next/static/private/*', '/_next/static/*', '/images/*'];
  const state = fakeCloudFront(false, paths.map(PathPattern => ({ PathPattern })));
  baseline(config, { nextStaticCache: true });
  expect(state.distribution().CacheBehaviors.Items.map(behavior => behavior.PathPattern)).toEqual(paths);
});

test.each(['*', '/_next/*', '/_next/stati?/*', '/*/static/*'])(
  'rejects an existing static behavior fully shadowed by %s before any writes', covering => {
    const state = fakeCloudFront(false, [covering, '/_next/static/*'].map(PathPattern => ({ PathPattern })));
    expect(() => baseline(config, { nextStaticCache: true })).toThrow(`fully shadowed by earlier cache behavior ${covering}`);
    expect(mockExec.mock.calls.map(([, args]) => args[1])).toEqual(['get-distribution-config']);
    expect(state.writes).toEqual([]);
  },
);

test('applies headers and redirect without a static cache opt-in even if an existing rule is shadowed', () => {
  const state = fakeCloudFront(false, ['/_next/*', '/_next/static/*'].map(PathPattern => ({ PathPattern })));
  baseline(config);
  expect(state.writes).toEqual(['create-function', 'publish-function', 'create-response-headers-policy', 'update-distribution']);
  expect(state.distribution().CacheBehaviors.Items).toMatchObject([
    { PathPattern: '/_next/*', ResponseHeadersPolicyId: 'static-site-EXAMPLE' },
    { PathPattern: '/_next/static/*', ResponseHeadersPolicyId: 'static-site-EXAMPLE' },
  ]);
});
