#!/usr/bin/env bash
#
# worktree-per-task :: UserPromptSubmit nudge
#
# Injects the worktree policy as context -- which is also what AUTHORIZES the
# EnterWorktree tool, since it only fires when the user or project instructions
# ask for a worktree. Without this, guard.sh would block edits and Claude would
# have no sanctioned way out.
#
# Stays SILENT unless the session is sitting in a primary checkout on the
# default branch, so it costs nothing once the session is inside a worktree.
#
# stdin: the UserPromptSubmit hook payload. stdout: nothing, or added context.

set -uo pipefail

quiet() { exit 0; }

payload=$(cat)
command -v jq >/dev/null 2>&1 || quiet

cwd=$(printf '%s' "$payload" | jq -r '.cwd // empty' 2>/dev/null)
[ -n "$cwd" ] || cwd=$PWD

# shellcheck source=lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

wt_detect "$cwd" || quiet
wt_guarded || quiet

# Built ahead of the heredoc so the trailing newline survives (a $(...) inside
# the heredoc would have it stripped, welding the list onto the next paragraph).
existing_block=""
existing=$(wt_existing)
if [ -n "$existing" ]; then
  existing_block="
Existing Claude worktrees -- if this prompt continues one of these, re-enter it
with EnterWorktree({path: ...}) instead of creating a duplicate:
$existing
"
fi

read -r -d '' context <<EOF || true
[worktree policy] ${WT_REPO} -- on "${WT_BRANCH}" (the default branch) in the primary checkout.

This project requires net-new work to happen in its own Claude worktree, so you are
authorized and expected to use the EnterWorktree tool here. If this prompt starts a
bug fix, a feature, or any independent task, call EnterWorktree BEFORE editing --
edits on "${WT_BRANCH}" in this checkout are blocked by a PreToolUse hook.

Name it "<type>-<slug>", type one of feat | fix | chore | docs | refactor | test
(e.g. "fix-parse-crash"). EnterWorktree branches off ${WT_BRANCH} and names the
branch worktree-<name>, so keep the name to hyphens (a "/" becomes "+").

Refresh the base before creating it -- EnterWorktree branches from
origin/${WT_BRANCH} and does NOT fetch, so without this you can start on a stale
${WT_BRANCH}. Best effort; if either step fails, say so in one line and carry on:
  git fetch --quiet origin
  git merge --ff-only origin/${WT_BRANCH}
${existing_block}
Read-only work -- questions, code reading, review -- needs no worktree.
EOF

jq -n --arg c "$context" '{
  hookSpecificOutput: {
    hookEventName: "UserPromptSubmit",
    additionalContext: $c
  }
}'
exit 0
