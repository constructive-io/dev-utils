import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { awsEnvironment, SiteConfig } from './config';

type Items<T> = { Quantity: number; Items?: T[] };
type Page<T> = Items<T> & { NextMarker?: string };
type Behavior = {
  PathPattern?: string;
  ResponseHeadersPolicyId?: string;
  CachePolicyId?: string;
  ForwardedValues?: unknown;
  MinTTL?: number;
  DefaultTTL?: number;
  MaxTTL?: number;
  FunctionAssociations?: Items<{ EventType: string; FunctionARN: string }>;
  LambdaFunctionAssociations?: Items<{ EventType: string }>;
};
type Distribution = {
  Aliases: Items<string>;
  DefaultCacheBehavior: Behavior;
  CacheBehaviors: Items<Behavior>;
};
type PolicyConfig = Record<string, unknown> & { Name: string };
type Policy = { Id: string };
type FunctionSummary = { Name: string; FunctionMetadata: { FunctionARN: string } };
type Options = { dryRun?: boolean; hstsSeconds?: string; csp?: string; enforceCsp?: boolean; nextStaticCache?: boolean };

const defaultCsp = "default-src 'self'; base-uri 'self'; object-src 'none'; frame-ancestors 'none'";
const year = 31536000;
const staticPath = '/_next/static/*';

