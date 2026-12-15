#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

import { Inquirerer } from 'inquirerer';

import { baseline } from './baseline';
import {
  awsEnvironment, fields, isCI, readSiteConfig, requiredFields, saveSiteConfig, SiteConfig, validValue, validateConfig,
} from './config';
import { deploy } from './deploy';
import { discoverAccountId, discoverTargets } from './discover';
import { checkExport } from './export-check';

const usage = `Usage:
  static-site-deploy deploy --site OWNER/REPO [--dir out] [--preserve PATTERN ...]
    [--dry-run] [--trailing-slash-aliases] [--verify-homepage]
    [--cache-control GLOB=VALUE ...] [--refresh-cache-control]
  static-site-deploy check --site OWNER/REPO
  static-site-deploy check OUT_DIR [--site-url URL] [--sitemap PATH] [--trailing-slash-aliases]
  static-site-deploy baseline --site OWNER/REPO [--dry-run] [--hsts-seconds SECONDS]
    [--csp POLICY] [--enforce-csp] [--next-static-cache]
  static-site-deploy setup --site OWNER/REPO [--provision] [--dry-run] [--yes]
    [--reviewer LOGIN] [--account-id ID] [--role-name NAME] [--branch main]`;

const interactive = !isCI(process.env) && process.stdin.isTTY && process.stdout.isTTY;

async function promptForConfig(site: string, allowPrompt: boolean, setup: boolean) {
  const local = readSiteConfig(site);
  const values = setup ? discoverTargets(site, local) : local;
  const missing = requiredFields(process.env).filter(key => !values[key]?.trim());
  if (!allowPrompt || !missing.length) return { config: validateConfig(values, process.env), prompted: false };

  const detectedRegion = missing.includes('AWS_REGION') ? spawnSync('aws', ['configure', 'get', 'region'], {
    encoding: 'utf8',
    env: { ...process.env, AWS_PROFILE: values.AWS_PROFILE ?? 'default' },
  }).stdout?.trim() : undefined;
  const prompter = new Inquirerer();
  try {
    const answers = await prompter.prompt({}, missing.map(key => ({
      type: 'text',
      name: key,
      message: fields[key].label,
      required: true,
      ...(key === 'AWS_PROFILE' ? { default: 'default' } : {}),
      ...(key === 'AWS_REGION' && detectedRegion ? { default: detectedRegion } : {}),
      validate: (input: string) => validValue(key, input) ? { success: true } : {
        success: false, reason: `Enter a valid ${fields[key].label}.`,
      },
    })));
    return { config: validateConfig({ ...values, ...answers }, process.env), prompted: true };
  } finally {
    prompter.close();
  }
}

type ProvisionSettings = {
  SITE_REVIEWER?: string | null;
  AWS_ACCOUNT_ID?: string;
  AWS_DEPLOY_ROLE_NAME?: string;
  SITE_BRANCH: string;
};

