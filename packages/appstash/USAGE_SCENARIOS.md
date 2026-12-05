# appstash: Usage Scenarios

## Overview

`appstash` provides simple directory resolution for CLI tools. It returns paths for config, cache, data, logs, and tmp directories with graceful fallback handling.

**Key directories:**
- `~/.<tool>/config` - Configuration files
- `~/.<tool>/cache` - Persistent cache
- `~/.<tool>/data` - Application data
- `~/.<tool>/logs` - Log files
- `/tmp/<tool>` - Temporary files

**Fallback chain:** Home directory → XDG directories → System temp

## Scenario 1: Personal Dev Config vs Repo Authorship

**Problem:** You're developing a CLI tool and have personal settings in `~/.pgpm/` that you don't want affecting the repo's behavior or tests.

**Solution:** Use custom `baseDir` to separate your dev environment:

```typescript
import { appstash } from 'appstash';
import * as os from 'os';
import * as path from 'path';

// Production: uses ~/.pgpm/
const prodDirs = appstash('pgpm');

// Development: uses /tmp/pgpm-dev-<random>/
const devDirs = appstash('pgpm', {
  baseDir: path.join(os.tmpdir(), 'pgpm-dev-' + Date.now()),
  ensure: true
});

// Tests: uses custom test directory
const testDirs = appstash('pgpm', {
  baseDir: '/tmp/pgpm-test',
  tmpRoot: '/tmp/pgpm-test-tmp',
  ensure: true
});
```

**Key insight:** By using `baseDir`, you can completely isolate different environments without env vars or complex config precedence.

## Scenario 2: Cached Repo Cloning with TTL & Fallback

**Problem:** Cache cloned repositories with TTL/LRU eviction, gracefully fallback to temp on filesystem errors.

**Pattern using appstash:**

```typescript
import { appstash, resolve, ensure } from 'appstash';
import * as fs from 'fs';
import * as path from 'path';

const dirs = appstash('pgpm', { ensure: true });

async function getCachedRepo(repoUrl: string, branch: string) {
  const key = hash(repoUrl + branch);
  const cachePath = resolve(dirs, 'cache', 'repos', key);
  
  // Check TTL (via mtime or metadata)
  const ttlMs = 7 * 24 * 60 * 60 * 1000; // 7 days
  if (fs.existsSync(cachePath)) {
    const age = Date.now() - fs.statSync(cachePath).mtimeMs;
    if (age < ttlMs) {
      return { path: cachePath, ephemeral: false };
    }
  }
  
  // Populate cache (or fallback on error)
  try {
    await gitClone(repoUrl, cachePath);
    return { path: cachePath, ephemeral: false };
  } catch (err) {
    // Filesystem error: fallback to tmp
    const tmpPath = resolve(dirs, 'tmp', 'repos', key);
    fs.mkdirSync(path.dirname(tmpPath), { recursive: true });
    await gitClone(repoUrl, tmpPath);
    return { path: tmpPath, ephemeral: true }; // Caller should delete
  }
}
```

**Key points:**
- Use `resolve(dirs, 'cache', ...)` for persistent cache
- Use `resolve(dirs, 'tmp', ...)` for ephemeral fallback
- Mark ephemeral paths so callers know to delete them
- Store metadata in `.cache.json` or use directory mtime

**Eviction with `prune`:** the TTL check above keeps stale entries from being *used*, but nothing
removes them. Let `prune` do that, by age and by size, least lately used first:

```typescript
import { appstash, prune } from 'appstash';

const dirs = appstash('pgpm');
prune(dirs, { kinds: { repos: { ttlMs: 7 * 24 * 60 * 60 * 1000, capBytes: 2 * 2 ** 30 } } });
```

Each `cache/repos/<key>` folder is one entry and goes whole. `genomic`'s `CacheManager` keeps its
clones in `cache/repos/<key>` too, so the same call trims them; its metadata files in
`cache/metadata` are ignored by `get()` once the clone is gone. A clone a caller must never lose
gets a `.kept` file inside it.

## Scenario 3: Template Cloning API Design

**Problem:** Should the system automatically cache template repos when users clone them?

**Recommendation:** Keep cloning/copying separate from appstash.

**Why:**
- `appstash` is pure directory resolution (no network/git operations)
- Baking git clone into it conflates concerns
- Creates a bad API for developers building features

**Better approach:** Create a separate `RepoCache` interface that uses appstash:

```typescript
import { appstash, resolve } from 'appstash';

interface RepoCache {
  ensureCache(
    key: string,
    options: { ttlMs: number },
    populateFn: (targetPath: string) => Promise<void>
  ): Promise<{ path: string; source: 'cache' | 'created' | 'temp'; ephemeral: boolean }>;
}

class RepoCacheImpl implements RepoCache {
  private dirs = appstash('pgpm', { ensure: true });
  
  async ensureCache(key: string, options: { ttlMs: number }, populateFn: (path: string) => Promise<void>) {
    const cachePath = resolve(this.dirs, 'cache', 'repos', key);
    
    // Check cache + TTL
    if (fs.existsSync(cachePath)) {
      const age = Date.now() - fs.statSync(cachePath).mtimeMs;
      if (age < options.ttlMs) {
        return { path: cachePath, source: 'cache', ephemeral: false };
      }
    }
    
    // Populate cache or fallback
    try {
      await populateFn(cachePath);
      return { path: cachePath, source: 'created', ephemeral: false };
    } catch (err) {
      const tmpPath = resolve(this.dirs, 'tmp', 'repos', key);
      await populateFn(tmpPath);
      return { path: tmpPath, source: 'temp', ephemeral: true };
    }
  }
}
```

