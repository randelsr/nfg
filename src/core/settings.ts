import fs from 'node:fs';
import path from 'node:path';
import { backupsDir } from './paths.js';
import { targetPathFor } from './installer.js';
import type { HookEvent } from './frontmatter.js';

export type { HookEvent };

/**
 * Register/unregister hook assets in a `.claude/settings.json`.
 *
 * Hooks are the one asset type that is NOT presence-of-file: copying a script
 * into `.claude/hooks/` does nothing until `settings.json` names it. So `enable`
 * for a hook has a second half, and this module is it.
 *
 * Ownership is identified by PATH: an entry belongs to hook `<name>` when its
 * command references `<claudeDir>/hooks/<name>/`. No marker key is written into
 * the entry, because that would depend on Claude Code's settings validation
 * staying permissive about unknown fields.
 *
 * Every write preserves unrelated keys verbatim and is atomic (tmp + rename),
 * because a malformed settings.json silently disables *all* settings from that
 * file -- a half-written one is much worse than no change at all.
 */

interface HookCommandEntry {
  type?: string;
  command?: string;
  /** Present => Claude Code runs the hook in "exec form": `command` is spawned
   * directly with this argument vector and no shell is involved. */
  args?: string[];
  [key: string]: unknown;
}

interface HookMatcherGroup {
  matcher?: string;
  hooks?: HookCommandEntry[];
  [key: string]: unknown;
}

export interface Settings {
  hooks?: Record<string, HookMatcherGroup[]>;
  [key: string]: unknown;
}

export function settingsPath(claudeDir: string): string {
  return path.join(claudeDir, 'settings.json');
}

/** The directory a hook's files install into -- the same path `installer.ts`
 * copies to, so ownership detection can never drift from installation. */
export function hookDir(claudeDir: string, name: string): string {
  return targetPathFor('hook', name, claudeDir);
}

/**
 * Read `<claudeDir>/settings.json`. Returns `{}` when the file doesn't exist
 * (the common first-install case). Throws on malformed JSON rather than
 * silently starting from `{}` -- overwriting a file we failed to parse would
 * destroy whatever the user had in it.
 */
export function loadSettings(claudeDir: string): Settings {
  const file = settingsPath(claudeDir);
  if (!fs.existsSync(file)) return {};
  const raw = fs.readFileSync(file, 'utf8');
  if (raw.trim() === '') return {};
  try {
    return JSON.parse(raw) as Settings;
  } catch (err) {
    throw new Error(
      `Failed to parse ${file}: ${(err as Error).message}. ` +
        'Claude Code ignores every setting in a malformed settings.json, so nfg will not write over it -- fix the JSON and re-run.',
    );
  }
}

/** Atomically write settings.json (2-space + trailing newline, matching the
 * rest of nfg's JSON on disk). */
export function saveSettings(claudeDir: string, settings: Settings): void {
  const file = settingsPath(claudeDir);
  const tmp = `${file}.nfg-tmp`;
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.writeFileSync(tmp, `${JSON.stringify(settings, null, 2)}\n`, 'utf8');

  // Carry the original file's mode onto its replacement. settings.json can
  // hold credentials (`env` is the documented place for API keys), and a bare
  // rename() would silently widen a hardened 0600 file to whatever the umask
  // allows -- turning "nfg enabled a hook" into "nfg made your keys
  // world-readable". A file that doesn't exist yet keeps the default mode.
  try {
    fs.chmodSync(tmp, fs.statSync(file).mode & 0o777);
  } catch {
    // No existing file to inherit from.
  }

  fs.renameSync(tmp, file);
}

/**
 * Copy the current settings.json into
 * `~/.config/nfg/backups/<stamp>/settings/<sanitized-claude-dir>.json` before
 * it's mutated. Returns the backup path, or null when there was no file to back
 * up. The filename encodes the full `.claude` path so backing up the global and
 * a project scope under one stamp can't collide.
 */
export function backupSettings(claudeDir: string, stamp: string): string | null {
  const file = settingsPath(claudeDir);
  if (!fs.existsSync(file)) return null;
  const label = claudeDir.replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  const dest = path.join(backupsDir(), stamp, 'settings', `${label}.json`);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(file, dest);
  return dest;
}

/**
 * True when this entry's command points into `dir`. Uses `includes` rather
 * than `startsWith` so entries written by older nfg versions -- which quoted
 * the path for shell form -- are still recognized and can be cleaned up.
 */
function ownedBy(entry: HookCommandEntry, dir: string): boolean {
  if (typeof entry?.command !== 'string') return false;
  return entry.command.includes(`${dir}${path.sep}`);
}

/**
 * Refuse to write when settings.json's `hooks` key exists but isn't a plain
 * object. Spreading a string would splay it into `{"0":"n","1":"o",…}` and
 * merge real bindings alongside the wreckage; corrupting a file nfg doesn't
 * own is the one outcome this module exists to prevent. `null` is treated as
 * absent, which is what the callers already do.
 */
function assertHooksObject(settings: Settings, claudeDir: string): void {
  const hooks = settings.hooks;
  if (hooks === undefined || hooks === null) return;
  if (typeof hooks !== 'object' || Array.isArray(hooks)) {
    const found = Array.isArray(hooks) ? 'an array' : `a ${typeof hooks}`;
    throw new Error(
      `${settingsPath(claudeDir)} has a "hooks" key that is ${found}, not an object. ` +
        'nfg will not write over it -- fix the file and re-run.',
    );
  }
}

