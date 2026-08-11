import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseFrontmatter, parseHookEvents, validateFrontmatter } from '../src/core/frontmatter.js';
import {
  renderAgent,
  renderCommand,
  renderHook,
  renderHookScript,
  renderSkill,
  renderTemplate,
  writeScaffoldExtras,
} from '../src/templates/index.js';

/**
 * Pure-function tests for src/templates/* -- no filesystem, no sandbox
 * needed. Confirms every type's scaffold interpolates the given name/
 * description and produces frontmatter that passes `validateFrontmatter`,
 * matching each asset type's required frontmatter fields.
 */

describe('templates', () => {
  it('renderSkill interpolates name/description and produces valid frontmatter', () => {
    const rendered = renderSkill('review-pr', 'Reviews a pending diff: correctness, style, and security.');
    const { data, content } = parseFrontmatter(rendered);

    expect(data.name).toBe('review-pr');
    expect(data.description).toBe('Reviews a pending diff: correctness, style, and security.');
    expect(validateFrontmatter('skill', data)).toEqual({ valid: true, errors: [] });
    expect(content).toContain('## Instructions');
  });

  it('renderAgent interpolates name/description, includes tools/model, and produces valid frontmatter', () => {
    const rendered = renderAgent('review-pr', 'Reviews a pending diff for correctness bugs.');
    const { data, content } = parseFrontmatter(rendered);

    expect(data.name).toBe('review-pr');
    expect(data.description).toBe('Reviews a pending diff for correctness bugs.');
    expect(data.tools).toBe('Read, Grep, Glob, Bash');
    expect(data.model).toBe('inherit');
    expect(validateFrontmatter('agent', data)).toEqual({ valid: true, errors: [] });
    expect(content).toContain('review-pr');
  });

  it('renderCommand interpolates only description (no name field), and produces valid frontmatter', () => {
    const rendered = renderCommand('review-pr', 'Draft a PR review comment.');
    const { data, content } = parseFrontmatter(rendered);

    expect(data.description).toBe('Draft a PR review comment.');
    expect(data.name).toBeUndefined();
    expect(validateFrontmatter('command', data)).toEqual({ valid: true, errors: [] });
    expect(content).toContain('/review-pr');
  });

  it('renderTemplate dispatches to the correct per-type renderer', () => {
    expect(renderTemplate('skill', 'x', 'd')).toBe(renderSkill('x', 'd'));
    expect(renderTemplate('agent', 'x', 'd')).toBe(renderAgent('x', 'd'));
    expect(renderTemplate('command', 'x', 'd')).toBe(renderCommand('x', 'd'));
  });

  it('handles descriptions containing YAML-special characters (colons, quotes) without corrupting the frontmatter', () => {
    const tricky = 'Does: "this thing" -- and other stuff, safely.';
    for (const type of ['skill', 'agent', 'command'] as const) {
      const rendered = renderTemplate(type, 'tricky-name', tricky);
      const { data } = parseFrontmatter(rendered);
      expect(data.description).toBe(tricky);
      expect(validateFrontmatter(type, data).valid).toBe(true);
    }
  });

  describe('hook', () => {
    it('scaffolds frontmatter with a real, valid event binding', () => {
      // An empty `events:` list would fail validation the instant $EDITOR
      // closes, so the scaffold has to declare a working one.
      const { data } = parseFrontmatter(renderHook('my-hook', 'Does a thing.'));
      expect(validateFrontmatter('hook', data).valid).toBe(true);
      expect(parseHookEvents(data.events).events).toEqual([
        { event: 'PreToolUse', matcher: 'Bash', command: 'hook.sh' },
      ]);
    });

    it('scaffolds a script that allows everything, so a stub is safe to install', () => {
      const script = renderHookScript('my-hook');
      expect(script.startsWith('#!/usr/bin/env bash')).toBe(true);
      expect(script).toContain('exit 0');
      expect(script).toContain('my-hook');
    });

    it('writeScaffoldExtras drops an executable hook.sh next to the manifest', () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nfg-tpl-'));
      try {
        const manifest = path.join(dir, 'HOOK.md');
        fs.writeFileSync(manifest, renderHook('my-hook', 'Does a thing.'));

        const written = writeScaffoldExtras('hook', manifest, 'my-hook');
        expect(written).toEqual([path.join(dir, 'hook.sh')]);
        expect(() => fs.accessSync(written[0]!, fs.constants.X_OK)).not.toThrow();
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('writeScaffoldExtras is a no-op for single-file types', () => {
      expect(writeScaffoldExtras('skill', '/tmp/whatever/SKILL.md', 'x')).toEqual([]);
      expect(writeScaffoldExtras('agent', '/tmp/whatever/a.md', 'x')).toEqual([]);
    });
  });
});
