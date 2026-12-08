# appstash

<p align="center">
  <img src="https://raw.githubusercontent.com/constructive-io/constructive/refs/heads/main/assets/outline-logo.svg" height="250">
  <br />
    <strong>simple, clean application directory resolution</strong>
  <br />
  <br />
  Application directory resolution for Node.js applications
  <br />
  <br />
  <a href="https://github.com/constructive-io/dev-utils/actions/workflows/ci.yml">
    <img height="20" src="https://github.com/constructive-io/dev-utils/actions/workflows/ci.yml/badge.svg" />
  </a>
  <a href="https://github.com/constructive-io/dev-utils/blob/main/LICENSE">
    <img height="20" src="https://img.shields.io/badge/license-MIT-blue.svg"/>
  </a>
</p>

Simple, clean application directory resolution for Node.js applications.

## Installation

```bash
npm install appstash
```

## Features

- **Simple API**: Just one function to get all your app directories
- **Clean structure**: `~/.<tool>/{config,cache,data,logs}` + `/tmp/<tool>`
- **Graceful fallback**: XDG directories → tmp if home fails
- **No throws**: `appstash()` always returns valid paths, never throws errors
- **Storage lifecycle**: temp folders that clean up after themselves, capped caches, and named
  workspaces ("spaces"), with a written on-disk format ([SPEC.md](./SPEC.md)) other languages follow
- **TypeScript**: Full type definitions included
- **Zero dependencies**: Pure Node.js implementation

## Usage

### Basic Usage

```typescript
import { appstash } from 'appstash';

// Get directories for your tool
const dirs = appstash('pgpm');

console.log(dirs.config); // ~/.pgpm/config
console.log(dirs.cache);  // ~/.pgpm/cache
console.log(dirs.data);   // ~/.pgpm/data
console.log(dirs.logs);   // ~/.pgpm/logs
console.log(dirs.tmp);    // /tmp/pgpm
```

### Create Directories

```typescript
import { appstash } from 'appstash';

// Get directories and create them
const dirs = appstash('pgpm', { ensure: true });

// All directories now exist
// dirs.usedFallback will be true if XDG or tmp fallback was used
```

### Resolve Paths

```typescript
import { appstash, resolve } from 'appstash';

const dirs = appstash('pgpm');

// Resolve paths within directories
const configFile = resolve(dirs, 'config', 'settings.json');
// Returns: ~/.pgpm/config/settings.json

const cacheDir = resolve(dirs, 'cache', 'repos', 'my-repo');
// Returns: ~/.pgpm/cache/repos/my-repo
```

### Manual Ensure

```typescript
import { appstash, ensure } from 'appstash';

const dirs = appstash('pgpm');

// Create directories later
const result = ensure(dirs);

console.log(result.created);      // ['~/.pgpm', '~/.pgpm/config', ...]
console.log(result.usedFallback); // false (or true if fallback was used)
```

## API

### `appstash(tool, options?)`

Get application directories for a tool.

**Parameters:**
- `tool` (string): Tool name (e.g., 'pgpm', 'lql')
- `options` (object, optional):
  - `baseDir` (string): Base directory (defaults to `os.homedir()`)
  - `useXdgFallback` (boolean): Use XDG fallback if home fails (default: `true`)
  - `ensure` (boolean): Automatically create directories (default: `false`)
  - `tmpRoot` (string): Root for temp directory (defaults to `os.tmpdir()`)

**Returns:** `AppStashResult`
```typescript
{
  root: string;        // ~/.<tool>
  config: string;      // ~/.<tool>/config
  cache: string;       // ~/.<tool>/cache
  data: string;        // ~/.<tool>/data
  logs: string;        // ~/.<tool>/logs
  tmp: string;         // /tmp/<tool>
  usedFallback?: boolean; // true if XDG or tmp fallback was used
}
```

### `ensure(dirs)`

Create directories if they don't exist. Never throws.

**Parameters:**
- `dirs` (AppStashResult): Directory paths from `appstash()`

**Returns:** `EnsureResult`
```typescript
{
  created: string[];     // Directories that were created
  usedFallback: boolean; // true if XDG or tmp fallback was used
}
```

### `resolve(dirs, kind, ...parts)`

Resolve a path within a specific directory.

**Parameters:**
- `dirs` (AppStashResult): Directory paths from `appstash()`
- `kind` ('config' | 'cache' | 'data' | 'logs' | 'tmp'): Directory kind
- `parts` (string[]): Path parts to join

**Returns:** `string` - Resolved path

## Directory Structure

### Primary (POSIX-style)

```
~/.<tool>/
  ├── config/    # Configuration files
  ├── cache/     # Cached data
  ├── data/      # Application data
  └── logs/      # Log files

/tmp/<tool>/     # Temporary files
```

### Fallback (XDG)

If home directory is unavailable or creation fails, falls back to XDG:

```
~/.config/<tool>/           # Config
~/.cache/<tool>/            # Cache
~/.local/share/<tool>/      # Data
~/.local/state/<tool>/logs/ # Logs
```