**Benefits:**
- Black-box API: caller provides `populateFn` (git clone, copy, template expand)
- No network/git concerns in appstash
- Testable: mock `populateFn` in tests
- Flexible: works for repos, templates, any cached artifacts

## Common Patterns

**Configuration file:**
```typescript
import { appstash, resolve } from 'appstash';
import * as fs from 'fs';

const dirs = appstash('pgpm', { ensure: true });
const configFile = resolve(dirs, 'config', 'settings.json');

// Write config
fs.writeFileSync(configFile, JSON.stringify({ theme: 'dark' }));

// Read config
const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
```

**Logging:**
```typescript
import { appstash, resolve } from 'appstash';
import * as fs from 'fs';

const dirs = appstash('pgpm', { ensure: true });
const logFile = resolve(dirs, 'logs', 'app.log');

function log(message: string) {
  const timestamp = new Date().toISOString();
  fs.appendFileSync(logFile, `[${timestamp}] ${message}\n`);
}
```

**Ephemeral temp files:**
```typescript
import { appstash, withScratch } from 'appstash';
import * as fs from 'fs';
import * as path from 'path';

const dirs = appstash('pgpm');

// <tmp>/pgpm/<pid>-work-<random>/, removed when the function ends, however it ends.
// If the process is killed first, a later sweep removes it.
withScratch(dirs, 'work', (folder) => {
  fs.writeFileSync(path.join(folder, 'temp.txt'), 'temporary data');
});
```

## Scenario 4: Agents and Tools Putting Work in Random Places

**Problem:** An agent or a script needs somewhere to put a piece of work for a while: a cut being
tried, a batch of renders, a report draft. It makes `~/scratch/something`, and nobody ever knows
what it was or whether it can go.

**Solution:** A space. It is a dated folder with a record of what made it and why, listed with
the others, and trimmed like a cache unless someone's work is in it.

```typescript
import { appstash, space, recordMade, listSpaces } from 'appstash';

const dirs = appstash('mytool');
const folder = space(dirs, 'quarterly-report', { note: 'charts for the Q3 report' });
// write into folder, then record what the tool made:
recordMade(dirs, 'quarterly-report', ['charts/revenue.png'], { command: 'mytool charts q3.csv' });

for (const one of listSpaces(dirs, { sized: true })) {
  console.log(one.name, one.bytes, one.keptWhy ?? 'cache');
}
```

**Key points:**
- A CLI can print just the path so `cd "$(mytool space NAME)"` works.
- An agent's name and session id (`AI_AGENT`, `CLAUDECODE`, `CLAUDE_SESSION_ID`, …) are recorded
  in `made_by`, so the list says who made each space.
- A file a person adds or edits keeps the space; so does `keepSpace`. Names starting with `.`
  (`.env`, anything in `.git/`) do not count, so use `keepSpace` for work kept only there. Copy
  finished results out.
- An existing folder can be registered where it is with `adoptSpace`; it is never removed.

## Scenario 5: A `tidy` Command

**Problem:** Users ask "what is my tool using on disk, and can I get it back?"

```typescript
import { appstash, tidy, formatTidy } from 'appstash';

const dirs = appstash('mytool');
const yes = process.argv.includes('--yes');
const report = tidy(dirs, {
  dryRun: !yes,
  kinds: { repos: { capBytes: 5 * 2 ** 30 }, downloads: { ttlMs: 30 * 24 * 3600 * 1000 } },
  spaces: { capBytes: 20 * 2 ** 30 }
});
console.log(process.argv.includes('--json') ? JSON.stringify(report, null, 2) : formatTidy(report));
```

## Scenario 6: Sharing Folders With a Tool in Another Language

**Problem:** A Python (or Go) tool and a JS tool work on the same machine, and each should be able
to list and clean what the other made.

**Solution:** Both follow [SPEC.md](./SPEC.md): scratch folder names, `space.json`, the `made`
manifest, `.kept` markers, and the sweep and cap rules. The JS side passes the other tool's
folders as `dirs` if they differ from appstash's defaults:

```typescript
import * as os from 'os';
import * as path from 'path';
import { appstash, listSpaces } from 'appstash';

// A tool whose cache folder is called "work":
const dirs = { ...appstash('othertool'), cache: path.join(os.homedir(), '.othertool', 'work') };
listSpaces(dirs);
```

## Settings by Scenario

**Local development (isolated from personal config):**
```typescript
const dirs = appstash('pgpm', {
  baseDir: '/tmp/pgpm-dev',
  ensure: true
});
```

**CI/CD (ephemeral, no persistence):**
```typescript
const dirs = appstash('pgpm', {
  baseDir: '/tmp/ci-pgpm-' + process.env.CI_JOB_ID,
  tmpRoot: '/tmp/ci-tmp',
  ensure: true
});
```

**Shared runners (custom cache location):**
```typescript
const dirs = appstash('pgpm', {
  baseDir: '/shared/pgpm',
  ensure: true
});
```

**Testing (isolated per test):**
```typescript
beforeEach(() => {
  testDirs = appstash('pgpm', {
    baseDir: fs.mkdtempSync(path.join(os.tmpdir(), 'test-')),
    ensure: true
  });
});

afterEach(() => {
  fs.rmSync(testDirs.root, { recursive: true, force: true });
});
```

## Notes

- `appstash` never throws - always returns valid paths
- Use `ensure: true` option or `ensure(dirs)` function to create directories
- `appstash()` never creates the tmp directory; `scratch()` creates `<tmp>/<tool>` on first use, private to the user
- Use `scratch`/`withScratch` instead of hand-made temp folders, `prune` instead of hand-written eviction, and `space` instead of folders in random places
- XDG fallback only triggers if home directory fails
- For graceful degradation, check `dirs.usedFallback` flag
