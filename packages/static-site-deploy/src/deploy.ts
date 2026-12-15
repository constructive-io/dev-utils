import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';

import { awsEnvironment, SiteConfig } from './config';
import { exportAliases, exportKeys } from './export';

const markdown = ['*.md', 'llms.txt'];
const concurrency = 16;
const globRegex = (pattern: string) => new RegExp(`^${pattern.split('*').map(
  part => part.replace(/[|\\{}()[\]^$+?.]/g, '\\$&'),
).join('.*')}$`);

type Options = {
  directory: string;
  preserve?: string[];
  dryRun?: boolean;
  trailingSlashAliases?: boolean;
  verifyHomepage?: boolean;
  cacheControl?: string[];
  refreshCacheControl?: boolean;
};
type ObjectKey = { Key: string };
type ListedObject = ObjectKey & { Size?: number; ETag?: string };
type ObjectPage = { Contents?: ListedObject[]; IsTruncated?: boolean; NextContinuationToken?: string };

function cacheRules(overrides: string[]) {
  const rules = overrides.map(rule => {
    const separator = rule.indexOf('=');
    const value = rule.slice(separator + 1).trim();
    if (separator <= 0 || !value || /[\r\n]/.test(value)) {
      throw new Error('Specify cache rules as --cache-control "GLOB=VALUE".');
    }
    return { pattern: globRegex(rule.slice(0, separator).replace(/^\//, '')), value };
  });
  return (key: string) => rules.find(({ pattern }) => pattern.test(key))?.value ??
    (key.startsWith('_next/static/') ? 'public, max-age=31536000, immutable' :
      /\.html$/i.test(key) ? 'public, max-age=0, must-revalidate' :
      /\.(?:avif|bmp|gif|ico|jpe?g|png|svg|tiff?|webp)$/i.test(key) ? 'public, max-age=86400' :
      'public, max-age=300');
}

async function parallel<T>(items: T[], work: (item: T) => Promise<void>) {
  const queue = items.values();
  let failure: { error: unknown } | undefined;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (!failure) {
      const next = queue.next();
      if (next.done) return;
      try {
        await work(next.value);
      } catch (error) {
        failure ??= { error };
      }
    }
  }));
  if (failure) throw failure.error;
}

