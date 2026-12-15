import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { DomUtils, parseDocument } from 'htmlparser2';

import { exportAliases, exportKeys } from './export';

type Options = { siteUrl?: string; sitemap?: string; trailingSlashAliases?: boolean };

function webUrl(value: string, base?: URL) {
  try {
    const url = new URL(value, base);
    return /^https?:$/.test(url.protocol) ? url : undefined;
  } catch {
    return undefined;
  }
}

function urlKey(url: URL) {
  try {
    const parts = url.pathname.slice(1).split('/').map(decodeURIComponent);
    if (parts.some(part => part.includes('/') || part.includes('\\'))) return undefined;
    return parts.join('/');
  } catch {
    return undefined;
  }
}

function sitemapEntries(xml: string) {
  const document = parseDocument(xml, { xmlMode: true });
  const sitemap = document.children.find(node => DomUtils.isTag(node) && ['urlset', 'sitemapindex'].includes(node.name));
  if (!sitemap || !DomUtils.isTag(sitemap)) return undefined;
  const index = sitemap.name === 'sitemapindex';
  const urls = sitemap.children.flatMap(node => {
    if (!DomUtils.isTag(node) || node.name !== (index ? 'sitemap' : 'url')) return [];
    const loc = node.children.find(child => DomUtils.isTag(child) && child.name === 'loc');
    return [loc ? DomUtils.textContent(loc).trim() : ''];
  });
  return { index, urls };
}