/**
 * Remove every entry owned by `dir` from `settings.hooks`, pruning containers
 * that end up empty: an emptied `hooks[]` drops its matcher group, an emptied
 * event drops its key, and an emptied `hooks` object is deleted outright (so
 * disabling the last hook leaves settings.json exactly as it started).
 *
 * Pure -- returns a new object and the event names it touched.
 */
export function stripHook(settings: Settings, dir: string): { settings: Settings; removed: string[] } {
  const next: Settings = { ...settings };
  const hooks = next.hooks;
  if (!hooks || typeof hooks !== 'object') return { settings: next, removed: [] };

  const removed: string[] = [];
  const nextHooks: Record<string, HookMatcherGroup[]> = {};

  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) {
      nextHooks[event] = groups;
      continue;
    }
    const keptGroups: HookMatcherGroup[] = [];
    for (const group of groups) {
      const entries = group?.hooks;
      if (!Array.isArray(entries)) {
        keptGroups.push(group);
        continue;
      }
      const kept = entries.filter((entry) => !ownedBy(entry, dir));
      if (kept.length === entries.length) {
        keptGroups.push(group);
        continue;
      }
      if (!removed.includes(event)) removed.push(event);
      if (kept.length > 0) keptGroups.push({ ...group, hooks: kept });
    }
    if (keptGroups.length > 0) nextHooks[event] = keptGroups;
  }

  if (Object.keys(nextHooks).length > 0) next.hooks = nextHooks;
  else delete next.hooks;

  return { settings: next, removed };
}

/**
 * Register hook `name`'s declared events, replacing any stanzas it already
 * owns first -- so re-enabling after a manifest change never leaves stale
 * bindings behind, and calling twice is a no-op.
 *
 * Each declared event gets its own matcher group rather than being merged into
 * an existing one; that keeps removal exact and Claude Code runs sibling groups
 * for the same event anyway.
 *
 * Entries are written in Claude Code's **exec form** -- an absolute `command`
 * plus an `args` vector. Setting `args` (even to `[]`) makes Claude Code spawn
 * the script directly with no shell, so a home directory containing a space,
 * an apostrophe, `$`, or a backtick needs no quoting and cannot be
 * reinterpreted. Shell form would require hand-quoting the path and is exactly
 * what the docs point at exec form to avoid.
 */
export function registerHook(claudeDir: string, name: string, events: HookEvent[], stamp?: string): string[] {
  const dir = hookDir(claudeDir, name);
  const loaded = loadSettings(claudeDir);
  assertHooksObject(loaded, claudeDir);
  const { settings } = stripHook(loaded, dir);
  const hooks = { ...(settings.hooks ?? {}) };

  for (const declared of events) {
    const script = path.join(dir, declared.command);
    const entry: HookCommandEntry = { type: 'command', command: script, args: declared.args ?? [] };
    if (typeof declared.timeout === 'number') entry.timeout = declared.timeout;

    const group: HookMatcherGroup = {};
    if (declared.matcher) group.matcher = declared.matcher;
    group.hooks = [entry];

    const existing = Array.isArray(hooks[declared.event]) ? hooks[declared.event]! : [];
    hooks[declared.event] = [...existing, group];
  }

  settings.hooks = hooks;

  // Genuinely idempotent: re-enabling an already-correct hook must not rewrite
  // settings.json (which would also spawn a pointless backup). Only the hooks
  // subtree is ever touched, so comparing it is enough.
  if (JSON.stringify(loaded.hooks) === JSON.stringify(settings.hooks)) {
    return events.map((e) => e.event);
  }

  if (stamp) backupSettings(claudeDir, stamp);
  saveSettings(claudeDir, settings);
  return events.map((e) => e.event);
}

/**
 * Remove every settings.json stanza owned by hook `name`. Returns the event
 * names that were actually touched (empty when nothing was registered), and
 * skips the write entirely when there was nothing to remove.
 */
export function unregisterHook(claudeDir: string, name: string, stamp?: string): string[] {
  if (!fs.existsSync(settingsPath(claudeDir))) return [];
  const dir = hookDir(claudeDir, name);
  const loaded = loadSettings(claudeDir);
  const { settings, removed } = stripHook(loaded, dir);
  if (removed.length === 0) return [];
  if (stamp) backupSettings(claudeDir, stamp);
  saveSettings(claudeDir, settings);
  return removed;
}

/** Event names currently registered for hook `name` -- used by `doctor` to
 * spot a hook whose ledger entry and settings.json have drifted apart. */
export function registeredEvents(claudeDir: string, name: string): string[] {
  if (!fs.existsSync(settingsPath(claudeDir))) return [];
  let settings: Settings;
  try {
    settings = loadSettings(claudeDir);
  } catch {
    return [];
  }
  const dir = hookDir(claudeDir, name);
  const events: string[] = [];
  for (const [event, groups] of Object.entries(settings.hooks ?? {})) {
    if (!Array.isArray(groups)) continue;
    for (const group of groups) {
      const entries = Array.isArray(group?.hooks) ? group.hooks : [];
      if (entries.some((entry) => ownedBy(entry, dir)) && !events.includes(event)) events.push(event);
    }
  }
  return events;
}
