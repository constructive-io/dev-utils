import { readdirSync } from 'node:fs';
import { resolve } from 'node:path';

export function* exportKeys(root: string, prefix = ''): Generator<string> {
  for (const entry of readdirSync(resolve(root, prefix), { withFileTypes: true })) {
    const key = prefix + entry.name;
    if (entry.isDirectory()) yield* exportKeys(root, `${key}/`);
    else if (entry.isFile()) yield key;
    else throw new Error(`Unexpected non-regular file in site export: ${key}`);
  }
}

export function exportAliases(files: Set<string>, trailingSlashAliases?: boolean) {
  const aliases = new Map<string, string>();
  for (const key of files) {
    if (!key.endsWith('.html') || key === 'index.html') continue;
    const directoryIndex = key.endsWith('/index.html');
    const alias = key.slice(0, directoryIndex ? -'/index.html'.length : -'.html'.length);
    if (files.has(alias)) throw new Error(`Conflicting extensionless route: ${alias}`);
    if (directoryIndex || !aliases.has(alias)) aliases.set(alias, key);
    if (directoryIndex && trailingSlashAliases) aliases.set(`${alias}/`, key);
  }
  return aliases;
}