function runProvisioner(site: string, config: SiteConfig, provision: ProvisionSettings, dryRun: boolean) {
  const { AWS_PROFILE: _profile, ...targets } = config;
  const result = spawnSync('bash', [join(__dirname, 'provision.sh'), ...(dryRun ? ['--dry-run'] : [])], {
    env: { ...awsEnvironment(config), ...targets, ...provision, SITE_REVIEWER: provision.SITE_REVIEWER?.trim() || undefined, SITE_REPO: site },
    stdio: 'inherit',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exitCode = result.status ?? 1;
}

async function main() {
  const { values: options, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      site: { type: 'string' },
      dir: { type: 'string' },
      preserve: { type: 'string', multiple: true },
      'trailing-slash-aliases': { type: 'boolean' },
      'verify-homepage': { type: 'boolean' },
      'cache-control': { type: 'string', multiple: true },
      'refresh-cache-control': { type: 'boolean' },
      'site-url': { type: 'string' },
      sitemap: { type: 'string' },
      'hsts-seconds': { type: 'string' },
      csp: { type: 'string' },
      'enforce-csp': { type: 'boolean' },
      'next-static-cache': { type: 'boolean' },
      provision: { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      yes: { type: 'boolean' },
      reviewer: { type: 'string' },
      'account-id': { type: 'string' },
      'role-name': { type: 'string' },
      branch: { type: 'string' },
      help: { type: 'boolean' },
    },
  });
  if (options.help) return console.log(usage);
  const [command, outDir] = positionals;
  const exportCheck = command === 'check' && positionals.length === 2;
  if ((!exportCheck && positionals.length !== 1) || !['deploy', 'setup', 'check', 'baseline'].includes(command)) throw new Error(usage);
  if (command !== 'setup' && (options.provision || options.yes ||
      options.reviewer || options['account-id'] || options['role-name'] || options.branch)) throw new Error(usage);
  if (command !== 'deploy' && (options.dir || options.preserve ||
      options['verify-homepage'] ||
      options['cache-control'] || options['refresh-cache-control'])) throw new Error(usage);
  if (command !== 'deploy' && !exportCheck && options['trailing-slash-aliases']) throw new Error(usage);
  if (command === 'check' && options['dry-run']) throw new Error(usage);
  if (command !== 'baseline' && (options['hsts-seconds'] !== undefined || options.csp !== undefined ||
      options['enforce-csp'] || options['next-static-cache'])) throw new Error(usage);
  if (!exportCheck && (options['site-url'] !== undefined || options.sitemap !== undefined)) throw new Error(usage);
  if (exportCheck) {
    if (options.site !== undefined) throw new Error(usage);
    const issues = checkExport(outDir, {
      siteUrl: options['site-url'] ?? process.env.SITE_URL,
      sitemap: options.sitemap,
      trailingSlashAliases: options['trailing-slash-aliases'],
    });
    if (issues.length) throw new Error(`Static export check failed (${issues.length} issues):\n${issues.map(issue => `- ${issue}`).join('\n')}`);
    console.log('Static export checks passed.');
    return;
  }

  const site = options.site ?? process.env.GITHUB_REPOSITORY;
  if (!site) throw new Error('Specify the GitHub repository as --site OWNER/REPO.');

  const allowPrompt = interactive && !options.yes && (command === 'setup' || command === 'deploy');
  const dryRun = !!options['dry-run'];
  if (command === 'setup' && !dryRun) {
    if (isCI(process.env)) throw new Error('Run interactive setup outside CI; use environment variables to deploy in CI.');
    if (options.provision && !allowPrompt && !options.yes) {
      throw new Error('Unattended cloud provisioning requires --provision --yes.');
    }
  }
  const { config, prompted } = await promptForConfig(site, allowPrompt, command === 'setup' && !isCI(process.env));
  if (command === 'check') return;
  if (command === 'baseline') {
    return baseline(config, {
      dryRun, hstsSeconds: options['hsts-seconds'], csp: options.csp,
      enforceCsp: options['enforce-csp'], nextStaticCache: options['next-static-cache'],
    });
  }
  if (command === 'deploy') {
    if (prompted && !dryRun) saveSiteConfig(site, config);
    return deploy(config, {
      directory: options.dir ?? 'out',
      preserve: options.preserve,
      dryRun,
      trailingSlashAliases: options['trailing-slash-aliases'],
      verifyHomepage: options['verify-homepage'],
      cacheControl: options['cache-control'],
      refreshCacheControl: options['refresh-cache-control'],
    });
  }

  if (!dryRun) {
    saveSiteConfig(site, config);
    console.log(`Saved local deploy settings for ${site}. No AWS credentials were stored.`);
  }

  const provision: ProvisionSettings = {
    SITE_REVIEWER: options.reviewer ?? process.env.SITE_REVIEWER,
    AWS_ACCOUNT_ID: options['account-id'] ?? process.env.AWS_ACCOUNT_ID,
    AWS_DEPLOY_ROLE_NAME: options['role-name'] ?? process.env.AWS_DEPLOY_ROLE_NAME,
    SITE_BRANCH: options.branch ?? 'main',
  };
  if (!allowPrompt) {
    if (!options.provision && !dryRun) return;
    provision.AWS_ACCOUNT_ID ??= discoverAccountId(config);
    return runProvisioner(site, config, provision, dryRun);
  }

  const prompter = new Inquirerer();
  try {
    if (!dryRun && !options.provision) {
      const { configure } = await prompter.prompt({} as { configure?: boolean }, [{
        type: 'confirm', name: 'configure', message: 'Set up AWS OIDC and the GitHub production environment?', default: false,
      }]);
      if (!configure) return;
    }
    provision.AWS_ACCOUNT_ID ??= discoverAccountId(config);
    const questions = ([
      { name: 'SITE_REVIEWER', message: 'GitHub reviewer login (optional)', required: false },
      { name: 'AWS_ACCOUNT_ID', message: 'AWS account ID', required: true },
      { name: 'AWS_DEPLOY_ROLE_NAME', message: 'Dedicated IAM deploy role name', required: true },
    ] as const).filter(question => provision[question.name] === undefined);
    const answers = questions.length ? await prompter.prompt<Partial<ProvisionSettings>>({}, questions.map(question => ({
      ...question,
      type: 'text',
    }))) : {};
    const { apply } = dryRun ? { apply: true } : await prompter.prompt({} as { apply?: boolean }, [{
      type: 'confirm',
      name: 'apply',
      message: `Apply AWS and GitHub changes for ${site} on ${provision.SITE_BRANCH}? (Does not deploy)`,
      default: false,
    }]);
    if (apply) runProvisioner(site, config, { ...provision, ...answers }, dryRun);
  } finally {
    prompter.close();
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
