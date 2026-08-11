#!/usr/bin/env bash
#
# worktree-per-task :: shared git-state detection
#
# Sourced by guard.sh / nudge.sh / session-start.sh, which nfg always installs
# together as one directory. No script here is useful on its own.

# Populate WT_* for the repository containing $1, walking up to the nearest
# directory that exists first (a Write may target a path that does not exist
# yet). Returns 1 when $1 is not inside a git repository, in which case no
# WT_* variable should be read.
#
#   WT_TOPLEVEL  working-tree root
#   WT_REPO      basename of WT_TOPLEVEL
#   WT_COMMON    absolute path of the shared git dir (the primary .git)
#   WT_PRIMARY   1 in the primary checkout, 0 in a linked worktree
#   WT_BRANCH    current branch, empty when HEAD is detached
#   WT_DEFAULT   default branch, empty when it cannot be determined
wt_detect() {
  local dir parent gitdir
  dir=$1

  while [ ! -d "$dir" ]; do
    parent=$(dirname "$dir")
    [ "$parent" != "$dir" ] || return 1
    dir=$parent
  done

  git -C "$dir" rev-parse --git-dir >/dev/null 2>&1 || return 1

  gitdir=$(git -C "$dir" rev-parse --absolute-git-dir 2>/dev/null) || return 1
  WT_COMMON=$(git -C "$dir" rev-parse --git-common-dir 2>/dev/null) || return 1
  # --git-common-dir may come back relative to the queried directory.
  # Absolutize it without `rev-parse --path-format` (git >= 2.31 only).
  case "$WT_COMMON" in
    /*) ;;
    *) WT_COMMON=$(cd "$dir" && cd "$WT_COMMON" 2>/dev/null && pwd) || return 1 ;;
  esac

  # A linked worktree's git dir is <common>/worktrees/<name>; the primary
  # checkout's git dir IS the common dir.
  if [ "$gitdir" = "$WT_COMMON" ]; then WT_PRIMARY=1; else WT_PRIMARY=0; fi

  WT_TOPLEVEL=$(git -C "$dir" rev-parse --show-toplevel 2>/dev/null) || return 1
  WT_REPO=$(basename "$WT_TOPLEVEL")

  WT_BRANCH=$(git -C "$dir" symbolic-ref --short HEAD 2>/dev/null) || WT_BRANCH=""

  WT_DEFAULT=$(git -C "$dir" symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null)
  WT_DEFAULT=${WT_DEFAULT#origin/}
  if [ -z "$WT_DEFAULT" ]; then
    if git -C "$dir" show-ref --verify --quiet refs/heads/main; then
      WT_DEFAULT=main
    elif git -C "$dir" show-ref --verify --quiet refs/heads/master; then
      WT_DEFAULT=master
    fi
  fi

  return 0
}

# True when the policy applies: primary checkout, sitting on the default
# branch, and the per-clone escape hatch is absent. Requires wt_detect first.
wt_guarded() {
  [ "${WT_PRIMARY:-0}" = "1" ] || return 1
  [ -n "${WT_DEFAULT:-}" ] || return 1
  [ "${WT_BRANCH:-}" = "$WT_DEFAULT" ] || return 1
  [ -f "${WT_COMMON}/claude-allow-main" ] && return 1
  return 0
}

# Keep `.claude/worktrees/` out of `git status`. This hook actively pushes work
# into worktrees, and the directory belongs to Claude Code rather than to the
# project, so it cleans up the litter it causes rather than leaving every repo
# permanently dirty. `.git/info/exclude` is per-clone and never committed, so
# nobody else's checkout is affected. Idempotent, and a no-op when the path is
# already ignored by any rule. Requires wt_detect first; never fails the hook.
wt_exclude_worktrees() {
  local rule='.claude/worktrees/' info="${WT_COMMON}/info"
  # Probe a path *inside* the directory. Asking about `.claude/worktrees`
  # itself reports "not ignored" whenever the directory doesn't exist on disk
  # yet -- a trailing-slash rule only matches something git can see is a
  # directory -- which is exactly the state this runs in on a fresh clone.
  git -C "$WT_TOPLEVEL" check-ignore -q '.claude/worktrees/probe' 2>/dev/null && return 0
  [ -d "$info" ] || mkdir -p "$info" 2>/dev/null || return 0
  grep -qxF "$rule" "$info/exclude" 2>/dev/null && return 0
  printf '%s\n' "$rule" >>"$info/exclude" 2>/dev/null || return 0
}

# Print the repo's existing Claude worktrees, one "  - <branch> -> <path>" per
# line. Silent when there are none. Requires wt_detect first.
wt_existing() {
  local path branch
  git -C "$WT_TOPLEVEL" worktree list --porcelain 2>/dev/null |
    while IFS= read -r line; do
      case "$line" in
        "worktree "*) path=${line#worktree } ;;
        "branch "*)
          branch=${line#branch refs/heads/}
          case "$path" in
            */.claude/worktrees/*) printf '  - %s -> %s\n' "$branch" "$path" ;;
          esac
          ;;
      esac
    done
}