export async function deploy(config: SiteConfig, {
  directory, preserve = markdown, dryRun, trailingSlashAliases, verifyHomepage, cacheControl = [], refreshCacheControl,
}: Options) {
  const root = resolve(directory);
  const cacheFor = cacheRules(cacheControl);
  const files = new Set(exportKeys(root));
  if (!files.has('index.html')) throw new Error(`Site export is missing ${directory}/index.html`);
  const aliases = exportAliases(files, trailingSlashAliases);

  const keep = preserve.map(globRegex);
  const { AWS_S3_BUCKET: bucket, AWS_CLOUDFRONT_DISTRIBUTION_ID: distribution, SITE_URL: url } = config;
  const s3 = `s3://${bucket}`;
  const environment = awsEnvironment(config);
  const exec = (command: string, args: string[], env?: NodeJS.ProcessEnv) => execFileSync(command, args, {
    env, stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 4 * 1024 * 1024,
  });
  const aws = (...args: string[]) => {
    const result = spawnSync('aws', args, { env: environment, stdio: 'inherit' });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`AWS ${args.slice(0, 2).join(' ')} failed (${result.status ?? result.signal})`);
  };
  const awsJson = <T>(...args: string[]): T => JSON.parse(exec('aws', [...args, '--output', 'json'], environment).toString());
  const invalidate = (wait: boolean) => {
    const { Invalidation: { Id } } = awsJson<{ Invalidation: { Id: string } }>(
      'cloudfront', 'create-invalidation', '--distribution-id', distribution, '--paths', '/*',
    );
    if (wait) aws('cloudfront', 'wait', 'invalidation-completed', '--distribution-id', distribution, '--id', Id);
  };
  const listObjects = () => {
    const objects = new Map<string, ListedObject>();
    const seen = new Set<string>();
    let token: string | undefined;
    do {
      const page: ObjectPage = awsJson('s3api', 'list-objects-v2', '--bucket', bucket, '--no-paginate',
        ...(token ? ['--continuation-token', token] : []));
      for (const object of page.Contents ?? []) objects.set(object.Key, object);
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
      if (page.IsTruncated && (!token || seen.has(token))) throw new Error('S3 object listing is incomplete');
      if (token) seen.add(token);
    } while (token);
    return objects;
  };

  const objects = listObjects();
  const stale = Array.from(objects.keys()).filter(Key =>
    !files.has(Key) && !aliases.has(Key) && !keep.some(pattern => pattern.test(Key)),
  ).map(Key => ({ Key }));
  const matches = (object: ListedObject | undefined, size: number, etag: string | undefined) =>
    etag !== undefined && object?.Size === size && object.ETag === etag;
  const aliasTargets = new Map<string, string[]>();
  for (const [alias, key] of aliases) {
    const targets = aliasTargets.get(key) ?? [];
    targets.push(alias);
    aliasTargets.set(key, targets);
  }
  const uploads = new Set<string>();
  const copies = new Map<string, string>();
  await parallel([...files], async key => {
    const path = resolve(root, key);
    const size = statSync(path).size;
    const destinations = aliasTargets.get(key) ?? [];
    let etag: string | undefined;
    if (!refreshCacheControl && [key, ...destinations].some(target => objects.get(target)?.Size === size)) {
      const hash = createHash('md5');
      for await (const chunk of createReadStream(path)) hash.update(chunk);
      etag = `"${hash.digest('hex')}"`;
    }
    const upload = !matches(objects.get(key), size, etag);
    if (upload) uploads.add(key);
    for (const alias of destinations) {
      if (refreshCacheControl || !matches(objects.get(alias), size, etag)) copies.set(alias, key);
    }
  });

  if (dryRun) {
    console.log(`Dry run: ${s3} (no changes)`);
    for (const key of files) {
      if (uploads.has(key)) console.log(`Would upload ${JSON.stringify(key)}`);
    }
    for (const [alias, key] of aliases) {
      if (copies.has(alias)) console.log(`Would copy ${JSON.stringify(key)} to ${JSON.stringify(alias)}`);
    }
    for (const { Key } of stale) console.log(`Would delete ${JSON.stringify(Key)}`);
    return;
  }

  const expectedHomepage = verifyHomepage ? readFileSync(resolve(root, 'index.html')) : undefined;
  const write = (args: string[], description: string) => new Promise<void>((resolveWrite, reject) => {
    const child = spawn('aws', args, { env: environment, stdio: 'inherit' });
    child.once('error', reject);
    child.once('close', (status, signal) => {
      if (status === 0) resolveWrite();
      else reject(new Error(`AWS ${args.slice(0, 2).join(' ')} failed for ${description} (${status ?? signal})`));
    });
  });
  await parallel([...uploads], key => write([
    's3', 'cp', resolve(root, key), `${s3}/${key}`, '--cache-control', cacheFor(key),
    ...(key.endsWith('.md') || key === 'llms.txt' ? ['--content-type', 'text/plain; charset=utf-8'] : []),
  ], `file ${JSON.stringify(key)}`));
  await parallel([...copies], ([alias, key]) => write([
    's3api', 'copy-object', '--bucket', bucket,
    `--copy-source=${bucket}/${key}`, `--key=${alias}`,
    '--metadata-directive', 'REPLACE', '--content-type', 'text/html', '--cache-control', cacheFor(key),
  ], `alias ${JSON.stringify(alias)}`));
  invalidate(true);

  const response = exec('curl', ['--silent', '--show-error', '--max-time', '30', '--write-out', '\n%{http_code} %{content_type}', '--', url]);
  const separator = response.lastIndexOf('\n');
  const status = response.subarray(separator + 1).toString();
  const body = response.subarray(0, separator);
  if (!/^200 text\/html(?:;.*)?$/i.test(status) || !/<!doctype\s+html\b|<html\b/i.test(body.toString())) {
    throw new Error(`Homepage health check did not return HTTP 200 with HTML (got ${status})`);
  }
  if (expectedHomepage && !body.equals(expectedHomepage)) {
    throw new Error('Homepage content does not match the exported index.html');
  }

  for (let offset = 0; offset < stale.length; offset += 20) {
    const { Errors } = awsJson<{ Errors?: unknown[] }>('s3api', 'delete-objects', '--bucket', bucket, '--delete',
      JSON.stringify({ Objects: stale.slice(offset, offset + 20) }));
    if (Errors?.length) throw new Error(`S3 object deletion failed: ${JSON.stringify(Errors)}`);
  }
  console.log(`Pruned ${stale.length} stale S3 objects`);
  if (stale.length) invalidate(false);
}
