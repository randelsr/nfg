#!/usr/bin/env bash
#
# worktree-per-task :: PreToolUse guard (Edit | Write | NotebookEdit)
#
# Denies a file edit in either of two states that leave work unrecoverable:
#
#   1. It would land on the repository's default branch in the PRIMARY checkout
#      -> start the work in a Claude worktree instead.
#   2. It is inside a project-shaped directory with no git repository at all
#      -> ask the user to `git init` first. No repository is a bigger hole than
#         the wrong branch: there is no history to fall back on at all.
#
# Everything else is allowed through untouched.
#
# The check is keyed on the TARGET FILE's location, not the session cwd, so it
# stays correct when a session edits files outside the directory it started in.
#
# Allowed (exit 0, no output):
#   - no file path in the payload, or jq is unavailable
#   - outside a repository AND not a project (see lib.sh#wt_uninit_project,
#     which also exempts temp dirs, ~/.claude, ~/.config, and $HOME itself)
#   - the path is inside a linked worktree (i.e. already isolated)
#   - HEAD is detached, or is not the default branch
#   - a repository with no commits yet: the default branch ref does not exist,
#     so a project that was just `git init`ed is not immediately re-blocked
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

if ! wt_detect "$(dirname "$file")"; then
  # Not a git repository at all. Usually fine -- but an un-versioned *project*
  # has no branch, no history, and no undo, which is a bigger hole in "work
  # from a known state" than anything this hook guards against downstream.
  wt_uninit_project "$(dirname "$file")" || allow

  if [ -n "$agent_id" ]; then
    read -r -d '' reason <<EOF || true
Blocked: ${file} is inside a project that is not under version control.

${WT_PROJECT} looks like a project (found ${WT_PROJECT_MARKER}) but has no git
repository, so there is nothing to undo this edit with. Setting that up is the
main session's job, not a subagent's.

Stop editing and return what you have: the change you intended to make, the file
it belongs in, and why. Reads are unaffected.
EOF
  else
    read -r -d '' reason <<EOF || true
Blocked: ${file} is inside a project that is not under version control.

${WT_PROJECT} looks like a project (found ${WT_PROJECT_MARKER}) but has no git
repository -- no branch, no history, and no way to undo this edit.

Ask the user before doing anything. Propose running, in ${WT_PROJECT}:

  git init -b main
  git add -A
  git commit -m "initial commit"

Show them what would be staged first (git status --short in that directory), so
nothing unexpected -- secrets, build output, large binaries -- lands in the
first commit. Offer to add a .gitignore if the listing warrants one.

Do not run it without their agreement. If they decline, this directory can be
silenced permanently with:  touch ${WT_PROJECT}/.claude-allow-no-git

Once the repository exists this edit proceeds normally: a repository with no
commits yet is not guarded.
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
fi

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

  1. Refresh the base first. EnterWorktree branches from origin/${WT_BRANCH} and
     does NOT fetch, so skipping this can start your work on a stale ${WT_BRANCH}
     -- and the PR will show it. Best effort: if a step fails (offline, no
     remote, not a fast-forward), mention it in one line and carry on.
       git fetch --quiet origin
       git merge --ff-only origin/${WT_BRANCH}
  2. Call EnterWorktree({name: "<type>-<slug>"}), type one of
     feat | fix | chore | docs | refactor | test  -- e.g. "fix-parse-crash".
     The branch is named worktree-<name>, so keep the name to hyphens
     (a "/" in the name becomes "+").
  3. Redo this edit inside the worktree.

If the work you are continuing is already in this working tree (uncommitted), a
worktree would strand it -- it branches from a committed ref, never from your
working copy. Move the branch under your changes instead:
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
