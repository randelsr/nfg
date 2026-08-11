# 0004 — Hooks are registered in settings.json, not just copied

## Context

`nfg`'s whole model rests on the finding in
[0001](0001-loose-file-over-native-plugins.md): Claude Code enablement is **presence-of-file**, so
`enable` = copy, `disable` = remove. That holds for skills, agents, and commands.

It does **not** hold for hooks. A script sitting in `~/.claude/hooks/` is inert; Claude Code only runs
a hook that is named in a `settings.json` `hooks` block. There is no directory Claude Code scans for
hooks, and no presence-of-file equivalent. Adding a `hook` asset type therefore meant either finding a
way to keep the invariant, or accepting that one asset type breaks it.

## Decision

`nfg` writes `settings.json`. A hook asset is a directory (`catalog/hooks/<name>/`, manifest
`HOOK.md`) whose frontmatter declares its `events:` bindings. `enable` copies the directory **and**
merges those bindings into the target scope's `settings.json`; `disable` removes both halves.

Ownership is identified **by path**: an entry belongs to hook `<name>` when its command references
`<claudeDir>/hooks/<name>/`. Nothing is stamped into the entry to mark it as nfg's.

## Why

- There is no alternative that actually keeps the invariant. Registration has to happen somewhere.
- Path-based ownership needs no marker key. A custom field (`"__nfg": "<name>"`) would have ridden on
  Claude Code's settings validation staying permissive about unknown fields — a bet on someone else's
  schema that we would lose silently, at which point `disable` could no longer find what to remove.
- Deriving the hook directory from `installer.ts#targetPathFor` means ownership detection cannot drift
  away from where the files actually land.

## Alternatives rejected

- **A one-time dispatcher.** Register one stanza per event pointing at `hooks/dispatch.sh <Event>`,
  then let each hook be presence-of-file again by dropping a script into `hooks/<Event>.d/`. This
  genuinely preserves 0001 and writes `settings.json` exactly once. Rejected: it does not avoid
  writing `settings.json`, it only makes it rarer, and it buys that with a layer that must merge
  several hooks' JSON decisions (first block wins, concatenate context) — real semantics to get wrong,
  invisible in `claude --debug`, which would show the dispatcher rather than the hook that decided.
- **Ship hooks as a Claude Code plugin bundle.** Rejected for the same reason as 0001: all-or-nothing
  bundles, no per-asset granularity.

## How entries are written

In Claude Code's **exec form**: an absolute `command` plus an `args` vector (`[]` unless the manifest
declares one). Setting `args` at all is what selects exec form — Claude Code then spawns the script
directly with no shell, so a path containing a space, an apostrophe, `$`, or a backtick needs no
quoting and cannot be reinterpreted. Shell form would require hand-quoting the path, which is
precisely what the upstream docs point at exec form to avoid. Ownership matching tolerates the older
hand-quoted spelling, so an install predating this migrates cleanly instead of doubling up.

## Consequences

- `settings.json` is a file `nfg` writes but does not own, so every write: preserves unrelated keys
  verbatim, is atomic (tmp + rename), **carries the original file's mode onto the replacement**, backs
  the file up under `~/.config/nfg/backups/<stamp>/settings/` first, and refuses to touch a file it
  could not parse (a malformed `settings.json` disables *every* setting in it — overwriting one would
  destroy whatever the user had). The mode step matters because `env` is the documented home for API
  keys: a bare `rename()` silently widens a hardened `0600` file to the umask default.
- A `hooks` key that exists but isn't an object is a hard error, not something to merge into. Spreading
  a string would splay it into `{"0":"n","1":"o",…}` alongside real bindings.
- Removal prunes containers that empty out, so disabling the last hook deletes the `hooks` key
  entirely and leaves the file byte-identical to how it started.
- Enablement is no longer inferable from the filesystem alone, so `doctor` gained a hook-registration
  check: scripts installed but unregistered (a silently dead hook), registrations whose scripts are
  gone, and scripts missing the exec bit.
- `update`'s asset re-sync has to re-register too — a catalog change to a hook's `events:` changes
  bindings that live in `settings.json`, not in the copied files.
- Hooks load at session start, so both `enable` and `disable` say so: a new hook needs a restart, and a
  disabled one keeps running until the session ends.

## Links

- Implemented by `src/core/settings.ts`; wired into `src/core/service.ts` (`enableAsset`/`disableAsset`)
  and `src/core/selfupdate.ts` (`resyncAssets`).
- Manifest validation: `src/core/frontmatter.ts#parseHookEvents`.
- Extends [subsystems/install-engine.md](../subsystems/install-engine.md).
- Qualifies [0001-loose-file-over-native-plugins.md](0001-loose-file-over-native-plugins.md).