### Final Fallback (tmp)

If XDG also fails, falls back to system temp:

```
/tmp/<tool>/
  ├── config/
  ├── cache/
  ├── data/
  └── logs/
```

## Examples

### Configuration File

```typescript
import { appstash, resolve } from 'appstash';
import fs from 'fs';

const dirs = appstash('myapp', { ensure: true });
const configPath = resolve(dirs, 'config', 'settings.json');

// Write config
fs.writeFileSync(configPath, JSON.stringify({ theme: 'dark' }));

// Read config
const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
```

### Cache Management

```typescript
import { appstash, resolve } from 'appstash';
import fs from 'fs';

const dirs = appstash('myapp', { ensure: true });
const cacheFile = resolve(dirs, 'cache', 'data.json');

// Check if cached
if (fs.existsSync(cacheFile)) {
  const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  console.log('Using cached data:', cached);
} else {
  // Fetch and cache
  const data = await fetchData();
  fs.writeFileSync(cacheFile, JSON.stringify(data));
}
```

### Logging

```typescript
import { appstash, resolve } from 'appstash';
import fs from 'fs';

const dirs = appstash('myapp', { ensure: true });
const logFile = resolve(dirs, 'logs', 'app.log');

function log(message: string) {
  const timestamp = new Date().toISOString();
  fs.appendFileSync(logFile, `[${timestamp}] ${message}\n`);
}

log('Application started');
```

### Custom Base Directory

```typescript
import { appstash } from 'appstash';

// Use a custom base directory
const dirs = appstash('myapp', {
  baseDir: '/opt/myapp',
  ensure: true
});

console.log(dirs.config); // /opt/myapp/.myapp/config
```

## Config store

`createConfigStore(tool, options?)` layers a context + credential store on top of the
directories above: named contexts (each with an endpoint and optional per-target
endpoints), credentials per context, per-context vars, and `getClientConfig(target)`
resolution (store → env vars → actionable error).

Every file it writes is atomic (temp file + `rename`) and mode `0600`. A stored file
that exists but does not parse throws with its path — it is never silently replaced
with defaults.

The directories appstash creates are mode `0700`, and the store sets the ones it owns
to `0700` when it opens, so a store that a group shared through its directory modes
is private to its owner from then on. A context name becomes a file name, so every
method that takes one throws for a name that could reach a file outside the store:
an empty name, `.`, `..`, or a name with `/`, `\` or a NUL character. Any other name
works. `assertContextName(name)` runs the same check, for a caller that wants to fail
before it touches the store.

### One signed-in state across several tools

Pass `stashName` when multiple binaries are really one product. They then share
contexts and credentials, while `tool` still drives env-var prefixes (`CSDK_TOKEN`)
and the command names in error messages:

```typescript
// A generated SDK CLI, an agent CLI and a desktop app, one login:
createConfigStore('csdk',    { stashName: 'constructive' });
createConfigStore('agent',   { stashName: 'constructive' });
createConfigStore('desktop', { stashName: 'constructive' });
```

### Encrypting secrets at rest

Supply a `SecretCodec` to transform the secret-bearing fields (`token`,
`refreshToken`, `apiKey`) on the way to disk; everything else stays readable. The
codec name is recorded in `credentials.json`, so a file written by a different codec
is reported instead of decoded into garbage:

```typescript
import { safeStorage } from 'electron';

createConfigStore('desktop', {
  stashName: 'constructive',
  codec: {
    name: 'electron-safeStorage',
    encode: (s) => safeStorage.encryptString(s).toString('base64'),
    decode: (s) => safeStorage.decryptString(Buffer.from(s, 'base64'))
  }
});
```

## Storage lifecycle

Tools and agents leave files behind: temp folders from killed runs, caches that only grow,
work folders made "somewhere for now". appstash gives each kind one managed place and a way to
clean it up, so nothing has to be put in random places. [SPEC.md](./SPEC.md) is the exact on-disk
format, so a tool in another language (the Python media engine, a Go tool) can see and clean the
same folders.

| What | Where | Cleaned up |
| --- | --- | --- |
| Scratch folders | `<tmp>/<tool>/<pid>-<what>-<random>/` | on `release()`, on exit, on SIGINT/SIGTERM/SIGHUP; a killed process's by `sweep` |
| Cache kinds | `~/.<tool>/cache/<kind>/<entry>` | `prune` trims each kind to its `capBytes` / `ttlMs`, least lately used first |
| Spaces | `~/.<tool>/cache/spaces/<YYYY-MM-DD>_<name>/` | `pruneSpaces` trims whole spaces past a cap, never one that is kept or holds a person's work |

`tidy(dirs)` reports all three with sizes, and is a dry run unless you pass `dryRun: false`.

### Scratch folders

```typescript
import { appstash, scratch, withScratch, sweepNowAndThen } from 'appstash';

const dirs = appstash('mytool');

