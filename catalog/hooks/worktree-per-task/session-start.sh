#!/usr/bin/env bash
#
# worktree-per-task :: SessionStart orientation
#
# One-shot version of the nudge, plus the list of worktrees already on disk, so
# a session that is resuming existing work re-enters that worktree instead of
# forking a duplicate one for the same task.
#
# Stays SILENT unless the session starts in a primary checkout on the default
# branch.
#
# stdin: the SessionStart hook payload. stdout: nothing, or added context.

set -uo pipefail

quiet() { exit 0; }

payload=$(cat)

# The guard fails open without jq, which is the right call for a workflow hook
# -- but a silent no-op would leave you believing you were protected. This is
# the one place to say so: SessionStart fires once, where a warning from the
# per-edit guard would repeat on every single edit.
if ! command -v jq >/dev/null 2>&1; then
  printf '%s\n' '{"systemMessage":"worktree-per-task: jq is not installed, so the worktree guard is INACTIVE -- edits on the default branch will not be blocked. Install jq to re-arm it."}'
  exit 0
fi

cwd=$(printf '%s' "$payload" | jq -r '.cwd // empty' 2>/dev/null)
[ -n "$cwd" ] || cwd=$PWD

# shellcheck source=lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

wt_detect "$cwd" || quiet
# Runs on any branch, not just the guarded one -- worktrees outlive the branch
# that created them.
wt_exclude_worktrees
wt_guarded || quiet

# Built ahead of the heredoc so the trailing newline survives (a $(...) inside
# the heredoc would have it stripped, welding the list onto the next paragraph).
existing=$(wt_existing)
if [ -n "$existing" ]; then
  existing_block="Worktrees already on disk. If this session continues one of these, re-enter it
with EnterWorktree({path: ...}) rather than starting a new one:
$existing
"
else
  existing_block="No Claude worktrees exist for this repo yet.
"
fi

read -r -d '' context <<EOF || true
[worktree policy] ${WT_REPO} -- session started on "${WT_BRANCH}" (the default branch)
in the primary checkout at ${WT_TOPLEVEL}.

Net-new work in this project happens in its own Claude worktree branched off
"${WT_BRANCH}". You are authorized and expected to use the EnterWorktree tool here.
Edits to files on "${WT_BRANCH}" in this checkout are blocked by a PreToolUse hook, so
call EnterWorktree({name: "<type>-<slug>"}) before making changes -- type one of
feat | fix | chore | docs | refactor | test. The branch is named worktree-<name>,
so keep the name to hyphens (a "/" becomes "+").

Refresh the base first, best effort -- EnterWorktree branches from
origin/${WT_BRANCH} and does NOT fetch, so this is what keeps new work off a
stale ${WT_BRANCH}:
  git fetch --quiet origin
  git merge --ff-only origin/${WT_BRANCH}

${existing_block}
Read-only work -- questions, code reading, review -- needs no worktree.
EOF

jq -n --arg c "$context" '{
  hookSpecificOutput: {
    hookEventName: "SessionStart",
    additionalContext: $c
  }
}'
exit 0
