# Wiki log

Newest first. One line per durable event: `## [YYYY-MM-DD] <op> | <title>`.

## [2026-08-11] experiment | EnterWorktree does not fetch; hook now refreshes the base
Established that `worktree.baseRef: fresh` uses `refs/remotes/origin/<default>` **as cached** and never
fetches. Method: rewound the local `origin/main` ref to an older commit (`git update-ref`) while the
real remote sat ahead, created a worktree, and got the stale commit as its base. In a PR-based workflow
that goes out of date every time a PR merges, so "branch off main" quietly means "branch off main as of
your last fetch". All three scripts now instruct a best-effort `git fetch --quiet origin` +
`git merge --ff-only origin/<default>` before `EnterWorktree`; failure (offline, no remote, non-FF) is
reported in one line and the worktree is created anyway.

Also corrected a recommendation that would have been a regression. `baseRef: "head"` was proposed as
"always branch off local" — wrong for a workflow with several branches in flight, since it bases a new
worktree on whatever branch the shell is on and drags that branch's unmerged commits into the next PR.
The setting was never changed (it remains unset → `fresh`), and `HOOK.md` now records why `head` is
deliberately not used. The earlier "3 unpushed commits stranded" observation was likewise a misread:
those commits were on a feature branch, and a new worktree correctly excludes them. The genuine defect
was only ever the missing fetch. Verified: 298/298 vitest, `tsc --noEmit` clean, live message inspected
against the installed hook.

## [2026-08-11] experiment | settled: EnterWorktree works in a repo with no origin
Closed the one open unknown from the review pass. `worktree.baseRef` defaults to `fresh`, documented as
branching from `origin/<default-branch>` — so a repository with no remote (exactly what the new
missing-repository failsafe creates) might have had no resolvable base, leaving the guard blocking with
only the escape-hatch marker as a way out. Method: put this repo into that state directly rather than
reasoning about it — `git remote remove origin` (which also drops the `refs/remotes/origin/*` refs),
confirmed `origin/main` was unresolvable, then called `EnterWorktree`.

