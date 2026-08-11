import { serializeFrontmatter } from '../core/frontmatter.js';

/**
 * Scaffold for a new HOOK.md. Unlike the other templates, this one is only
 * half the scaffold: a hook whose `events:` name a script that doesn't exist
 * would fail at runtime with a bare "permission denied", so `add.ts` also drops
 * the matching `hook.sh` stub next to it (see `renderHookScript`).
 *
 * The scaffolded event is `PreToolUse` on `Bash` with an allow-everything body
 * -- the least surprising possible default, since a stub that silently blocked
 * tool calls until edited would be a trap.
 */
export function renderHookScript(name: string): string {
  return `#!/usr/bin/env bash
#
# ${name}
#
# Hook script. Claude Code pipes the event payload to stdin as JSON and reads
# any decision back from stdout as JSON. Exiting 0 with no output means "no
# opinion" -- which is what this stub does, so it is safe to install as-is.
#
# Payload fields vary by event; for PreToolUse you get at least:
#   .tool_name        e.g. "Bash", "Edit"
#   .tool_input       the tool's arguments
#   .cwd              the session's working directory
#
# To block a tool call, print a decision and still exit 0:
#
#   jq -n --arg r "why this was blocked" '{
#     hookSpecificOutput: {
#       hookEventName: "PreToolUse",
#       permissionDecision: "deny",
#       permissionDecisionReason: $r
#     }
#   }'
#
# To feed context back to Claude instead, use "additionalContext".

set -uo pipefail

payload=$(cat)

# TODO: inspect "$payload" and decide. Allowing everything for now.
exit 0
`;
}

/**
 * The HOOK.md manifest itself. `events` is required frontmatter (see
 * `parseHookEvents`), so the scaffold declares one real binding rather than an
 * empty list -- an empty one would fail validation the moment $EDITOR closes.
 */
export function renderHook(name: string, description: string): string {
  const body = `
Describe what this hook does, which events it binds to, and when it stays out
of the way. Anyone deciding whether to enable it reads this.

## Events

| Event | Matcher | Script |
|---|---|---|
| PreToolUse | Bash | \`hook.sh\` |

Bindings live in the \`events:\` frontmatter above. Each \`command\` is a path
relative to this directory, and nfg rewrites it to an absolute path when it
registers the hook in \`settings.json\`. Add more entries to bind more events;
\`matcher\` is optional and only meaningful for tool events.

## Notes

- \`nfg enable hook ${name}\` copies this directory into \`.claude/hooks/${name}/\`
  **and** registers the bindings in that scope's \`settings.json\`. Hooks are the
  one asset type that isn't purely presence-of-file.
- Every \`.sh\` here is made executable on install.
- Hooks are loaded at session start, so a newly enabled hook needs a restart.
- \`nfg disable hook ${name}\` removes both halves.
`;
  return serializeFrontmatter(body, {
    name,
    description,
    events: [{ event: 'PreToolUse', matcher: 'Bash', command: 'hook.sh' }],
  });
}
