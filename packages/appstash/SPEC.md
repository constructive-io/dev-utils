# appstash storage lifecycle: on-disk format

Version 1.

This is the on-disk contract behind appstash's `scratch`, `prune`, `space` and `tidy`. The
TypeScript in this package is the reference implementation. A tool in another language (Python,
Go, a shell script) that follows this document can see, list and clean the folders a JS tool
made, and the other way round.

The words MUST, MUST NOT, SHOULD and MAY are used as in RFC 2119.

## 1. Folder layout

A tool named `<tool>` has these folders. They come from `appstash(tool)`: the paths below are its
defaults, and a tool MAY move any of them (for example with `baseDir`, `tmpRoot` or the XDG
fallback). What matters is what is inside each folder, not where the folder is.

```
<tmp>/<tool>/                          scratch root (os temp folder + tool name)
  .swept                               when the root was last swept (its change time)
  <pid>-<what>-<random>/               one scratch folder
    .kept                              optional: keep this folder to look into

~/.<tool>/cache/                       cache root
  <kind>/                              one kind of cache (repos, frames, responses, …)
    .kept                              optional: the whole kind is kept
    <entry>                            a file or folder, removed whole
    <entry>/.kept                      optional: this folder entry is kept
    .<entry>.kept                      optional: this entry (file or folder) is kept
  spaces/                              spaces (see 4); never pruned as a plain kind
    <YYYY-MM-DD>_<name>/
      space.json                       the space's record
      .space.lock/                     present only while a writer updates space.json
      …                                the work
```

`~/.<tool>/config`, `data` and `logs` are not touched by anything in this document.

Rules for every reader and writer:

- Symbolic links are never followed. A link is measured, aged and removed as itself.
- Names that start with `.` inside a cache kind or a space are bookkeeping, never entries or work.
- Sizes are the sum of `lstat` sizes of every non-folder under a path (folders count 0). What
  cannot be read counts 0.
- "Changed" is a path's modification time (`mtime`). "Used" is defined per section.
- Removal is whole-tree and best-effort: another process may be removing the same thing. A remover
  counts bytes as freed only when the path is confirmed gone afterwards (`lstat` fails with
  `ENOENT`/`ENOTDIR`); a path that cannot be looked at is treated as still there, and a marker
  that cannot be looked at as present.
- A root (the scratch root, a cache kind folder, the spaces folder) that is itself a symbolic link
  is not used: a reader lists nothing in it and a writer refuses it.

## 2. Scratch folders

### Naming

A scratch folder is a direct child of the scratch root named

```
<pid>-<what>-<random>
```

matching the regular expression `^(\d+)-([a-z0-9-]+)-([A-Za-z0-9_]+)$`, where

- `pid` is the decimal process id of the process that made it;
- `what` says what it is for: the caller's text lower-cased, every run of characters outside
  `[a-z0-9]` turned into one `-`, leading and trailing `-` removed, cut to 40 characters (and
  trailing `-` removed again). If nothing is left, `work`;
- `random` is made by the platform's safe temp-folder call (`mkdtemp`): 6 letters and digits in
  Node, 8 of `[A-Za-z0-9_]` in Python. Readers MUST accept any length.

Since `what` may contain `-`, a reader splits at the first `-` (after `pid`) and the last `-`
(before `random`).

### The root

Before making a folder in it, a writer MUST make the root if missing with mode `0700`, and MUST
check (with `lstat`; on POSIX) that it is a real folder, not a link, owned by the current user. If the group or others can write it,
the writer removes those bits. If it is not a folder or belongs to someone else, the writer MUST
refuse.

A scratch folder is made with mode `0700` (as `mkdtemp` does).

### Lifetime

- `release` removes the folder, unless it holds `.kept`.
- When the process exits normally, it removes every folder it made and did not release, unless it
  holds `.kept`. It MUST only remove folders whose `pid` is its own: a forked child never removes
  its parent's folders.
- On SIGINT, SIGTERM and SIGHUP the process SHOULD do the same and then die of the same signal, but
  only for a signal the program has not taken itself. A program that handles the signal keeps it;
  the exit-time cleanup runs when that program exits.
- A folder made "kept" holds an empty file `.kept`. Nothing removes it while its process runs.

### Sweep rules

A scratch folder's state, decided in this order:

| State | When |
| --- | --- |
| `running` | its `pid` is the sweeper's own, or a process with that id exists (a `kill(pid, 0)` that succeeds or fails with `EPERM`) |
| `kept` | it holds `.kept` |
| `young` | its own `mtime` is less than the grace period ago (10 minutes) |
| `ended` | otherwise |

Only real folders that match the name pattern are looked at; anything else in the root, and any
symbolic link, is ignored.

- A **sweep** removes every `ended` folder. Any tool MAY sweep on its way in. The grace period
  guards against pid reuse and against a folder handed to a process that outlives its maker.
- The grace period is measured from the folder's **own** `mtime` only. That moves when an entry is
  added, removed or renamed directly in the folder, not when a file in it is rewritten or something
  in a subfolder changes. A process that takes over a folder from one that ends MUST mark it kept,
  or touch the folder itself more often than the grace period.
- A sweep SHOULD run at most once an hour per root: it touches `.swept` in the root and skips while
  that file's `mtime` is less than an hour old.
- **tidy**, when not a dry run, also removes `kept` folders (their process has ended).
- `running` and `young` folders are never removed.

## 3. Cache kinds and caps

A cache kind is a folder `<cache>/<kind>` whose name does not start with `.` and is not `spaces` in
any letter case (on a case-insensitive filesystem `Spaces` is the same folder).
Its entries are its direct children whose names do not start with `.`. An entry, file or folder, is
removed whole; nothing removes part of an entry.

### When an entry was used

The newest of: for a file entry, its `atime` and `mtime`; for a folder entry, its own `mtime`, every
subfolder's `mtime`, and every file's `atime` and `mtime` under it. (A folder's `atime` changes when
it is merely listed, so it is not counted.) A tool marks an entry used by setting its times, for
example `utimes(entry, now, now)` on the entry or a file in it.

### Policy

Each kind MAY have a policy:

| Field | Type | Meaning |
| --- | --- | --- |
| `capBytes` | integer ≥ 0 | the most bytes the kind may hold |
| `ttlMs` | integer ≥ 0 | entries not used for this long go, whatever the size |
| `keep` | boolean | nothing in the kind goes |

A kind without a policy is measured and reported, never trimmed. Policies live in the tool, not on
disk: the only on-disk policy is the `.kept` marker.

### Kept rules

Nothing in a kind goes when the kind folder holds `.kept` or its policy says `keep`. An entry never
goes when:

- `<kind>/.<entry>.kept` exists, or the entry is a folder that holds `.kept`;
- it was used less than the recent window ago (10 minutes in the reference; a tool MAY use longer).

### Cap semantics

1. Every entry's size and last use is measured. Kept entries count towards the kind's total.
2. If `ttlMs` is set, every entry not kept, not recent, and last used more than `ttlMs` ago goes.
3. If `capBytes` is set, entries not kept, not recent and not already going go in order of last use,
   oldest first (ties by name), until the total of what stays is at most `capBytes`.
4. If the total is still over the cap, the report says so (`held`), and nothing else goes.
5. Before removing an entry, a writer measures its last use again and checks the entry's and the
   kind's kept markers again. If it was used since it was measured, or either has been marked kept,
   it stays.

## 4. Spaces

A space is a folder for one piece of work: the clip being cut, the report being drafted. Tools and
agents use one instead of making folders in random places, and the list of spaces shows what is
being worked on.

### Where spaces live, and why there

Spaces live in **`<cache>/spaces/`**, not in `data`:

- What a tool writes into a space can be made again by running the tool again. That is what a cache
  is (XDG calls it "non-essential data"); `data` is for what cannot be made again and is never
  trimmed.
- Spaces are trimmed under a cap, the least lately used first, like every other cache kind. One
  model and one `tidy` cover both.
- A person's work in a space is protected by the kept rules below, not by where the space is. A
  finished result is copied out of its space; a space is not where finished work is kept.
- media-engine's spaces (#85) live in its work folder, which it maps to `cache`, so neither side
  has to move.

One caveat: in appstash's XDG fallback, `cache` is `~/.cache/<tool>`, which some system cleaners
empty without reading `space.json`. Work that must outlive that should be adopted from a folder
elsewhere (`adoptSpace`) or copied out.

### Folder name

```
<YYYY-MM-DD>_<name>
```

matching `^(\d{4}-\d{2}-\d{2})_([a-z0-9][a-z0-9-]*)$`. The date is the local date the space was
made. `name` is the caller's name lower-cased, every run of characters outside `[a-z0-9]` turned
into one `-`, leading and trailing `-` removed, cut to 60 characters (and trailing `-` removed
again); a name with nothing left is refused.