export function checkExport(directory: string, { siteUrl, sitemap = 'sitemap.xml', trailingSlashAliases }: Options = {}) {
  const root = resolve(directory);
  const files = new Set(exportKeys(root));
  if (!files.has('index.html')) throw new Error(`Site export is missing ${directory}/index.html`);
  if (!files.has(sitemap)) throw new Error(`Site export is missing sitemap ${JSON.stringify(sitemap)}; use --sitemap to select an exported sitemap.`);
  const aliases = exportAliases(files, trailingSlashAliases);
  const issues: string[] = [];
  const read = (key: string) => readFileSync(resolve(root, key), 'utf8');
  const sitemapDoc = sitemapEntries(read(sitemap));
  const site = siteUrl === undefined ? sitemapDoc?.urls.map(value => webUrl(value)).find(Boolean) : webUrl(siteUrl);
  if (!site) throw new Error('Cannot determine the site URL; supply --site-url or include an absolute URL in the sitemap.');
  const hosts = new Set([site.hostname]);
  if (!site.port) hosts.add(site.hostname.startsWith('www.') ? site.hostname.slice(4) : `www.${site.hostname}`);
  const internal = (url: URL) => hosts.has(url.hostname) && url.port === site.port;
  const targetKey = (url: URL) => {
    const key = urlKey(url);
    if (key === undefined) return undefined;
    return key === '' ? 'index.html' : files.has(key) ? key : aliases.get(key);
  };
  const pageUrls = new Map<string, URL>();
  const visited = new Set<string>();
  function readSitemap(key: string, entries = sitemapEntries(read(key))) {
    if (visited.has(key)) return;
    visited.add(key);
    if (!entries) {
      issues.push(`Invalid sitemap: ${JSON.stringify(key)}`);
      return;
    }
    for (const location of entries.urls) {
      const url = location && webUrl(location, new URL('/' + key.split('/').map(encodeURIComponent).join('/'), site));
      if (!url || !internal(url)) {
        issues.push(`Invalid or off-site sitemap URL in ${key}: ${JSON.stringify(location)}`);
        continue;
      }
      if (entries.index) {
        const child = urlKey(url);
        if (child && files.has(child)) readSitemap(child);
        else issues.push(`Missing sitemap in export: ${JSON.stringify(location)}`);
      } else {
        const page = targetKey(url);
        if (!page || !/\.html$/i.test(page)) issues.push(`Sitemap page missing from export: ${JSON.stringify(location)}`);
        else if (!pageUrls.has(page)) pageUrls.set(page, url);
      }
    }
  }
  readSitemap(sitemap, sitemapDoc);

  const aliasPaths = new Map<string, string[]>([['index.html', ['']]]);
  for (const [alias, key] of aliases) {
    const paths = aliasPaths.get(key) ?? [];
    paths.push(alias);
    aliasPaths.set(key, paths);
  }
  const servedUrl = (path: string) => new URL('/' + path.split('/').map(encodeURIComponent).join('/'), site);
  const primaryPath = (key: string) => {
    if (key === 'index.html') return '';
    const directoryIndex = key.endsWith('/index.html');
    const clean = key.slice(0, directoryIndex ? -'/index.html'.length : -'.html'.length);
    const slash = `${clean}/`;
    if (directoryIndex && aliases.get(slash) === key) return slash;
    return aliases.get(clean) === key ? clean : key;
  };
  const pages = new Map([...files].filter(key => /\.html$/i.test(key)).map(key => {
    const document = parseDocument(read(key));
    const elements = DomUtils.findAll(element => element.name !== 'template', document.children);
    const inTemplate = (element: (typeof elements)[number]) => {
      for (let parent = element.parent; parent; parent = parent.parent) {
        if (DomUtils.isTag(parent) && parent.name === 'template') return true;
      }
      return false;
    };
    const rendered = elements.filter(element => !inTemplate(element));
    if (!rendered.some(({ name, attribs }) => name === 'meta' &&
        (attribs.name?.toLowerCase() === 'twitter:card' || attribs.property?.toLowerCase() === 'twitter:card') && attribs.content?.trim())) {
      issues.push(`Missing twitter:card meta tag: ${key}`);
    }
    const urls = [key, ...(aliasPaths.get(key) ?? [])].map(servedUrl);
    const baseHref = rendered.find(element => element.name === 'base' && 'href' in element.attribs)?.attribs.href;
    const baseAt = (url: URL) => webUrl(baseHref ?? '', url) ?? url;
    const fallback = pageUrls.get(key) ?? servedUrl(primaryPath(key));
    const canonicalHref = rendered.find(({ name, attribs }) => name === 'link' &&
      attribs.rel?.toLowerCase().split(/\s+/).includes('canonical') && attribs.href)?.attribs.href;
    const canonical = canonicalHref && webUrl(canonicalHref, baseAt(fallback));
    return [key, {
      locations: urls.map(url => ({ path: url.pathname, base: baseAt(url) })),
      canonicalBase: baseAt(canonical && internal(canonical) && targetKey(canonical) === key ? canonical : fallback),
      links: rendered.flatMap(({ name, attribs }) => ['a', 'area'].includes(name) && 'href' in attribs ? [attribs.href] : []),
      anchors: new Set(rendered.flatMap(({ name, attribs }) => [attribs.id, name === 'a' ? attribs.name : undefined].filter(Boolean))),
    }] as const;
  }));
  const inspectLink = (href: string, base: URL) => {
    const url = webUrl(href, base);
    if (!url || !internal(url)) return {};
    const target = targetKey(url);
    if (!target) return { issue: 'target' };
    const targetPage = pages.get(target);
    const hash = url.hash.slice(1).split(':~:')[0];
    if (targetPage && hash && hash.toLowerCase() !== 'top') {
      let anchor: string;
      try {
        anchor = decodeURIComponent(hash);
      } catch {
        anchor = hash;
      }
      if (!targetPage.anchors.has(anchor) && !/^[^=&]+=/.test(anchor)) return { issue: 'fragment' };
    }
    return { target };
  };
  const inbound = new Set<string>();
  for (const [key, { locations, canonicalBase, links }] of pages) {
    for (const href of new Set(links)) {
      const missingTargets: string[] = [];
      const missingFragments: string[] = [];
      for (const { path, base } of locations) {
        const { issue } = inspectLink(href, base);
        if (issue === 'target') missingTargets.push(path);
        if (issue === 'fragment') missingFragments.push(path);
      }
      const { target } = inspectLink(href, canonicalBase);
      if (target && target !== key) inbound.add(target);
      const report = (paths: string[], reason: string) => {
        if (!paths.length) return;
        const servedAt = paths.length === locations.length ? '' : ` (served at ${paths.join(', ')})`;
        issues.push(`Broken internal link${reason} in ${key}${servedAt}: ${JSON.stringify(href)}`);
      };
      report(missingTargets, '');
      report(missingFragments, ' (missing fragment)');
    }
  }
  for (const [key, url] of pageUrls) {
    if (!inbound.has(key)) issues.push(`Orphan sitemap page: ${url.href} (${key})`);
  }
  return issues;
}
