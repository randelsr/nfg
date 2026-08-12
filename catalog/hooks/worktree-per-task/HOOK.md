---
name: worktree-per-task
description: Starts net-new work -- a bug fix, a feature, or any independent task -- in its own Claude worktree branched off the default branch, and blocks edits that would otherwise land on the default branch in the primary checkout.
events:
  - event: PreToolUse
    matcher: Edit|Write|NotebookEdit
    command: guard.sh
  - event: UserPromptSubmit
    command: nudge.sh
  - event: SessionStart
    command: session-start.sh
---

# worktree-per-task

Keeps the primary checkout's default branch clean by making every net-new task
run in its own Claude worktree.

## How it works

Claude Code's `EnterWorktree` tool already does the real work: it creates a
worktree under `.claude/worktrees/<name>`, branches it, and switches the
session's working directory into it. This hook does two things around that tool.

### Where the base comes from

Governed by the `worktree.baseRef` setting, left at its default of `fresh` —
`origin/<default-branch>`. Two behaviors matter, both verified against Claude
Code 2.1.227:

**It does not fetch.** Rewinding the cached `refs/remotes/origin/main` to an
older commit while the real remote sat ahead produced a worktree based on the
*stale* ref. So `origin/main` is only as current as your last `git fetch` —
which, in a PR-based workflow, goes out of date every time a PR merges. This is
why all three scripts tell Claude to refresh the base before creating a
worktree:

```sh
git fetch --quiet origin
git merge --ff-only origin/<default-branch>
```

Best effort, both of them: offline, no remote, or a non-fast-forward local
branch just means the step is skipped and the worktree is created anyway.

**With no remote it falls back to `HEAD`** (verified by removing `origin` and
creating a worktree — it based off the session's `HEAD`, not the local default
branch, and did not error). That matters because the missing-repository
failsafe below creates exactly such repositories. It is also why the guard's
"branched off `<branch>`" wording is accurate either way: the guard only fires
when `HEAD` *is* the default branch, so the fallback lands on the same commit.

`baseRef: "head"` is deliberately **not** used. With several branches in flight,
it would base a new worktree on whatever branch the shell happens to be on,
dragging that branch's unmerged commits into the next PR.

**It authorizes it.** `EnterWorktree` deliberately refuses to fire unless the
user asks for a worktree or project instructions call for one. `nudge.sh`
(UserPromptSubmit) and `session-start.sh` (SessionStart) inject exactly that
instruction as context — which is why this hook cannot be guard-only. Both stay
completely silent unless the session is sitting in a primary checkout on the
default branch, so they cost nothing once you are inside a worktree.

**It enforces it.** `guard.sh` (PreToolUse on `Edit|Write|NotebookEdit`) denies
any edit whose target file would land on the default branch in the primary
checkout, and returns the instruction for getting out of that state.

The guard keys on the **target file's** location rather than the session's
working directory, so it stays correct when a session edits files outside the
directory it started in.

## The missing-repository failsafe

A worktree policy is pointless if the project isn't under version control at
all — no branch, no history, nothing to undo an edit with. So the guard also
denies an edit inside a **project-shaped directory that has no git repository**,
and tells Claude to *ask you first* before proposing:

```sh
git init -b main
git add -A
git commit -m "initial commit"
```

Claude is instructed to show you `git status --short` before staging, so
nothing unexpected — secrets, build output, large binaries — ends up in the
first commit, and never to run it without your agreement.

"Project-shaped" means the nearest ancestor holds one of: `package.json`,
`pyproject.toml`, `setup.py`, `Cargo.toml`, `go.mod`, `pom.xml`,
`build.gradle[.kts]`, `Gemfile`, `composer.json`, `CMakeLists.txt`, `Makefile`,
`tsconfig.json`, `requirements.txt`.

It stays silent — deliberately — for everything else:

- **temp areas**: `$TMPDIR`, `/tmp`, `/var/tmp`, macOS `/var/folders`
- **config, not code**: `~/.claude`, `~/.config`, `~/.cache`, `~/.local`
- **`$HOME` itself**, always. `git init` in a home directory is a well-known
  footgun, and it would make this very hook treat all of `$HOME` as a repo
  sitting on its default branch.
- any directory with no project marker — a lone `notes.md` is not a project,
  and nagging about it is how a guard gets switched off entirely

