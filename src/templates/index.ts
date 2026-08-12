import fs from 'node:fs';
import path from 'node:path';
import type { AssetType } from '../core/frontmatter.js';
import { renderSkill } from './skill.js';
import { renderAgent } from './agent.js';
import { renderCommand } from './command.js';
import { renderHook, renderHookScript } from './hook.js';

export { renderSkill, renderAgent, renderCommand, renderHook, renderHookScript };

/** Render the scaffold body for a new catalog asset of `type`, interpolating
 * the given `name`/`description` into its frontmatter (see the per-type
 * modules for the exact fields each type gets). Used by
 * `commands/add.ts` to generate the file `nfg add` writes into `catalog/`
 * before opening it in `$EDITOR`. */
export function renderTemplate(type: AssetType, name: string, description: string): string {
  if (type === 'skill') return renderSkill(name, description);
  if (type === 'agent') return renderAgent(name, description);
  if (type === 'hook') return renderHook(name, description);
  return renderCommand(name, description);
}

/**
 * Write the companion files a scaffolded asset needs beyond its manifest, given
 * the manifest's path. Only hooks have any: their `events:` frontmatter names a
 * script, and a manifest pointing at a file that doesn't exist would install
 * cleanly and then fail at runtime. The stub is written executable, matching
 * what the installer does on enable.
 *
 * A no-op for every other type, which really are single-file scaffolds.
 */
export function writeScaffoldExtras(type: AssetType, manifestPath: string, name: string): string[] {
  if (type !== 'hook') return [];
  const script = path.join(path.dirname(manifestPath), 'hook.sh');
  fs.writeFileSync(script, renderHookScript(name), { mode: 0o755 });
  return [script];
}