Asking for a space by name returns the **newest** folder with that name (the greatest folder name,
since it starts with the date), and makes `<today>_<name>` only when there is none.

### `space.json`

UTF-8 JSON, one object. All times are RFC 3339 strings in UTC; writers write whole seconds with an
explicit offset (`2026-01-02T03:04:05+00:00`), readers MUST accept any RFC 3339 form (`Z`, fractional
seconds).

| Field | Type | Meaning |
| --- | --- | --- |
| `version` | integer | format version, `1`. A record without it is version 1. A reader MUST NOT trim a space whose version it does not know. |
| `name` | string | the slugged name |
| `note` | string \| null | what the space is for |
| `created` | string (time) | when it was made |
| `last_used` | string (time) \| null | when a tool last used it. When missing or unparseable, the space folder's `mtime` is used. |
| `made_by` | object \| null | who made it: `command` (string \| null, as typed), `cwd` (string \| null), and when an agent ran it `agent` (string) and `session` (string). Other keys MAY be added. |
| `sources` | string[] | absolute paths outside the space that the tool read to make what is in it, sorted, no duplicates |
| `remake` | string[] | commands that wrote into the space, oldest first, no duplicates, at most 50 |
| `kept` | boolean | kept by hand |
| `adopted` | string \| null | for an adopted space, the absolute real path of the folder it names |
| `made` | object | the manifest: see below |

A writer MUST keep fields it does not know when it rewrites the record. A writer MUST replace the
file atomically (write a temp file in the same folder, then rename). A writer SHOULD hold the lock
while it reads, changes and writes the record: make the folder `.space.lock` in the space folder
(`mkdir` fails if it exists, so only one writer holds it), and remove it afterwards. A lock older
than 30 seconds is stale and MAY be removed. A writer that cannot get the lock in 10 seconds fails.

`made_by.agent` comes from `AI_AGENT`, or `claude-code` when `CLAUDECODE` is set; a tool MAY check
its own variable first. `made_by.session` comes from the first of `CLAUDE_SESSION_ID`,
`CLAUDE_CODE_SESSION_ID` and `CODEX_SESSION_ID` that is set.

### The `made` manifest

`made` maps each file the tool wrote into the space to the time the tool recorded it:

```json
"made": { "renders/clip.mp4": 1767323045.123456, "notes.txt": 1767323050.5 }
```

- Keys are paths relative to the space's working folder (the space folder, or the adopted folder),
  with `/` as the separator, never starting with `/` or `..`.
- Values are the file's `mtime` in seconds since the epoch (a float), read right after the tool
  finished writing it.

A file is the tool's while its `mtime` is at most the recorded value plus 1 millisecond. A file
that is not in `made`, or that changed later, is a person's.

### Adopted spaces

Adopting registers a folder that already exists somewhere else as a space, where it is. Its record
goes in a new `<cache>/spaces/<today>_<name>/space.json` with `adopted` set to the folder's real
path, `kept: true`, and `last_used` equal to `created`. Nothing is written into the adopted folder,
nothing in it is moved, and it is never removed. Adopting the same folder again returns the existing
space. A folder inside the spaces folder cannot be adopted. If a space with that name was already
made today, adopting under that name is refused.

### Kept rules

A space is **kept** (never trimmed) when, checked in this order:

1. its `space.json` exists but cannot be read or is not a JSON object, or its `version` is newer
   than the reader knows (such a record is also never rewritten);
2. it is adopted (`adopted` is set);
3. `kept` is `true`;
4. it holds a file that is a person's: walking its working folder, every non-folder whose name and
   folders do not start with `.` (and not the top-level `space.json`) is either in `made` with an
   `mtime` no later than recorded (+1 ms), or the space is kept. Names starting with `.` (a
   `.env`, everything under `.git/`) never keep a space: work kept only there needs `kept: true`;
5. a folder in it cannot be listed, a file in it cannot be looked at, or a folder in it is found to
   be a link when the walk goes into it (doubt keeps). Walkers never follow links.

A space that is not kept is **cache**. A space folder with no `space.json` at all is read as an empty
record: cache when it holds nothing, kept as soon as it holds a file (nothing is in its `made`).

A tool MAY keep more than these rules say (media-engine also keeps any space holding
`verdicts.jsonl`), and MUST NOT keep less.