Opt out per project with `touch <project>/.claude-allow-no-git`.

A repository that exists but has **no commits yet** is never guarded: its
default branch ref doesn't exist, so `wt_guarded` bails. That's what keeps the
failsafe from deadlocking — `git init` would otherwise drop you straight onto
the default branch, which is the other thing this guard blocks.

## When it does nothing

An edit is allowed straight through when any of these hold:

- the payload carries no file path, or `jq` is not installed
- the path is outside a git repository **and** not an un-versioned project
  (see the failsafe above for exactly what that exempts)
- the path is inside a linked worktree — the work is already isolated
- `HEAD` is detached, or is on any branch other than the default one
- the repository has no commits yet
- the escape-hatch marker is present (below)

Read-only work — questions, code reading, review — never trips the guard,
because the guard only ever sees edit tools.

## What it does not cover

**This is a workflow guard, not a security boundary.** It is trivially
bypassed, by design and by accident:

- **`Bash` writes go straight through.** The matcher is
  `Edit|Write|NotebookEdit`, so `sed -i`, `cat > file`, and `python -c
  "open(...).write(...)"` all land on the default branch unguarded. Covering
  `Bash` would mean parsing arbitrary shell to guess whether it writes — high
  false-positive rate for a guard whose whole job is to stay out of the way.
- **No `jq`, no guard.** It fails open rather than bricking your editing.
  `session-start.sh` warns once per session when this is the case.
- **A determined agent can just remove the marker file** or switch branches.

The point is to make the *default* path correct, not to make the wrong path
impossible. If you need enforcement, use the permission system.

## Subagents

Tool hooks fire inside subagents too, and the payload identifies them with
`agent_id`. The guard uses that to change its answer: a subagent is **not**
told to call `EnterWorktree` — most subagent types don't have that tool, and
one that did would strand the parent session outside the worktree it made.
Instead it is told to stop and hand its intended change back to whoever
dispatched it. The same applies to the missing-repository failsafe: a subagent
is never told to run `git init` — standing up a repository is the main
session's call, made with you.

## Continuing uncommitted work

`EnterWorktree` branches from the remote's default branch, not from your
working copy — so if the work you are continuing is uncommitted in the primary
checkout, a worktree would strand it. The guard says so in its denial message
and points at `git switch -c <type>-<slug>`, which carries the working tree
onto a branch and satisfies the same policy.

## Branch naming

Worktrees are named `<type>-<slug>`, with type one of
`feat | fix | chore | docs | refactor | test`.

`EnterWorktree` does not use the name as the branch directly — it always
prefixes it, and rewrites `/` as `+`. Verified against Claude Code 2.1.227:

| `EnterWorktree` name | worktree directory | branch |
|---|---|---|
| `fix-parse-crash` | `.claude/worktrees/fix-parse-crash` | `worktree-fix-parse-crash` |
| `fix/parse-crash` | `.claude/worktrees/fix+parse-crash` | `worktree-fix+parse-crash` |

Hence the hyphen: a slash buys nothing and leaves a `+` in both the branch and
the directory name.

## Escape hatch

To work directly on the default branch in one clone:

```sh
touch "$(git rev-parse --git-common-dir)/claude-allow-main"
```

The marker lives inside `.git/`, so it is per-clone and never committed. Delete
it to re-arm the guard. The denial message prints the exact path.

## Default branch detection

`refs/remotes/origin/HEAD` first, then a local `main`, then a local `master`. A
repository where none of those resolve is left unguarded.

## Housekeeping

`session-start.sh` adds `.claude/worktrees/` to this clone's
`.git/info/exclude` when no existing rule already covers it. That file is
per-clone and never committed, so nobody else's checkout changes. Without it,
a hook that pushes you toward worktrees would leave a permanently dirty `git
status` in every repo you open. It is idempotent and never fails the hook.

## Files

| File | Role |
|---|---|
| `guard.sh` | PreToolUse — denies edits on the default branch in the primary checkout |
| `nudge.sh` | UserPromptSubmit — injects the policy while it is relevant |
| `session-start.sh` | SessionStart — orientation, worktree list, `jq` warning, exclude rule |
| `lib.sh` | shared git-state detection, sourced by all three |

All four install executable, and nfg registers them in **exec form**
(`command` + `args`), so Claude Code spawns them directly with no shell — paths
containing spaces or shell metacharacters need no quoting.
