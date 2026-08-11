#!/usr/bin/env bash
#
# worktree-per-task :: PreToolUse guard (Edit | Write | NotebookEdit)
#
# Denies a file edit when it would land on the repository's default branch in
# the PRIMARY checkout, and tells Claude to start the work in a Claude worktree
# instead. Everything else is allowed through untouched.
#
# The check is keyed on the TARGET FILE's repository, not the session cwd, so it
# stays correct when a session edits files outside the directory it started in.
#
# Allowed (exit 0, no output):
#   - no file path in the payload, or jq is unavailable
#   - the path is not inside a git repository
#   - the path is inside a linked worktree (i.e. already isolated)
#   - HEAD is detached, or is not the default branch
#   - the escape-hatch marker <git-common-dir>/claude-allow-main exists
#
# stdin: the PreToolUse hook payload. stdout: nothing, or a deny decision.

set -uo pipefail

allow() { exit 0; }

payload=$(cat)
command -v jq >/dev/null 2>&1 || allow

# NotebookEdit carries notebook_path rather than file_path.
file=$(printf '%s' "$payload" | jq -r '.tool_input.file_path // .tool_input.notebook_path // empty' 2>/dev/null)
[ -n "$file" ] || allow

# Tool events fire inside subagents too, and the payload identifies them. That
# matters because most subagent types have no EnterWorktree tool -- telling one
# to "call EnterWorktree" is an instruction it cannot follow, so it gets a
# different way out (below).
agent_id=$(printf '%s' "$payload" | jq -r '.agent_id // empty' 2>/dev/null)

# shellcheck source=lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

wt_detect "$(dirname "$file")" || allow
wt_guarded || allow

# Built ahead of the heredoc so the trailing newline survives (a $(...) inside
# the heredoc would have it stripped, welding the list onto the next paragraph).
existing_block=""
existing=$(wt_existing)
if [ -n "$existing" ]; then
  existing_block="
Existing Claude worktrees -- re-enter one with EnterWorktree({path: ...})
rather than creating a duplicate, if this task belongs to it:
$existing
"
fi

if [ -n "$agent_id" ]; then
  # A subagent. Do not send it after EnterWorktree: most agent types don't have
  # that tool, and the ones that do would strand the parent session outside the
  # worktree they created. Hand the decision back up instead.
  read -r -d '' reason <<EOF || true
Blocked: this edit would land on "${WT_BRANCH}" in the primary checkout of ${WT_REPO} (${file}).

This project requires changes to happen in a Claude worktree, and creating one is
the main session's job -- not a subagent's. Do not try to work around this.

Stop editing and return what you have: the change you intended to make, the file
it belongs in, and why. Whoever dispatched you can create the worktree and apply
it there.

If your task was only to read or analyze, carry on -- nothing here blocks reads.
EOF
else
  read -r -d '' reason <<EOF || true
Blocked: this edit would land on "${WT_BRANCH}" in the primary checkout of ${WT_REPO} (${file}).

Net-new work -- a bug fix, a feature, or any independent task -- starts in its own
Claude worktree branched off ${WT_BRANCH}. You are authorized and expected to use the
EnterWorktree tool here; this repository's policy requires it.

  1. Call EnterWorktree({name: "<type>-<slug>"}), type one of
     feat | fix | chore | docs | refactor | test  -- e.g. "fix-parse-crash".
     The branch is named worktree-<name>, so keep the name to hyphens
     (a "/" in the name becomes "+").
  2. Redo this edit inside the worktree.

If the work you are continuing is already in this working tree (uncommitted), a
worktree would strand it -- it branches from the remote's ${WT_BRANCH}, not from
your working copy. Move the branch under your changes instead:
git switch -c <type>-<slug>
${existing_block}
If this change genuinely belongs on ${WT_BRANCH} in this checkout, the user can
release the guard for this clone with:  touch ${WT_COMMON}/claude-allow-main
EOF
fi

jq -n --arg r "$reason" '{
  hookSpecificOutput: {
    hookEventName: "PreToolUse",
    permissionDecision: "deny",
    permissionDecisionReason: $r
  }
}'
exit 0