### Cap semantics

- The spaces' total is the size of every space that is not adopted. Adopted spaces are listed but
  never count.
- With a cap, spaces go in order of last use, oldest first (ties by folder name), until the total
  is at most the cap. A space goes **whole** (its folder, record included), never in part.
- A space never goes when it is kept, or when it was used less than the recent window ago (one day).
- Without a cap, nothing goes.
- To remove a space, a writer takes its lock (`.space.lock`, without making the space folder if it
  is gone), reads its record again and checks the kept rules again. If it is kept now, or was used
  since it was chosen, it stays. Otherwise, still holding the lock, it renames the space folder to
  `.removing-<folder name>-<pid>` in the spaces folder, and only then removes that. A writer that
  kept or used the space either finished first, or finds the space gone; it MUST NOT make the folder
  again to write a record into it (except `space`, which then makes a new space).
- A `.removing-…-<pid>` folder whose process has ended is what an interrupted removal left, and any
  writer MAY remove it.

## 5. Tidy

`tidy` reports, for one tool:

- every scratch folder with its state and size, and which would go (`ended` and `kept`);
- every cache kind on disk (and every kind with a policy) with its size, policy and what would go;
- every space with its size, whether it is kept and why, and which would go;
- the bytes that would be freed.

It is a dry run unless asked otherwise. When not a dry run it sweeps (kept folders too), prunes each
kind with a policy, and prunes spaces to their cap, then reports what went.

## Differences from media-engine #85

The engine's scratch folders (#84) already follow section 2. These are the places where the engine
(#84 and the open #85) differs from this spec, so it can be aligned:

1. **Where spaces are.** The engine's cache is its work folder, `~/.constructive-media/work`, so its
   spaces are `~/.constructive-media/work/spaces/`. `appstash('constructive-media').cache` is
   `~/.constructive-media/cache`. Until the engine renames its work folder to `cache` (or exposes
   it), a JS tool that wants to see the engine's spaces passes
   `{ ...appstash('constructive-media'), cache: '<home>/.constructive-media/work' }`. The layout
   under it is the same.
2. **`version`.** This spec writes `"version": 1` in `space.json`; #85 writes no version. Both read a
   missing version as 1. The engine should start writing it.
3. **Which files keep a space.** This spec keeps a space for *any* file (not dot-named) that is not
   in `made` or changed after it was recorded. #85 applies that test only to `.conv` and `.reel`
   files, so a space holding, say, a hand-recorded `.wav` is trimmed by the engine but kept here.
   The engine's `settle` already records every file it writes into a space, so it can apply the
   test to every file, skipping names that start with `.` as this spec does (so `.DS_Store` never
   keeps a space). #85's extra rule, keeping any space with `verdicts.jsonl`, is stricter than
   this spec and is fine as it is.
4. **The lock.** This spec locks a record with a `.space.lock` folder (`mkdir`), because Node has no
   `flock` without a native module. #85 holds `flock` on a `.space.json.lock` file. The two do not
   see each other's locks; the engine should take the `.space.lock` folder as well (it may keep
   `flock`).
5. **Removing a space.** This spec removes a space under its lock and renames it to
   `.removing-<folder>-<pid>` before deleting it, so a concurrent keep is never lost. #85's `trim`
   rechecks the record and then calls `rmtree` without the lock. The engine should take the lock
   and rename first, and clear `.removing-…` folders of ended processes.
6. **Linked roots.** This spec refuses a scratch root that is a symbolic link (checked with
   `lstat`). #84's `_ready` uses `stat`, which follows a link and checks its target. The engine
   should check with `lstat`.
7. **Cache entries.** This spec trims whole entries (direct children of a kind folder) and honours
   `.kept` markers on kinds and entries. The engine's `tidy` trims single files anywhere under
   `proxies` and `frames`, after clearing the database rows that name them, and does not read
   `.kept` markers. The engine should at least honour the markers. Trimming whole entries is a
   policy choice for JS tools; the engine's per-file trimming is compatible as long as its entries
   are single files.
8. **Recent window and default caps** are policy, not format: the engine uses one day for cache
   files and a 20 GB cap; the reference uses 10 minutes for cache entries and no cap unless one is
   given. Both use one day for spaces.
9. **Legacy folders.** The engine also sweeps its old `stage-<pid>-…` folders in the system temp
   folder. That is the engine's own history and is not part of this spec.
