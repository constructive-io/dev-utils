import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import * as exportModule from '../src/export';
import { checkExport } from '../src/export-check';

const card = '<meta CONTENT="summary" NAME="twitter:card">';
const sitemap = (...paths: string[]) =>
  '<urlset>' + paths.map(path => `<url><loc>https://example.com${path}</loc></url>`).join('') + '</urlset>';

let outDir: string;
beforeEach(() => { outDir = mkdtempSync(join(tmpdir(), 'export-check-')); });
afterEach(() => rmSync(outDir, { force: true, recursive: true }));

function write(key: string, contents: string) {
  const path = join(outDir, key);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents);
}

test('resolves clean routes, relative links, anchors and assets without contacting external sites', () => {
  write('index.html', card + '<a href="/about">about</a><a href="//www.example.com/guides/">guide</a><a href="https://other.example.com/nope">external</a>');
  write('about.html', card + '<a href="/">Home</a>');
  write('guides/index.html', card + '<a href="../index.html">Home</a><a href="../caf%C3%A9?foo=bar&amp;two=2#hello%20world">cafe</a>');
  write('café.html', card + '<h2 id="hello world">Hello</h2><a href="/manual.pdf">PDF</a>');
  write('manual.pdf', '');
  write('sitemap.xml', sitemap('/', '/about', '/guides/', '/caf%C3%A9'));
  expect(checkExport(outDir, { trailingSlashAliases: true })).toEqual([]);
});

test('reports missing meta, broken links and fragments, orphan and missing sitemap pages together', () => {
  write('index.html', '<!-- <meta name="twitter:card" content="summary"> --><a href="/nope">broken</a><a href="/#missing">fragment</a>');
  write('orphan/index.html', card + '<a href="/orphan#self" id="self">Self link</a><template><a href="/">Not rendered</a></template>');
  write('sitemap.xml', sitemap('/', '/orphan/', '/not-exported'));
  expect(checkExport(outDir, { trailingSlashAliases: true })).toEqual([
    'Sitemap page missing from export: "https://example.com/not-exported"',
    'Missing twitter:card meta tag: index.html',
    'Broken internal link in index.html: "/nope"',
    'Broken internal link (missing fragment) in index.html: "/#missing"',
    'Orphan sitemap page: https://example.com/ (index.html)',
    'Orphan sitemap page: https://example.com/orphan/ (orphan/index.html)',
  ]);
});

test('treats key=value fragments as client-side state, not anchors', () => {
  write('index.html', card + '<a href="/sandbox#tex=%5Cbegin%7Bpspicture%7D">Open</a><a href="/sandbox#a=1&amp;b=2">State</a>');
  write('sandbox.html', card + '<a href="/">Home</a>');
  write('sitemap.xml', sitemap('/', '/sandbox'));
  expect(checkExport(outDir)).toEqual([]);
  write('index.html', card + '<a href="/sandbox#a%3Db">Encoded</a><a href="/sandbox#a%26b=1">State</a>');
  expect(checkExport(outDir)).toEqual(['Broken internal link (missing fragment) in index.html: "/sandbox#a%3Db"']);
});

test('reads a sitemap index and honors relative links from base href', () => {
  write('index.html', card + '<base href="/guide/"><a href="chapter">Chapter</a>');
  write('guide/chapter.html', card + '<a href="/">Home</a>');
  write('sitemaps/index.xml', '<sitemapindex><sitemap><loc>pages.xml</loc></sitemap></sitemapindex>');
  write('sitemaps/pages.xml', sitemap('/', '/guide/chapter'));
  expect(checkExport(outDir, { siteUrl: 'https://example.com', sitemap: 'sitemaps/index.xml' })).toEqual([]);
});

test('validates only routes that deploy uploads with the same alias option', () => {
  write('index.html', card + '<a href="/about/">About</a><a href="/guide/">Guide</a>');
  write('about.html', card + '<a href="/">Home</a>');
  write('guide/index.html', card + '<a href="/">Home</a>');
  write('sitemap.xml', sitemap('/', '/guide/'));
  expect(checkExport(outDir)).toEqual([
    'Sitemap page missing from export: "https://example.com/guide/"',
    'Broken internal link in index.html: "/about/"',
    'Broken internal link in index.html: "/guide/"',
  ]);
  expect(checkExport(outDir, { trailingSlashAliases: true })).toEqual([
    'Broken internal link in index.html: "/about/"',
  ]);
});

test('checks relative links from the HTML file and every enabled alias', () => {
  write('index.html', card + '<a href="/guide/">Guide</a>');
  write('guide/index.html', card + '<a href="/">Home</a><a href="chapter">Chapter</a><a href="faq">FAQ</a>');
  write('guide/chapter.html', card);
  write('faq.html', card);
  write('sitemap.xml', sitemap('/', '/guide/'));
  expect(checkExport(outDir, { trailingSlashAliases: true })).toEqual([
    'Broken internal link in guide/index.html (served at /guide): "chapter"',
    'Broken internal link in guide/index.html (served at /guide/index.html, /guide/): "faq"',
  ]);
});

test.each([
  ['/guide/', '', 'https://example.com/chapter (chapter.html)'],
  ['/guide/', '<link rel="canonical" href="/guide">', 'https://example.com/guide/chapter (guide/chapter.html)'],
])('uses the canonical route to count inbound links for %s (%s)', (guide, canonical, orphan) => {
  write('index.html', card + `<a href="${guide}">Guide</a>`);
  write('guide/index.html', card + canonical + '<a href="/">Home</a><a href="chapter">Chapter</a>');
  write('guide/chapter.html', card);
  write('chapter.html', card);
  write('sitemap.xml', sitemap('/', guide, '/chapter', '/guide/chapter'));
  expect(checkExport(outDir, { trailingSlashAliases: true })).toEqual([`Orphan sitemap page: ${orphan}`]);
});

test('uses the primary served route for unlisted pages regardless of alias order', () => {
  write('index.html', card + '<a href="/guide/">Guide</a>');
  write('guide/index.html', card + '<a href="/">Home</a><a href="chapter">Chapter</a>');
  write('guide/chapter.html', card);
  write('chapter.html', card);
  write('sitemap.xml', sitemap('/', '/chapter', '/guide/chapter'));
  const original = exportModule.exportAliases;
  const reversed = jest.spyOn(exportModule, 'exportAliases').mockImplementation((...args) =>
    new Map([...original(...args)].reverse()),
  );
  try {
    expect(checkExport(outDir, { trailingSlashAliases: true })).toEqual([
      'Orphan sitemap page: https://example.com/chapter (chapter.html)',
    ]);
  } finally {
    reversed.mockRestore();
  }
});
