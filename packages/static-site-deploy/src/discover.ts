import { spawnSync } from 'node:child_process';

import { awsEnvironment, ConfigValues, isCI, validValue } from './config';

type Distribution = {
  Id?: string;
  Aliases?: { Items?: string[] };
  DefaultCacheBehavior?: { TargetOriginId?: string };
  CacheBehaviors?: { Items?: { TargetOriginId?: string }[] };
  Origins?: { Items?: { Id: string; DomainName: string; OriginPath?: string }[] };
};

function awsJson<T>(config: ConfigValues, ...args: string[]): T | undefined {
  const result = spawnSync('aws', [...args, '--output', 'json'], {
    encoding: 'utf8',
    env: { ...awsEnvironment(config), AWS_PAGER: '', AWS_CLI_AUTO_PROMPT: 'off' },
    timeout: 15_000,
  });
  if (result.status !== 0) return;
  try {
    return JSON.parse(result.stdout);
  } catch {
    return;
  }
}

function discoverBucket(distribution: Distribution): string | undefined {
  const targetId = distribution.DefaultCacheBehavior?.TargetOriginId;
  const origin = targetId && distribution.Origins?.Items?.find(item => item.Id === targetId);
  const s3Origin = /^(.+)\.s3(?:\.[a-z]{2}(?:-[a-z0-9]+)+-\d+|-website[.-][a-z]{2}(?:-[a-z0-9]+)+-\d+)?\.amazonaws\.com$/;
  if (!origin) {
    console.warn('Could not discover AWS_S3_BUCKET: CloudFront default cache behavior does not target a single origin.');
  } else if (distribution.CacheBehaviors?.Items?.some(behavior => behavior.TargetOriginId !== targetId)) {
    console.warn('Could not discover AWS_S3_BUCKET: a CloudFront ordered cache behavior targets a different origin.');
  } else if (origin.OriginPath) {
    console.warn('Could not discover AWS_S3_BUCKET: CloudFront default origin serves an OriginPath prefix.');
  } else {
    const bucket = origin.DomainName.match(s3Origin)?.[1];
    if (validValue('AWS_S3_BUCKET', bucket)) return bucket;
    console.warn('Could not discover AWS_S3_BUCKET: CloudFront default origin is not an S3 bucket endpoint.');
  }
}

export function discoverTargets(site: string, values: ConfigValues): ConfigValues {
  if (isCI(process.env)) return values;
  const config = { ...values };
  const fill = (key: keyof ConfigValues, value?: string) => {
    if (config[key]?.trim() || !validValue(key, value)) return;
    config[key] = value;
    console.log(`Discovered ${key}: ${value}`);
  };

  const repo = site.split('/')[1].toLowerCase();
  if (/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])$/.test(repo)) {
    fill('SITE_URL', `https://${repo}`);
  }

  const distributionId = config.AWS_CLOUDFRONT_DISTRIBUTION_ID?.trim();
  const host = validValue('SITE_URL', config.SITE_URL) ? new URL(config.SITE_URL!.trim()).hostname : undefined;
  if ((!distributionId && host) || (!config.AWS_S3_BUCKET?.trim() && distributionId)) {
    const list = awsJson<{ DistributionList?: { Items?: Distribution[] } }>(config, 'cloudfront', 'list-distributions');
    const matches = list?.DistributionList?.Items?.filter(distribution => distributionId
      ? distribution.Id === distributionId
      : distribution.Aliases?.Items?.some(alias => alias.toLowerCase() === host));
    if (matches?.length === 1) {
      const [distribution] = matches;
      fill('AWS_CLOUDFRONT_DISTRIBUTION_ID', distribution.Id);
      if (!config.AWS_S3_BUCKET?.trim()) fill('AWS_S3_BUCKET', discoverBucket(distribution));
    }
  }

  const bucket = config.AWS_S3_BUCKET?.trim();
  if (!config.AWS_REGION?.trim() && bucket && validValue('AWS_S3_BUCKET', bucket)) {
    const location = awsJson<{ LocationConstraint?: string | null }>(config, 's3api', 'get-bucket-location', '--bucket', bucket)
      ?.LocationConstraint;
    fill('AWS_REGION', location === null || location === '' ? 'us-east-1' : location === 'EU' ? 'eu-west-1' : location);
  }
  return config;
}

export function discoverAccountId(config: ConfigValues): string | undefined {
  if (isCI(process.env)) return;
  const account = awsJson<{ Account?: string }>(config, 'sts', 'get-caller-identity')?.Account;
  if (typeof account !== 'string' || !/^\d{12}$/.test(account)) return;
  console.log(`Discovered AWS_ACCOUNT_ID: ${account}`);
  return account;
}