// Removed however the function ends: returned, thrown, resolved or rejected.
await withScratch(dirs, 'render', async (folder) => {
  // ... write intermediate files in folder
});

// Or hold one yourself. If you never release it, it is removed when the process exits.
const work = scratch(dirs, 'download');
work.release();

// Keep one to look into afterwards (tidy removes it once this process has ended):
const debug = scratch(dirs, 'render', { keep: true });

// On the way in, remove folders that killed runs left (at most once an hour; never throws):
sweepNowAndThen(dirs);
```

A folder is named for the process that made it, so a sweep knows whose it is. `sweep(dirs)`
removes folders whose process is gone **and** that have not changed for 10 minutes, which guards
against a reused process id. "Changed" means the folder's own modification time: adding or removing
a file directly in it counts, rewriting a file or changing a subfolder does not. A process that takes
over a folder from one that ends should pass `keep: true` or touch the folder itself. The exit hook removes only this process's folders, never a parent's
after a fork. The signal hooks are installed only for signals your program does not handle
itself; if it does, cleanup happens when it exits.

### Cache caps

```typescript
import { appstash, prune } from 'appstash';

const dirs = appstash('mytool');

const report = prune(dirs, {
  kinds: {
    repos: { capBytes: 5 * 2 ** 30 },          // at most 5 GB, least lately used go first
    responses: { ttlMs: 7 * 24 * 3600 * 1000 }, // nothing older than a week
    models: { keep: true }                        // never trimmed
  },
  dryRun: true                                    // say what would go; omit to remove it
});
console.log(report.freed); // bytes freed, or that would be
```

Each direct child of `<cache>/<kind>` is one entry, removed whole. An entry used in the last 10
minutes never goes (`recentMs`). A `.kept` file in a kind's folder keeps the whole kind; a `.kept`
file in an entry folder, or a `.<entry>.kept` file beside it, keeps that entry.

### Spaces

A space is a folder for one piece of work, and the list of spaces is what is being worked on.

```typescript
import * as fs from 'fs';
import * as path from 'path';
import { appstash, space, recordMade, listSpaces, keepSpace, adoptSpace, pruneSpaces } from 'appstash';

const dirs = appstash('mytool');

// Makes ~/.mytool/cache/spaces/2026-01-02_harbour-shorts/ (or reuses the newest of that name)
const folder = space(dirs, 'harbour shorts', { note: 'three shorts from the talk' });

// Record what the tool wrote, so tidy knows it can be made again:
fs.writeFileSync(path.join(folder, 'clip.mp4'), data);
recordMade(dirs, 'harbour-shorts', ['clip.mp4'], { command: 'mytool cut talk.mov' });

listSpaces(dirs, { sized: true }); // most lately used first, with keptWhy and bytes
keepSpace(dirs, 'harbour-shorts');  // never trimmed (unkeepSpace to undo)
adoptSpace(dirs, '/some/existing/folder', 'old-run'); // register a folder where it is

pruneSpaces(dirs, { capBytes: 20 * 2 ** 30 }); // least lately used go first, whole
```

A space is never trimmed when it is kept by hand, adopted, used in the last day, its
`space.json` cannot be read, or it holds a file the tool did not record in its `made` manifest
(or that changed after it was recorded): that file is a person's work. Names starting with `.`
(`.DS_Store`, `.env`, anything in `.git/`) are bookkeeping and never keep a space; call `keepSpace`
for work that lives only there. Spaces live under `cache`
because what a tool writes there can be made again; see [SPEC.md](./SPEC.md) for why, and for
the `space.json` fields.

### Tidy

```typescript
import { appstash, tidy, formatTidy } from 'appstash';

const dirs = appstash('mytool');
const options = { kinds: { repos: { capBytes: 5 * 2 ** 30 } }, spaces: { capBytes: 20 * 2 ** 30 } };

console.log(formatTidy(tidy(dirs, options)));                    // what is where, what would go
console.log(formatTidy(tidy(dirs, { ...options, dryRun: false }))); // and now remove it
```

```
temporary folders  /tmp/mytool
     1.2 GB  2 left by processes that have ended
cache              ~/.mytool/cache
     6.1 GB  repos          cap 5.0 GB
                            would go: 3 entries, 1.1 GB
spaces             ~/.mytool/cache/spaces  (cap 20 GB)
     400 MB  2026-01-02_harbour-shorts      kept: holds notes.md, which the tool did not write
2.3 GB can be given back (run tidy with dryRun: false)
```

`tidy(dirs)` returns plain data (`TidyReport`), so a CLI can print it, or `--json` it. There is
no `appstash` command yet; a tool's own `tidy` command is a few lines around `tidy` and
`formatTidy`.

## Design Philosophy

- **Simple**: One function, clear structure
- **Clean**: No pollution of exports, minimal API surface
- **Graceful**: Never throws, always returns valid paths
- **Fallback**: XDG only as absolute fallback, not primary
- **Focused**: Directory resolution, and the lifecycle of what goes in those directories
- **Zero dependencies**: Node.js built-ins only, the storage lifecycle included