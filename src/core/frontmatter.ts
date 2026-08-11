import matter from 'gray-matter';

export type AssetType = 'skill' | 'agent' | 'command' | 'hook';

/** Every installable asset type, in a stable order -- the single source for
 * the CLI's `<type>` argument validation and the dashboard's tab order. */
export const ASSET_TYPES: readonly AssetType[] = ['skill', 'agent', 'command', 'hook'];

export type FrontmatterData = Record<string, unknown>;

/**
 * One event binding declared in a hook's HOOK.md frontmatter. `command` is a
 * path relative to the hook's own directory; `core/settings.ts` makes it
 * absolute when it registers the hook in settings.json.
 *
 * `args` is the script's argument vector. It defaults to `[]`, which is what
 * puts the entry in Claude Code's shell-free exec form -- declare it only when
 * a hook actually takes arguments (e.g. one script serving several events).
 */
export interface HookEvent {
  event: string;
  command: string;
  args?: string[];
  matcher?: string;
  timeout?: number;
}

/**
 * Claude Code's settings.json hook event names. Declared here so a typo in a
 * HOOK.md is caught at catalog-scan time -- an unknown event name would
 * otherwise be written into settings.json and silently never fire.
 */
export const HOOK_EVENTS = [
  'PreToolUse',
  'PostToolUse',
  'PostToolUseFailure',
  'PostToolBatch',
  'Notification',
  'UserPromptSubmit',
  'UserPromptExpansion',
  'SessionStart',
  'SessionEnd',
  'Stop',
  'StopFailure',
  'SubagentStart',
  'SubagentStop',
  'PreCompact',
  'PostCompact',
  'PermissionRequest',
  'PermissionDenied',
  'Setup',
  'TeammateIdle',
  'TaskCreated',
  'TaskCompleted',
  'Elicitation',
  'ElicitationResult',
  'ConfigChange',
  'WorktreeCreate',
  'WorktreeRemove',
  'InstructionsLoaded',
  'CwdChanged',
  'FileChanged',
  'DirectoryAdded',
  'MessageDisplay',
] as const;

export interface ParsedAsset {
  data: FrontmatterData;
  content: string;
}

export interface ValidationResult {
  valid: boolean;
  errors: string[];
}

/** Required frontmatter fields per asset type. */
const REQUIRED_FIELDS: Record<AssetType, string[]> = {
  skill: ['name', 'description'],
  agent: ['name', 'description'],
  command: ['description'],
  hook: ['name', 'description', 'events'],
};

/**
 * Validate a hook's `events:` list and return the bindings it declares.
 *
 * `command` must stay inside the hook's own directory -- it is joined onto that
 * directory to build the absolute path written into settings.json, so an
 * absolute path or a `..` segment would let a catalog asset point the hook at
 * an arbitrary executable.
 */
export function parseHookEvents(value: unknown): { events: HookEvent[]; errors: string[] } {
  const errors: string[] = [];
  if (!Array.isArray(value) || value.length === 0) {
    return { events: [], errors: ['Hook frontmatter field "events" must be a non-empty list of event bindings'] };
  }

  const events: HookEvent[] = [];
  value.forEach((raw, i) => {
    const at = `events[${i}]`;
    if (typeof raw !== 'object' || raw === null) {
      errors.push(`${at} must be a mapping with "event" and "command"`);
      return;
    }
    const entry = raw as Record<string, unknown>;
    const { event, command, args, matcher, timeout } = entry;

    if (typeof event !== 'string' || !(HOOK_EVENTS as readonly string[]).includes(event)) {
      errors.push(`${at}.event "${String(event)}" is not a known Claude Code hook event`);
    }
    if (typeof command !== 'string' || command.trim() === '') {
      errors.push(`${at}.command is required and must be a path relative to the hook's directory`);
    } else if (command.startsWith('/') || command.split('/').includes('..')) {
      errors.push(`${at}.command "${command}" must stay inside the hook's own directory (no absolute paths, no "..")`);
    }
    if (args !== undefined && (!Array.isArray(args) || args.some((a) => typeof a !== 'string'))) {
      errors.push(`${at}.args must be a list of strings when present`);
    }
    if (matcher !== undefined && typeof matcher !== 'string') {
      errors.push(`${at}.matcher must be a string when present`);
    }
    if (timeout !== undefined && typeof timeout !== 'number') {
      errors.push(`${at}.timeout must be a number when present`);
    }

    if (typeof event !== 'string' || typeof command !== 'string') return;
    const parsed: HookEvent = { event, command };
    if (Array.isArray(args)) parsed.args = args as string[];
    if (typeof matcher === 'string') parsed.matcher = matcher;
    if (typeof timeout === 'number') parsed.timeout = timeout;
    events.push(parsed);
  });

  // All-or-nothing: a partially-valid events list is a catalog issue, never a
  // partial registration in settings.json.
  return { events: errors.length > 0 ? [] : events, errors };
}

/** Parse a Claude Code asset file (SKILL.md / agent .md / command .md) into
 * its YAML frontmatter data and body content. */
export function parseFrontmatter(raw: string): ParsedAsset {
  const { data, content } = matter(raw);
  return { data: data as FrontmatterData, content };
}

/** Serialize frontmatter data + body content back into a single file string. */
export function serializeFrontmatter(content: string, data: FrontmatterData): string {
  return matter.stringify(content, data);
}

/** Validate that an asset's frontmatter has the fields required for its type.
 * Hooks additionally have their `events:` bindings validated (see
 * `parseHookEvents`). */
export function validateFrontmatter(type: AssetType, data: FrontmatterData): ValidationResult {
  const errors: string[] = [];
  for (const field of REQUIRED_FIELDS[type]) {
    const value = data[field];
    const missing = value === undefined || value === null || (typeof value === 'string' && value.trim() === '');
    if (missing) {
      errors.push(`Missing required frontmatter field "${field}" for ${type}`);
    }
  }
  if (type === 'hook' && data.events !== undefined && data.events !== null) {
    errors.push(...parseHookEvents(data.events).errors);
  }
  return { valid: errors.length === 0, errors };
}
