import { describe, expect, it } from 'vitest';
import { parseFrontmatter, parseHookEvents, serializeFrontmatter, validateFrontmatter } from '../src/core/frontmatter.js';

const SKILL_MD = `---
name: next-phase
description: Proceed with the next phase of a phased implementation.
---

You are to proceed with the next phase of the implementation.
`;

describe('frontmatter', () => {
  it('parses YAML frontmatter and body content', () => {
    const { data, content } = parseFrontmatter(SKILL_MD);
    expect(data.name).toBe('next-phase');
    expect(data.description).toBe('Proceed with the next phase of a phased implementation.');
    expect(content.trim()).toBe('You are to proceed with the next phase of the implementation.');
  });

  it('round-trips parse -> serialize without corrupting frontmatter', () => {
    const parsed = parseFrontmatter(SKILL_MD);
    const serialized = serializeFrontmatter(parsed.content, parsed.data);
    const reparsed = parseFrontmatter(serialized);

    expect(reparsed.data).toEqual(parsed.data);
    expect(reparsed.content.trim()).toBe(parsed.content.trim());
  });

  it('is stable across a second round-trip (idempotent)', () => {
    const parsed = parseFrontmatter(SKILL_MD);
    const once = serializeFrontmatter(parsed.content, parsed.data);
    const parsedOnce = parseFrontmatter(once);
    const twice = serializeFrontmatter(parsedOnce.content, parsedOnce.data);
    expect(twice).toBe(once);
  });

  it('flags missing required fields for a skill', () => {
    const result = validateFrontmatter('skill', { name: 'x' });
    expect(result.valid).toBe(false);
    expect(result.errors).toEqual(['Missing required frontmatter field "description" for skill']);
  });

  it('flags missing required fields for an agent', () => {
    const result = validateFrontmatter('agent', {});
    expect(result.valid).toBe(false);
    expect(result.errors).toHaveLength(2);
  });

  it('accepts a command with only a description', () => {
    const result = validateFrontmatter('command', { description: 'does a thing' });
    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
  });

  it('treats blank-string fields as missing', () => {
    const result = validateFrontmatter('skill', { name: '  ', description: 'ok' });
    expect(result.valid).toBe(false);
  });
});

describe('parseHookEvents', () => {
  const ok = [{ event: 'PreToolUse', matcher: 'Edit|Write', command: 'guard.sh' }];

  it('parses a well-formed binding, keeping optional fields only when present', () => {
    const { events, errors } = parseHookEvents([...ok, { event: 'Stop', command: 'bye.sh', timeout: 5 }]);
    expect(errors).toEqual([]);
    expect(events).toEqual([
      { event: 'PreToolUse', matcher: 'Edit|Write', command: 'guard.sh' },
      { event: 'Stop', command: 'bye.sh', timeout: 5 },
    ]);
  });

  it('rejects an events list that is missing, empty, or not a list', () => {
    for (const value of [undefined, null, [], 'PreToolUse', {}]) {
      expect(parseHookEvents(value).errors).toHaveLength(1);
    }
  });

  it('rejects an unknown event name', () => {
    const { errors } = parseHookEvents([{ event: 'WhenIFeelLikeIt', command: 'x.sh' }]);
    expect(errors[0]).toMatch(/not a known Claude Code hook event/);
  });

  it('rejects a command that escapes the hook directory', () => {
    // The command is joined onto the hook's install dir to build the absolute
    // path written into settings.json, so this is a real escape, not a nit.
    for (const command of ['/bin/sh', '../../../bin/sh', 'a/../../b.sh']) {
      const { errors } = parseHookEvents([{ event: 'PreToolUse', command }]);
      expect(errors.join(' ')).toMatch(/must stay inside the hook's own directory/);
    }
  });

  it('rejects a missing or mistyped command, matcher, or timeout', () => {
    expect(parseHookEvents([{ event: 'PreToolUse' }]).errors.join(' ')).toMatch(/command is required/);
    expect(parseHookEvents([{ event: 'PreToolUse', command: 'x.sh', matcher: 7 }]).errors.join(' ')).toMatch(/matcher must be a string/);
    expect(parseHookEvents([{ event: 'PreToolUse', command: 'x.sh', timeout: 'soon' }]).errors.join(' ')).toMatch(/timeout must be a number/);
    expect(parseHookEvents(['not-a-mapping']).errors.join(' ')).toMatch(/must be a mapping/);
  });

  it('returns no events at all when any binding is invalid', () => {
    // All-or-nothing: half a hook registered in settings.json would be worse
    // than none, because nothing would report the missing half.
    const { events, errors } = parseHookEvents([...ok, { event: 'Nope', command: 'x.sh' }]);
    expect(errors).not.toHaveLength(0);
    expect(events).toEqual([]);
  });

  it('surfaces those errors through validateFrontmatter for a hook', () => {
    const valid = validateFrontmatter('hook', { name: 'h', description: 'd', events: ok });
    expect(valid.valid).toBe(true);

    const invalid = validateFrontmatter('hook', { name: 'h', description: 'd', events: [{ event: 'Nope', command: 'x.sh' }] });
    expect(invalid.valid).toBe(false);

    const missing = validateFrontmatter('hook', { name: 'h', description: 'd' });
    expect(missing.errors.join(' ')).toMatch(/Missing required frontmatter field "events"/);
  });
});