function matchesStaticPrefix(pattern: string, allowSuffix: boolean) {
  const prefix = staticPath.slice(1, -1);
  let reachable = new Set([0]);
  for (const token of pattern.replace(/^\//, '')) {
    const next = new Set<number>();
    for (const index of reachable) {
      if (allowSuffix && index === prefix.length) return true;
      if (token === '*') {
        for (let end = index; end <= prefix.length; end++) next.add(end);
      } else if (index < prefix.length && (token === '?' || token === prefix[index])) next.add(index + 1);
    }
    reachable = next;
  }
  return reachable.has(prefix.length);
}

export function redirectCode(apex: string, www: string) {
  return `function handler(event) {
  var request = event.request;
  if (!request.headers.host || request.headers.host.value.toLowerCase() !== ${JSON.stringify(apex)}) return request;
  var params = [];
  var query = request.querystring || {};
  for (var key in query) {
    var values = query[key].multiValue || [query[key]];
    for (var i = 0; i < values.length; i++) params.push(key + '=' + values[i].value);
  }
  return {
    statusCode: 301,
    statusDescription: 'Moved Permanently',
    headers: { location: { value: ${JSON.stringify(`https://${www}`)} + request.uri + (params.length ? '?' + params.join('&') : '') } }
  };
}
`;
}

function headerConfig(Name: string, seconds: number, csp: string, enforce: boolean, immutable = false): PolicyConfig {
  const custom = [{ Header: 'Permissions-Policy', Value: 'camera=(), microphone=(), geolocation=()', Override: true }];
  if (immutable) custom.push({ Header: 'Cache-Control', Value: `public, max-age=${year}, immutable`, Override: true });
  if (!enforce) custom.push({ Header: 'Content-Security-Policy-Report-Only', Value: csp, Override: true });
  custom.sort((a, b) => a.Header.localeCompare(b.Header));
  return {
    Name,
    SecurityHeadersConfig: {
      StrictTransportSecurity: { AccessControlMaxAgeSec: seconds, IncludeSubdomains: false, Preload: false, Override: true },
      ContentTypeOptions: { Override: true },
      FrameOptions: { FrameOption: 'DENY', Override: true },
      ReferrerPolicy: { ReferrerPolicy: 'strict-origin-when-cross-origin', Override: true },
      ...(enforce ? { ContentSecurityPolicy: { ContentSecurityPolicy: csp, Override: true } } : {}),
    },
    CustomHeadersConfig: { Quantity: custom.length, Items: custom },
  };
}

function immutableCache(Name: string): PolicyConfig {
  return {
    Name, MinTTL: year, DefaultTTL: year, MaxTTL: year,
    ParametersInCacheKeyAndForwardedToOrigin: {
      EnableAcceptEncodingGzip: true, EnableAcceptEncodingBrotli: true,
      HeadersConfig: { HeaderBehavior: 'none' },
      CookiesConfig: { CookieBehavior: 'none' },
      QueryStringsConfig: { QueryStringBehavior: 'none' },
    },
  };
}

function comparablePolicy(config: PolicyConfig) {
  const normalized = { ...config };
  for (const [key, value] of Object.entries(normalized)) {
    if (key === 'Comment' && !value) delete normalized[key];
    if (value && typeof value === 'object' && 'Quantity' in value && value.Quantity === 0) delete normalized[key];
  }
  const custom = normalized.CustomHeadersConfig as Items<{ Header: string }> | undefined;
  if (custom?.Items) normalized.CustomHeadersConfig = {
    ...custom, Items: [...custom.Items].sort((a, b) => a.Header.localeCompare(b.Header)),
  };
  return normalized;
}

export function baseline(config: SiteConfig, {
  dryRun = false, hstsSeconds = '86400', csp = defaultCsp, enforceCsp = false, nextStaticCache = false,
}: Options = {}) {
  const url = new URL(config.SITE_URL);
  const www = url.hostname;
  if (url.protocol !== 'https:' || url.port || !/^www\.[a-z0-9.-]+\.[a-z]{2,}$/i.test(www)) {
    throw new Error('Set SITE_URL to the HTTPS www homepage before enabling the apex redirect.');
  }
  if (!/^\d+$/.test(hstsSeconds) || Number(hstsSeconds) > 2147483647) throw new Error('Invalid --hsts-seconds.');
  if (!csp.trim() || /[\r\n]/.test(csp)) throw new Error('Invalid --csp: expected a nonempty, single-line policy.');
  const apex = www.slice(4);
  const id = config.AWS_CLOUDFRONT_DISTRIBUTION_ID;
  const name = `static-site-${id}`;
  const aws = <T>(...args: string[]): T => JSON.parse(execFileSync(
    'aws', ['cloudfront', ...args, '--output', 'json'],
    { env: { ...awsEnvironment(config), AWS_PAGER: '' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 8 * 1024 * 1024 },
  ) || '{}');
  const plan = (action: string) => console.log(`${dryRun ? 'Would ' : ''}${action}`);
  const list = <T>(command: string, key: string, ...args: string[]): T[] => {
    const items: T[] = [];
    let marker: string | undefined;
    do {
      const page: Page<T> = aws<Record<string, Page<T>>>(command, ...args,
        '--no-paginate', ...(marker ? ['--marker', marker] : []))[key];
      items.push(...page.Items ?? []);
      marker = page.NextMarker;
    } while (marker);
    return items;
  };
  const { DistributionConfig: current, ETag: distributionTag } = aws<{ DistributionConfig: Distribution; ETag: string }>(
    'get-distribution-config', '--id', id,
  );
  if (![www, apex].every(host => current.Aliases.Items?.some(alias => alias.toLowerCase() === host))) {
    throw new Error('The distribution must already have both the apex and www aliases.');
  }
  const existingBehaviors = current.CacheBehaviors.Items ?? [];
  const existingStaticIndex = existingBehaviors.findIndex(behavior => behavior.PathPattern?.replace(/^\//, '') === staticPath.slice(1));
  if (nextStaticCache && existingStaticIndex === -1) {
    const overlap = existingBehaviors.find(behavior => behavior.PathPattern && matchesStaticPrefix(behavior.PathPattern, true));
    if (overlap) throw new Error(`Cannot add ${staticPath}: it would shadow existing cache behavior ${overlap.PathPattern}.`);
  }
  if (nextStaticCache && existingStaticIndex !== -1) {
    const covering = existingBehaviors.slice(0, existingStaticIndex).find(({ PathPattern }) =>
      PathPattern?.endsWith('*') && matchesStaticPrefix(PathPattern, false),
    );
    if (covering) throw new Error(`Existing ${staticPath} cache behavior is fully shadowed by earlier cache behavior ${covering.PathPattern}.`);
  }
  const behaviorList = [current.DefaultCacheBehavior, ...existingBehaviors];
  for (const behavior of behaviorList) {
    const edge = behavior.LambdaFunctionAssociations?.Items?.find(
      association => ['viewer-request', 'viewer-response'].includes(association.EventType),
    );
    if (edge) {
      throw new Error(`Existing Lambda@Edge ${edge.EventType} association on ${behavior.PathPattern ?? 'the default behavior'}; cannot install the CloudFront Function redirect.`);
    }
  }
  const getFunction = (stage: string) => list<FunctionSummary>(
    'list-functions', 'FunctionList', '--stage', stage,
  ).find(fn => fn.Name === name);
  const development = getFunction('DEVELOPMENT');
  const live = getFunction('LIVE');
  const functionArn = development?.FunctionMetadata.FunctionARN ?? live?.FunctionMetadata.FunctionARN;
  for (const behavior of behaviorList) {
    const otherFunction = behavior.FunctionAssociations?.Items?.find(
      association => association.EventType === 'viewer-request' && association.FunctionARN !== functionArn,
    );
    if (otherFunction) {
      throw new Error(`Existing viewer-request association on ${behavior.PathPattern ?? 'the default behavior'}; cannot install the redirect without replacing it.`);
    }
  }

  const temp = mkdtempSync(join(tmpdir(), 'static-site-baseline-'));
  try {
    const desiredCode = redirectCode(apex, www);
    const functionFile = join(temp, 'redirect.js');
    const functionState = (stage: string, fn?: FunctionSummary) => {
      if (!fn) return undefined;
      const { ETag } = aws<{ ETag: string }>('get-function', '--name', name, '--stage', stage, functionFile);
      return { ETag, matches: readFileSync(functionFile, 'utf8') === desiredCode };
    };
    const devState = functionState('DEVELOPMENT', development);
    const liveState = functionState('LIVE', live);
    let arn = functionArn ?? 'planned-function-arn';
    let tag = devState?.ETag;
    if (!devState?.matches) {
      plan(`${devState ? 'update' : 'create'} redirect function ${name}: ${apex} → ${www}`);
      if (!dryRun) {
        writeFileSync(functionFile, desiredCode);
        const payload = ['--name', name, '--function-config', JSON.stringify({ Comment: 'Apex to www redirect', Runtime: 'cloudfront-js-2.0' }),
          '--function-code', `fileb://${functionFile}`];
        const result = aws<{ ETag: string; FunctionSummary: FunctionSummary }>(
          devState ? 'update-function' : 'create-function', ...payload, ...(tag ? ['--if-match', tag] : []),
        );
        tag = result.ETag;
        arn = result.FunctionSummary.FunctionMetadata.FunctionARN;
      }
    }
    if (!liveState?.matches) {
      plan(`publish redirect function ${name}`);
      if (!dryRun) aws('publish-function', '--name', name, '--if-match', tag!);
    }

    type ListedPolicy = Policy & Record<string, PolicyConfig>;
    const listPolicies = (kind: 'response-headers' | 'cache', type: string) =>
      list<Record<string, ListedPolicy>>(`list-${kind}-policies`, `${type}List`, '--type', 'custom').map(item => item[type]);
    const headerPolicies = listPolicies('response-headers', 'ResponseHeadersPolicy');
    const ensurePolicy = (kind: 'response-headers' | 'cache', desired: PolicyConfig) => {
      const type = kind === 'cache' ? 'CachePolicy' : 'ResponseHeadersPolicy';
      const flag = `--${kind}-policy-config`;
      const policies = kind === 'cache' ? listPolicies(kind, type) : headerPolicies;
      const existing = policies.find(policy => policy[`${type}Config`].Name === desired.Name);
      if (existing) {
        const result = aws<{ ETag: string } & Record<string, Record<string, PolicyConfig>>>(`get-${kind}-policy`, '--id', existing.Id);
        if (isDeepStrictEqual(comparablePolicy(result[type][`${type}Config`]), comparablePolicy(desired))) return existing.Id;
        plan(`update ${kind} policy ${desired.Name}`);
        if (!dryRun) aws(`update-${kind}-policy`, '--id', existing.Id, '--if-match', result.ETag, flag, JSON.stringify(desired));
        return existing.Id;
      }
      plan(`create ${kind} policy ${desired.Name}`);
      return dryRun ? `planned-${desired.Name}` :
        aws<Record<string, Policy>>(`create-${kind}-policy`, flag, JSON.stringify(desired))[type].Id;
    };

    const headers = ensurePolicy('response-headers', headerConfig(name, Number(hstsSeconds), csp, enforceCsp));
    const associate = (behavior: Behavior, ResponseHeadersPolicyId: string): Behavior => {
      const items = behavior.FunctionAssociations?.Items ?? [];
      const associations = items.some(item => item.EventType === 'viewer-request') ? items :
        [...items, { EventType: 'viewer-request', FunctionARN: arn }];
      return { ...behavior, ResponseHeadersPolicyId, FunctionAssociations: { Quantity: associations.length, Items: associations } };
    };
    let updatedBehaviors = existingBehaviors.map(behavior => associate(behavior, headers));
    const staticName = `${name}-next-static`;
    const existing = existingBehaviors[existingStaticIndex];
    const previousStaticPolicy = headerPolicies.find(policy => policy.ResponseHeadersPolicyConfig.Name === staticName);
    if (nextStaticCache || (existing && previousStaticPolicy?.Id === existing.ResponseHeadersPolicyId && previousStaticPolicy)) {
      const staticHeaders = ensurePolicy('response-headers', headerConfig(staticName, Number(hstsSeconds), csp, enforceCsp, true));
      const CachePolicyId = ensurePolicy('cache', immutableCache(staticName));
      const immutable = associate({ ...(existing ?? current.DefaultCacheBehavior), PathPattern: existing?.PathPattern ?? staticPath, CachePolicyId }, staticHeaders);
      delete immutable.ForwardedValues;
      delete immutable.MinTTL;
      delete immutable.DefaultTTL;
      delete immutable.MaxTTL;
      if (existing) updatedBehaviors[existingStaticIndex] = immutable;
      else updatedBehaviors = [immutable, ...updatedBehaviors];
    }
    const updated = {
      ...current,
      DefaultCacheBehavior: associate(current.DefaultCacheBehavior, headers),
      CacheBehaviors: updatedBehaviors.length ? { Quantity: updatedBehaviors.length, Items: updatedBehaviors } : current.CacheBehaviors,
    };
    if (!isDeepStrictEqual(current, updated)) {
      plan(`update distribution ${id} associations`);
      if (!dryRun) aws('update-distribution', '--id', id, '--if-match', distributionTag, '--distribution-config', JSON.stringify(updated));
    } else {
      console.log(`Distribution ${id} already has the baseline associations.`);
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