Result: **it works, and falls back to `HEAD`.** The worktree came up on `worktree-chore-noremote-probe`
based at `34f9c2e` (the session's branch head), not at local `main` (`50dbd8b`) — so the fallback is
HEAD, not the local default branch. No error, no deadlock. Restored `origin`, re-fetched, re-set
`origin/HEAD`; no leftover worktrees or branches.

Two consequences. The hook needs no behavioral change: the guard only fires when `HEAD` *is* the default
branch, so a HEAD fallback lands on the same commit and the scripts' "branched off `<branch>`" wording
stays accurate in both cases. But `HOOK.md`'s flat claim that `EnterWorktree` "branches it off
`origin/<default-branch>`" was imprecise and is now corrected with the fallback recorded, and the
guard's uncommitted-work advice now says "branches from a committed ref" rather than "from the remote's
`<branch>`" — true regardless of whether a remote exists.

## [2026-08-11] update | worktree-per-task: failsafe for projects with no git repo
Closed the largest remaining hole in "always work from recoverable state": the guard allowed every
edit outside a git repository, so an un-versioned project had no branch, no history and no undo —
strictly worse than the wrong-branch case the hook already blocked. It now denies edits inside a
*project-shaped* directory with no repo and instructs Claude to ask the user before proposing
`git init -b main && git add -A && git commit -m "initial commit"`, showing `git status --short`
first so the initial commit can't quietly sweep up secrets or build output.

Scoped narrowly on purpose, because the blunt version is a trap: it fires only when an ancestor holds
a project marker (`package.json`, `pyproject.toml`, `Cargo.toml`, `go.mod`, `Makefile`, `tsconfig.json`,
…), and never in `$TMPDIR`/`/tmp`/`/var/tmp`/`/var/folders`, `~/.claude`, `~/.config`, `~/.cache`,
`~/.local`, or at `$HOME` itself — `git init` in a home directory is a footgun *and* would make this
hook treat all of `$HOME` as a repo on its default branch. Per-project opt-out:
`touch <project>/.claude-allow-no-git`. Subagents are told to hand the change back rather than stand up
a repository. What makes the whole thing non-deadlocking is that a repo with an unborn HEAD has no
default-branch ref, so `wt_guarded` bails and the just-initialized project is not immediately
re-blocked; that was previously accidental and is now pinned by a test.

Writing the tests surfaced that the fixtures had to live outside the system temp directory — the
failsafe exempts temp dirs by design, so `/tmp` fixtures were being waved through and every assertion
passed for the wrong reason (including the `$HOME` ones, which never reached the `$HOME` logic at all).
They now mkdtemp under `os.homedir()` and clean up after themselves. Verified: 296/296 vitest (was 284),
`tsc --noEmit` clean, and a live lifecycle run against the installed hook — un-versioned project denied,
post-`git init` allowed, post-first-commit back to the normal worktree policy.

## [2026-08-11] update | hook review pass: fixed 3 defects, closed 4 gaps
Peer review of the day-old hook work against the upstream hooks reference (`code.claude.com/docs/en/hooks`),
with each claim tested rather than asserted. Three real defects, all now fixed and covered:
(1) `saveSettings`' tmp+rename dropped the original file mode — a hardened `0600` `settings.json` came
back `0644`, and `env` is the documented home for API keys; it now carries the mode onto the
replacement. (2) A `hooks` key that existed but wasn't an object got spread into
`{"0":"n","1":"o",…}` merged with real bindings; now a hard error. (3) Registration used shell form
with a hand-quoted path, where the docs explicitly prescribe exec form (`args: []`) to "avoid shell
quoting entirely" — switched, with ownership matching still recognizing the old quoted spelling so
existing installs migrate rather than double up. `backupSettings` was suspected too but cleared:
`fs.copyFileSync` preserves mode.

Four gaps closed in the hook itself: the deny message now branches on `agent_id` (tool hooks *do* fire
inside subagents — confirmed in the docs — but most subagent types have no `EnterWorktree`, so they're
told to hand the change back instead of chasing a tool they don't have); it also now points at
`git switch -c` when the work is already uncommitted in the tree, since `EnterWorktree` branches from
the remote and would strand it. `session-start.sh` warns once per session when `jq` is missing (the
guard fails open, and silence read as protection), and adds `.claude/worktrees/` to `.git/info/exclude`
so the hook stops littering `git status` in every repo it pushes toward worktrees. That last one
surfaced a bug the test caught: `git check-ignore` on the bare directory reports "not ignored" whenever
it doesn't exist on disk yet — a trailing-slash rule only matches something git can see is a directory —
so the probe is a path *inside* it. `HOOK.md` now states plainly that Bash writes (`sed -i`, `cat >`)
bypass the guard entirely and that this is a workflow guard, not a security boundary.

Verified: 284/284 vitest (was 271), `tsc --noEmit` clean, and a live re-enable that migrated the real
`~/.claude/settings.json` from quoted shell form to exec form with `0600` intact. Still open and
untested: whether `EnterWorktree` can create a worktree in a repo with no `origin`, since
`worktree.baseRef` defaults to branching from `origin/<default>` while the guard also fires in
remote-less repos — needs a live session in one to settle.

## [2026-08-10] decision | added a `hook` asset type + the `worktree-per-task` hook
Added a fourth asset type. Hooks are the first one that isn't presence-of-file — a script in
`~/.claude/hooks/` is inert until `settings.json` names it — so `enable` gained a second half, captured
as [decisions/0004](decisions/0004-hooks-need-settings-registration.md). New `src/core/settings.ts`
(`registerHook`/`unregisterHook`, path-based ownership, atomic write, backup-first, refuses to touch an
unparseable file, prunes emptied containers); `'hook'` threaded through
`frontmatter`/`installer`/`catalog`/`service`/`ledger`/`selfupdate` + `add`/`doctor`/`list` and the TUI
tabs, with `ASSET_TYPES` centralized in `frontmatter.ts` to kill three duplicated type lists. `catalog.ts`'s
`scanSkills` generalized into one directory-asset scan parameterized by manifest filename. `doctor` gained
a hook-registration check (installed-but-unregistered, registered-but-missing, non-executable scripts);
`resyncAssets` re-registers so a catalog change to a hook's `events:` isn't stranded behind old stanzas.

First hook: `worktree-per-task` — a PreToolUse guard denying edits that would land on the default branch
in the primary checkout, plus UserPromptSubmit/SessionStart context that *authorizes* `EnterWorktree`
(the tool refuses to fire without instruction context asking for a worktree, so a guard-only hook would
have been a dead end). Escape hatch: `touch "$(git rev-parse --git-common-dir)/claude-allow-main"`.
Verified: 271/271 vitest (was 204; new `test/settings.test.ts` + `test/hooks/worktree-guard.test.ts`
drive the real scripts over real temp git repos), `tsc --noEmit` clean, and a live enable/disable
round-trip against the real `~/.claude/settings.json` that came back byte-identical.

One documented claim was wrong and got corrected by measurement rather than inference: `EnterWorktree`
does **not** use its `name` as the branch. Against Claude Code 2.1.227 it always prefixes, rewriting `/`
as `+` — `fix-parse-crash` → branch `worktree-fix-parse-crash`, `fix/parse-crash` →
`worktree-fix+parse-crash`. The hook's naming convention is therefore `<type>-<slug>`, not `<type>/<slug>`.

## [2026-07-28] update | resolved the `.plans/`-comment cleanup idea
Removed ~19 dangling code-comment citations of the swept `.plans/` docs (`phase_N_{description,completed}.md`,
old `.plans/overview.md` section references) across `src/` and `test/`, keeping each comment's substance.
One was user-facing, not a comment: `doctor`'s shadowing-conflict `fix:` message
(`src/commands/doctor.ts`) pointed at the deleted `overview.md section 3`; it now states the precedence
rule inline ("skills: global wins; agents: project wins"), matching `src/core/service.ts#precedenceWinner`
and already-documented in `concepts/scopes-and-enablement.md`'s Shadowing / precedence section (no
contradiction, no update needed there). `test/doctor.test.ts` asserts the new text. Verified:
`grep -rnE '\.plans/|phase_[0-9]_|overview\.md' src/ test/` → no hits; `npm test` → 197/197. Closes out
the "De-reference swept `.plans/` docs in `src/` comments" item, removed from `ideas.md`'s now-empty
Cleanup section. No architecture/design changed; `.plans/` (empty) and no wiki claims otherwise touched.

## [2026-07-28] update | primary machine set up: nfg on PATH + daily schedule
Ran `scripts/install.sh` in place on the primary machine: linked `nfg` (`~/.local/bin/nfg` →
`~/repos/nfg/bin/nfg.js`), built the bundle, and installed + loaded the daily launchd auto-update
agent (`com.nfg.update`, gui/501, logging to `~/.config/nfg/update.log`). `nfg doctor` is fully green.
Refreshed the now-stale "not on PATH" / "schedule not installed" claims in `overview.md` and
`subsystems/self-update-scheduler.md`; swapped the completed "put nfg on PATH" item in `ideas.md` for
the remaining `.plans/`-comment cleanup.

## [2026-07-28] decision-adjacent | created private GitHub remote randelsr/nfg
Created the private GitHub repo `randelsr/nfg` (via `gh repo create`), wired it as `origin`, and pushed
`main`. Updated `src/core/config.ts`'s default `repo` from the `OWNER/nfg` placeholder to `randelsr/nfg`
(overridable per-user in `~/.config/nfg/config.json`) so a fresh clone on another device resolves the
right repo — this is what makes cross-device `update`/`schedule`/`add`-push actually functional rather
than dormant. Verified: `doctor`'s clone/remote check is green, `nfg update --check` runs a real remote
comparison (up to date). Refreshed the now-stale "no remote / dormant" claims in `overview.md` +
`subsystems/self-update-scheduler.md`, and cleared the done item from `ideas.md`.

## [2026-07-28] update | catalog: removed the fabricated fixtures
Removed the two placeholder fixtures (`code-reviewer` agent, `changelog` command) that seeded the
catalog during Phase 1. The catalog now holds only real assets — 9 skills + 1 agent (`librarian`), no
commands currently. Tests stay green (197/197; they build their own temp fixtures, independent of the
real catalog). Refreshed the catalog tallies/examples in `overview.md`, `subsystems/catalog-and-add.md`,
and `concepts/catalog-vs-installed.md`, cleared the done item from `ideas.md`, and cleaned the
now-dangling fixture references in `src/templates/{agent,command}.ts` comments.

## [2026-07-28] update | catalog: adopted AoDM toolkit; orchestrate command → skill
Converted `orchestrate` from a legacy command (`~/.claude/commands/orchestrate.md`) to a skill
(`~/.claude/skills/orchestrate/SKILL.md`, `disable-model-invocation: true` to keep it user-invoked
only), removing the command form. Adopted 7 real skills + 1 agent from `~/.claude` into the catalog:
skills `orchestrate`, `create-project-ruleset`, `create-shared-ruleset`, `wiki-init`, `wiki-ingest`,
`wiki-ask`, `wiki-lint`; agent `librarian`. Catalog now holds 9 skills / 2 agents / 1 command (verified
via `nfg list` — scans cleanly). The two fabricated fixtures (`code-reviewer`, `changelog`) still
remain. Refreshed catalog tallies in `overview.md` + `subsystems/catalog-and-add.md`.

## [2026-07-28] update | current-state refresh: repo now under version control
Initial commit made (`9f0d056` on `main`, 77 files, tree clean). Refreshed the now-stale current-state:
`overview.md`'s "not yet committed / zero commits" bullet became "under version control", and the
completed "first git commit" item was removed from `ideas.md`. Other current-state facts unchanged
(still no remote, not on PATH, fabricated fixtures present).

## [2026-07-28] graduate | .plans/overview.md → wiki (master design spec)
Folded the durable content of the master design spec (`.plans/overview.md`) into the wiki, then removed
the file — completing the program's `.plans/` cleanup (`.plans/` is now empty). Its decisions were
already captured (decisions/0001–0003). Newly added to `concepts/scopes-and-enablement.md`, verified
against `src/core/{frontmatter,config}.ts`: the per-type asset frontmatter formats (incl. the "command
is a legacy Claude Code form — folded into skills but still supported" fact) and the `config.json`
schema (`repo`/`clonePath`/`updateCadence`/`editor`/`lastCheck`/`catalogRef`/`updateAvailable`). Added a
`wiki/overview.md → ../README.md` pointer for the full per-command flag reference. Deliberately not
carried over (process residue, re-derivable from code/subsystems): the phase map, the context7
verification notes, the full dependency list, and the repo tree.

## [2026-07-28] update | program-complete verification pass (phases 1-5)
Librarian pass at the phase 1-5 program boundary (no phase 6 queued). Re-verified every claim across
`overview.md`, all 3 decisions, all 4 subsystems, both concepts, and `ideas.md` directly against live
code and the `.plans/` roster: 197/197 vitest tests pass, `tsc --noEmit` clean, `dist/cli.js` esbuild
bundle present, zero git commits, no remote, `config.repo` still the `OWNER/nfg` placeholder, `nfg` not
on PATH, catalog holds exactly the 4 documented assets. No contradictions found; nothing needed
correcting. Filled in a few missing bidirectional cross-links: `concepts/catalog-vs-installed.md` now
links back to decisions 0001/0002; `ideas.md`'s Deferred section and the `install-engine` /
`catalog-and-add` / `self-update-scheduler` subsystems' Open threads now cross-reference each other for
the import-existing-asset, external-catalog-sources, and non-macOS-scheduler items. `.plans/` left
untouched — its sweep is the orchestrator's job, not this pass's.

## [2026-07-28] init | wiki scaffold
Stood up `wiki/` at the completion of the 5-phase nfg implementation program. Created `WIKI.md`
(schema), `overview.md` (with Current state), `index.md`, this log, three decisions
(loose-file-over-plugins, single-monorepo-catalog, node-git-esbuild-runtime), four subsystems
(install-engine, dashboard, self-update-scheduler, catalog-and-add), two concepts
(catalog-vs-installed, scopes-and-enablement), and empty `experiments/` + `ideas.md`. All claims
verified against `src/` and `.plans/overview.md`. Precursor to the librarian's program-complete capture.
