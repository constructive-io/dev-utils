import { spawnSync } from 'node:child_process';

import { awsEnvironment, ConfigValues, isCI, validValue } from './config';

type Distribution = {
  Id?: string;
  Aliases?: { Items?: string[] };
  Origins?: { Items?: { DomainName: string }[] };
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
      const s3Origin = /^(.+)\.s3(?:\.[a-z]{2}(?:-[a-z0-9]+)+-\d+|-website[.-][a-z]{2}(?:-[a-z0-9]+)+-\d+)?\.amazonaws\.com$/;
      const buckets = new Set(distribution.Origins?.Items?.flatMap(origin => {
        const bucket = origin.DomainName.match(s3Origin)?.[1];
        return bucket && validValue('AWS_S3_BUCKET', bucket) ? [bucket] : [];
      }));
      if (buckets.size === 1) fill('AWS_S3_BUCKET', [...buckets][0]);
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
