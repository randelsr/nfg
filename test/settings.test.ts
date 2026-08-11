import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  backupSettings,
  hookDir,
  loadSettings,
  registerHook,
  registeredEvents,
  saveSettings,
  settingsPath,
  stripHook,
  unregisterHook,
} from '../src/core/settings.js';
import type { HookEvent } from '../src/core/frontmatter.js';
import { backupsDir, globalClaudeDir } from '../src/core/paths.js';
import { setupSandbox, type Sandbox } from './helpers/fixtures.js';

/**
 * settings.json is the one file nfg writes that it does not own -- everything
 * here is about not damaging it: unrelated keys survive, a malformed file is
 * never overwritten, and disabling the last hook leaves no residue behind.
 */
describe('settings', () => {
  let sandbox: Sandbox;
  let claudeDir: string;

  const EVENTS: HookEvent[] = [
    { event: 'PreToolUse', matcher: 'Edit|Write', command: 'guard.sh' },
    { event: 'SessionStart', command: 'hello.sh' },
  ];

  beforeEach(() => {
    sandbox = setupSandbox();
    claudeDir = globalClaudeDir();
    fs.mkdirSync(claudeDir, { recursive: true });
  });

  afterEach(() => {
    sandbox.restore();
  });

  const read = () => JSON.parse(fs.readFileSync(settingsPath(claudeDir), 'utf8'));

  describe('loadSettings', () => {
    it('returns {} when settings.json does not exist', () => {
      expect(loadSettings(claudeDir)).toEqual({});
    });

    it('returns {} for an empty file rather than throwing', () => {
      fs.writeFileSync(settingsPath(claudeDir), '   \n');
      expect(loadSettings(claudeDir)).toEqual({});
    });

    it('throws on malformed JSON instead of starting from a blank slate', () => {
      fs.writeFileSync(settingsPath(claudeDir), '{ "env": { ');
      expect(() => loadSettings(claudeDir)).toThrow(/Failed to parse .*settings\.json/);
      expect(() => loadSettings(claudeDir)).toThrow(/will not write over it/);
    });
  });

  describe('registerHook', () => {
    it('creates settings.json with one group per declared event', () => {
      const events = registerHook(claudeDir, 'guard-main', EVENTS);
      expect(events).toEqual(['PreToolUse', 'SessionStart']);

      const settings = read();
      expect(Object.keys(settings.hooks)).toEqual(['PreToolUse', 'SessionStart']);
      expect(settings.hooks.PreToolUse[0].matcher).toBe('Edit|Write');
      expect(settings.hooks.SessionStart[0].matcher).toBeUndefined();
    });

    it('writes exec form: an absolute, unquoted path plus an args vector', () => {
      registerHook(claudeDir, 'guard-main', EVENTS);
      const entry = read().hooks.PreToolUse[0].hooks[0];
      const expected = path.join(hookDir(claudeDir, 'guard-main'), 'guard.sh');

      expect(entry.command).toBe(expected);
      expect(path.isAbsolute(entry.command)).toBe(true);
      // `args` present (even empty) is what selects exec form -- Claude Code
      // spawns the script directly, so no shell sees the path and it needs no
      // quoting to survive spaces or shell metacharacters.
      expect(entry.args).toEqual([]);
      expect(entry.command).not.toContain('"');
    });

    it('passes a declared args vector through', () => {
      registerHook(claudeDir, 'guard-main', [{ event: 'PreToolUse', command: 'dispatch.sh', args: ['PreToolUse'] }]);
      expect(read().hooks.PreToolUse[0].hooks[0].args).toEqual(['PreToolUse']);
    });

    it('carries an optional timeout through and omits it otherwise', () => {
      registerHook(claudeDir, 'guard-main', [
        { event: 'PreToolUse', command: 'guard.sh', timeout: 12 },
        { event: 'SessionStart', command: 'hello.sh' },
      ]);
      const settings = read();
      expect(settings.hooks.PreToolUse[0].hooks[0].timeout).toBe(12);
      expect(settings.hooks.SessionStart[0].hooks[0]).not.toHaveProperty('timeout');
    });

    it('preserves unrelated keys verbatim', () => {
      saveSettings(claudeDir, {
        env: { ENABLE_LSP_TOOL: '1' },
        effortLevel: 'xhigh',
        enabledPlugins: { 'pyright-lsp@claude-plugins-official': true },
      });
      registerHook(claudeDir, 'guard-main', EVENTS);

      const settings = read();
      expect(settings.env).toEqual({ ENABLE_LSP_TOOL: '1' });
      expect(settings.effortLevel).toBe('xhigh');
      expect(settings.enabledPlugins).toEqual({ 'pyright-lsp@claude-plugins-official': true });
      expect(settings.hooks).toBeDefined();
    });

    it('leaves a foreign hook on the same event untouched', () => {
      saveSettings(claudeDir, {
        hooks: {
          PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: '/opt/other/audit.sh' }] }],
        },
      });
      registerHook(claudeDir, 'guard-main', EVENTS);

      const groups = read().hooks.PreToolUse;
      expect(groups).toHaveLength(2);
      expect(groups[0].hooks[0].command).toBe('/opt/other/audit.sh');
    });

    it('is idempotent -- re-registering does not rewrite the file', () => {
      registerHook(claudeDir, 'guard-main', EVENTS);
      const first = fs.readFileSync(settingsPath(claudeDir), 'utf8');

      registerHook(claudeDir, 'guard-main', EVENTS);
      expect(fs.readFileSync(settingsPath(claudeDir), 'utf8')).toBe(first);
    });

    it('replaces its own stale stanzas when the manifest changes', () => {
      registerHook(claudeDir, 'guard-main', EVENTS);
      registerHook(claudeDir, 'guard-main', [{ event: 'Stop', command: 'bye.sh' }]);

      const settings = read();
      expect(Object.keys(settings.hooks)).toEqual(['Stop']);
      expect(settings.hooks.Stop[0].hooks[0].command).toContain('bye.sh');
    });

    it('does not create a backup when nothing changed', () => {
      registerHook(claudeDir, 'guard-main', EVENTS, 'stamp-1');
      registerHook(claudeDir, 'guard-main', EVENTS, 'stamp-2');
      expect(fs.existsSync(path.join(backupsDir(), 'stamp-2'))).toBe(false);
    });

    it('cleans up entries written by an older, shell-quoted nfg', () => {
      // Ownership is matched on the hook directory inside the command, so a
      // pre-exec-form entry is still recognized and replaced rather than
      // doubled up.
      const script = path.join(hookDir(claudeDir, 'guard-main'), 'guard.sh');
      saveSettings(claudeDir, {
        hooks: { PreToolUse: [{ matcher: 'Edit|Write', hooks: [{ type: 'command', command: `"${script}"` }] }] },
      });
      registerHook(claudeDir, 'guard-main', EVENTS);

      const groups = read().hooks.PreToolUse;
      expect(groups).toHaveLength(1);
      expect(groups[0].hooks[0].command).toBe(script);
      expect(groups[0].hooks[0].args).toEqual([]);
    });

    it('preserves the file mode instead of widening a hardened settings.json', () => {
      // settings.json is the documented home for API keys (`env`), so a
      // rename() that dropped 0600 would turn "enabled a hook" into "made your
      // credentials world-readable".
      saveSettings(claudeDir, { env: { SECRET: 'sk-live-xxx' } });
      fs.chmodSync(settingsPath(claudeDir), 0o600);

      registerHook(claudeDir, 'guard-main', EVENTS);

      expect(fs.statSync(settingsPath(claudeDir)).mode & 0o777).toBe(0o600);
      expect(read().hooks).toBeDefined();
    });

    it('leaves no temp file behind', () => {
      registerHook(claudeDir, 'guard-main', EVENTS);
      expect(fs.readdirSync(claudeDir).filter((f) => f.includes('nfg-tmp'))).toEqual([]);
    });

    it('refuses to write when the hooks key is not an object', () => {
      // Spreading a string would splay it into {"0":"n","1":"o",...} and merge
      // real bindings alongside the wreckage.
      for (const bad of ['nope', 42, true, ['a']]) {
        saveSettings(claudeDir, { env: { A: '1' }, hooks: bad as never });
        expect(() => registerHook(claudeDir, 'guard-main', EVENTS)).toThrow(/not an object/);
        expect(read().hooks).toEqual(bad);
        expect(read().env).toEqual({ A: '1' });
      }
    });

    it('treats a null hooks key as absent rather than an error', () => {
      saveSettings(claudeDir, { hooks: null as never });
      expect(() => registerHook(claudeDir, 'guard-main', EVENTS)).not.toThrow();
      expect(Object.keys(read().hooks)).toEqual(['PreToolUse', 'SessionStart']);
    });
  });

  describe('unregisterHook', () => {
    it('removes its own stanzas and deletes the hooks key entirely', () => {
      saveSettings(claudeDir, { env: { A: '1' } });
      registerHook(claudeDir, 'guard-main', EVENTS);
      const removed = unregisterHook(claudeDir, 'guard-main');

      expect(removed).toEqual(['PreToolUse', 'SessionStart']);
      const settings = read();
      // Disabling the last hook must leave settings.json as it started --
      // an empty `hooks: {}` would be residue.
      expect(settings).not.toHaveProperty('hooks');
      expect(settings.env).toEqual({ A: '1' });
    });

    it('keeps a foreign hook and only prunes its own group', () => {
      saveSettings(claudeDir, {
        hooks: {
          PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: '/opt/other/audit.sh' }] }],
        },
      });
      registerHook(claudeDir, 'guard-main', EVENTS);
      unregisterHook(claudeDir, 'guard-main');

      const settings = read();
      expect(settings.hooks.PreToolUse).toHaveLength(1);
      expect(settings.hooks.PreToolUse[0].hooks[0].command).toBe('/opt/other/audit.sh');
      expect(settings.hooks).not.toHaveProperty('SessionStart');
    });

    it('is a no-op when the hook was never registered', () => {
      saveSettings(claudeDir, { env: { A: '1' } });
      const before = fs.readFileSync(settingsPath(claudeDir), 'utf8');

      expect(unregisterHook(claudeDir, 'guard-main')).toEqual([]);
      expect(fs.readFileSync(settingsPath(claudeDir), 'utf8')).toBe(before);
    });

    it('is a no-op when there is no settings.json at all', () => {
      expect(unregisterHook(claudeDir, 'guard-main')).toEqual([]);
      expect(fs.existsSync(settingsPath(claudeDir))).toBe(false);
    });

    it('backs the file up before removing anything', () => {
      registerHook(claudeDir, 'guard-main', EVENTS);
      unregisterHook(claudeDir, 'guard-main', 'stamp-x');

      const dir = path.join(backupsDir(), 'stamp-x', 'settings');
      const files = fs.readdirSync(dir);
      expect(files).toHaveLength(1);
      const backed = JSON.parse(fs.readFileSync(path.join(dir, files[0]!), 'utf8'));
      expect(backed.hooks.PreToolUse).toBeDefined();
    });
  });

  describe('stripHook', () => {
    it('leaves entries and containers it does not own structurally intact', () => {
      const foreign = {
        hooks: {
          PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: '/opt/x.sh' }] }],
          Stop: 'not-an-array',
        },
      } as never;
      const { settings, removed } = stripHook(foreign, '/nowhere/hooks/guard-main');
      expect(removed).toEqual([]);
      expect(settings).toEqual(foreign);
    });
  });

  describe('registeredEvents', () => {
    it('reports the events a hook currently owns', () => {
      registerHook(claudeDir, 'guard-main', EVENTS);
      expect(registeredEvents(claudeDir, 'guard-main')).toEqual(['PreToolUse', 'SessionStart']);
      expect(registeredEvents(claudeDir, 'some-other-hook')).toEqual([]);
    });

    it('returns [] rather than throwing on a malformed settings.json', () => {
      fs.writeFileSync(settingsPath(claudeDir), '{ oops');
      expect(registeredEvents(claudeDir, 'guard-main')).toEqual([]);
    });
  });

  describe('backupSettings', () => {
    it('returns null when there is nothing to back up', () => {
      expect(backupSettings(claudeDir, 'stamp')).toBeNull();
    });
  });
});
