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

# Files that mean "this directory is a project", not a scratch area. Used only
# to decide whether a MISSING git repository is worth interrupting over.
WT_PROJECT_MARKERS='package.json pyproject.toml setup.py Cargo.toml go.mod pom.xml build.gradle build.gradle.kts Gemfile composer.json CMakeLists.txt Makefile tsconfig.json requirements.txt'

# Per-project opt-out for the missing-repository failsafe. Lives at the project
# root because there is no .git to hide it in.
WT_NO_GIT_MARKER='.claude-allow-no-git'

# Find the nearest ancestor of $1 that looks like an un-versioned project, and
# set WT_PROJECT / WT_PROJECT_MARKER. Returns 1 when there is nothing worth
# interrupting over -- which is the common case and must stay cheap and quiet.
#
# Only meaningful when wt_detect has already FAILED: git searches upward for a
# repository, so if it found none for this path, no ancestor is a repository
# either.
#
# Deliberately silent for:
#   - temp areas (TMPDIR, /tmp, /var/tmp, macOS /var/folders) -- scratch files
#   - ~/.claude, ~/.config, ~/.cache, ~/.local -- config, not project work
#   - $HOME itself -- `git init` in a home directory is a well-known footgun,
#     and it would make this very hook treat all of $HOME as a repo on main
#   - directories with no project marker at all -- a lone notes.md is not a
#     project, and nagging about it is how a guard gets turned off
wt_uninit_project() {
  local dir=$1 parent home marker
  home=${HOME:-/nonexistent}

  while [ ! -d "$dir" ]; do
    parent=$(dirname "$dir")
    [ "$parent" != "$dir" ] || return 1
    dir=$parent
  done
  dir=$(cd "$dir" 2>/dev/null && pwd) || return 1

  case "$dir/" in
    "$home"/.claude/* | "$home"/.config/* | "$home"/.cache/* | "$home"/.local/*) return 1 ;;
    /tmp/* | /var/tmp/* | /var/folders/* | /private/var/folders/*) return 1 ;;
  esac
  if [ -n "${TMPDIR:-}" ]; then
    case "$dir/" in "${TMPDIR%/}"/*) return 1 ;; esac
  fi

  while :; do
    [ "$dir" = "$home" ] && return 1
    [ "$dir" = "/" ] && return 1
    [ -e "$dir/$WT_NO_GIT_MARKER" ] && return 1
    for marker in $WT_PROJECT_MARKERS; do
      if [ -e "$dir/$marker" ]; then
        WT_PROJECT=$dir
        WT_PROJECT_MARKER=$marker
        return 0
      fi
    done
    parent=$(dirname "$dir")
    [ "$parent" != "$dir" ] || return 1
    dir=$parent
  done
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
