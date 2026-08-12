import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

/**
 * Exercises the shipped `worktree-per-task` scripts as Claude Code actually
 * runs them: the real file, invoked directly (which also proves the exec bit),
 * fed a real hook payload on stdin, against real throwaway git repositories.
 *
 * Nothing here mocks git -- the whole point of the guard is distinguishing a
 * primary checkout from a linked worktree and a default branch from a feature
 * branch, and only real repos can tell us it gets that right.
 */

const HOOK_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'catalog',
  'hooks',
  'worktree-per-task',
);

function has(bin: string): boolean {
  try {
    execFileSync('sh', ['-c', `command -v ${bin}`], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

const hasJq = has('jq');

function git(cwd: string, args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'pipe' });
}

/** Same, but reports success instead of throwing -- for asserting on state. */
function git0(cwd: string, args: string[]): boolean {
  try {
    execFileSync('git', args, { cwd, stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

function run(script: string, payload: unknown): string {
  return execFileSync(path.join(HOOK_DIR, script), {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

/** "deny" | "allow" -- allow being the empty-stdout, exit-0 case. */
function decisionFor(filePath: string): string {
  const out = run('guard.sh', { tool_name: 'Edit', tool_input: { file_path: filePath } }).trim();
  if (out === '') return 'allow';
  return JSON.parse(out).hookSpecificOutput.permissionDecision;
}

describe.skipIf(!hasJq)('worktree-per-task hook scripts', () => {
  let base: string;
  let repo: string;

  beforeEach(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'nfg-wt-hook-'));
    repo = path.join(base, 'repo');
    fs.mkdirSync(repo);
    git(repo, ['init', '--quiet', '-b', 'main']);
    git(repo, ['config', 'user.email', 'nfg-test@example.com']);
    git(repo, ['config', 'user.name', 'nfg test']);
    git(repo, ['config', 'commit.gpgsign', 'false']);
    fs.writeFileSync(path.join(repo, 'file.txt'), 'hello\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '--quiet', '-m', 'init']);
  });

  afterEach(() => {
    fs.rmSync(base, { recursive: true, force: true });
  });

  it('ships every script executable', () => {
    for (const script of ['guard.sh', 'nudge.sh', 'session-start.sh']) {
      expect(() => fs.accessSync(path.join(HOOK_DIR, script), fs.constants.X_OK)).not.toThrow();
    }
  });

  describe('guard.sh', () => {
    it('denies an edit to a tracked file on the default branch', () => {
      expect(decisionFor(path.join(repo, 'file.txt'))).toBe('deny');
    });

    it('denies a write to a file that does not exist yet', () => {
      expect(decisionFor(path.join(repo, 'brand-new.txt'))).toBe('deny');
    });

    it('denies a write into a directory that does not exist yet', () => {
      // A Write can target a path several non-existent directories deep; the
      // guard has to walk up to find something git can answer for.
      expect(decisionFor(path.join(repo, 'a', 'b', 'c', 'deep.txt'))).toBe('deny');
    });

    it('denies a NotebookEdit, which carries notebook_path instead of file_path', () => {
      const out = run('guard.sh', {
        tool_name: 'NotebookEdit',
        tool_input: { notebook_path: path.join(repo, 'nb.ipynb') },
      }).trim();
      expect(JSON.parse(out).hookSpecificOutput.permissionDecision).toBe('deny');
    });

    it('allows a payload with no file path', () => {
      expect(run('guard.sh', { tool_name: 'Edit', tool_input: {} }).trim()).toBe('');
      expect(run('guard.sh', {}).trim()).toBe('');
    });

    it('allows a path outside any git repository', () => {
      fs.writeFileSync(path.join(base, 'loose.txt'), 'x');
      expect(decisionFor(path.join(base, 'loose.txt'))).toBe('allow');
    });

    it('allows edits once the checkout is on a feature branch', () => {
      git(repo, ['checkout', '--quiet', '-b', 'feat/x']);
      expect(decisionFor(path.join(repo, 'file.txt'))).toBe('allow');
    });

    it('allows edits on a detached HEAD, which is a deliberate state', () => {
      git(repo, ['checkout', '--quiet', '--detach']);
      expect(decisionFor(path.join(repo, 'file.txt'))).toBe('allow');
    });

    it('allows edits inside a linked worktree while still guarding the primary', () => {
      const wt = path.join(repo, '.claude', 'worktrees', 'fix', 'thing');
      git(repo, ['worktree', 'add', '--quiet', '-b', 'fix/thing', wt, 'main']);

      expect(decisionFor(path.join(wt, 'file.txt'))).toBe('allow');
      expect(decisionFor(path.join(repo, 'file.txt'))).toBe('deny');
    });

    it('honours the per-clone escape hatch and re-arms when it is removed', () => {
      const marker = path.join(repo, '.git', 'claude-allow-main');
      fs.writeFileSync(marker, '');
      expect(decisionFor(path.join(repo, 'file.txt'))).toBe('allow');

      fs.rmSync(marker);
      expect(decisionFor(path.join(repo, 'file.txt'))).toBe('deny');
    });

    it('falls back to a local master when there is no origin', () => {
      const master = path.join(base, 'master-repo');
      fs.mkdirSync(master);
      git(master, ['init', '--quiet', '-b', 'master']);
      git(master, ['config', 'user.email', 'nfg-test@example.com']);
      git(master, ['config', 'user.name', 'nfg test']);
      git(master, ['config', 'commit.gpgsign', 'false']);
      fs.writeFileSync(path.join(master, 'f.txt'), 'x');
      git(master, ['add', '-A']);
      git(master, ['commit', '--quiet', '-m', 'init']);

      expect(decisionFor(path.join(master, 'f.txt'))).toBe('deny');
    });

    it('prefers origin/HEAD over a local main when they disagree', () => {
      // origin's default is "trunk", so "main" here is just another branch and
      // must not be guarded.
      const remote = path.join(base, 'remote.git');
      git(base, ['init', '--quiet', '--bare', '-b', 'trunk', remote]);
      git(repo, ['branch', '--quiet', '-m', 'main', 'trunk']);
      git(repo, ['remote', 'add', 'origin', remote]);
      git(repo, ['push', '--quiet', '-u', 'origin', 'trunk']);
      git(repo, ['remote', 'set-head', 'origin', 'trunk']);

      expect(decisionFor(path.join(repo, 'file.txt'))).toBe('deny');

      git(repo, ['checkout', '--quiet', '-b', 'main']);
      expect(decisionFor(path.join(repo, 'file.txt'))).toBe('allow');
    });

    it('tells Claude to refresh the base, because EnterWorktree does not fetch', () => {
      // origin/<default> is only as current as the last fetch, so in a
      // PR-based workflow it goes stale every time a PR merges.
      const out = run('guard.sh', { tool_name: 'Edit', tool_input: { file_path: path.join(repo, 'file.txt') } });
      const reason: string = JSON.parse(out).hookSpecificOutput.permissionDecisionReason;

      expect(reason).toContain('git fetch --quiet origin');
      expect(reason).toContain('git merge --ff-only origin/main');
      expect(reason).toMatch(/does NOT fetch/);
      // Never a hard requirement -- offline must not wedge the workflow.
      expect(reason).toMatch(/[Bb]est effort/);
    });

    it('explains how to proceed, naming the tool, the convention and the escape hatch', () => {
      const out = run('guard.sh', { tool_name: 'Edit', tool_input: { file_path: path.join(repo, 'file.txt') } });
      const reason: string = JSON.parse(out).hookSpecificOutput.permissionDecisionReason;

      expect(reason).toContain('EnterWorktree');
      expect(reason).toContain('<type>-<slug>');
      expect(reason).toContain(path.join(repo, '.git', 'claude-allow-main'));
    });

    it('tells a subagent to hand the change back, not to call EnterWorktree', () => {
      // Tool hooks fire inside subagents, but most subagent types have no
      // EnterWorktree tool -- sending one after it would be an instruction it
      // cannot follow.
      const out = run('guard.sh', {
        tool_name: 'Edit',
        tool_input: { file_path: path.join(repo, 'file.txt') },
        agent_id: 'agent_123',
        agent_type: 'Explore',
      });
      const reason: string = JSON.parse(out).hookSpecificOutput.permissionDecision === 'deny'
        ? JSON.parse(out).hookSpecificOutput.permissionDecisionReason
        : '';

      expect(reason).not.toContain('EnterWorktree');
      expect(reason).toMatch(/return what you have|hand/i);
    });

    it('points at git switch -c for work already uncommitted in the tree', () => {
      // EnterWorktree branches from the remote, so it would strand uncommitted
      // work rather than continue it.
      const out = run('guard.sh', { tool_name: 'Edit', tool_input: { file_path: path.join(repo, 'file.txt') } });
      const reason: string = JSON.parse(out).hookSpecificOutput.permissionDecisionReason;
      expect(reason).toContain('git switch -c');
    });

    it('lists existing Claude worktrees so a resumed task can re-enter one', () => {
      const wt = path.join(repo, '.claude', 'worktrees', 'fix', 'thing');
      git(repo, ['worktree', 'add', '--quiet', '-b', 'fix/thing', wt, 'main']);

      const out = run('guard.sh', { tool_name: 'Edit', tool_input: { file_path: path.join(repo, 'file.txt') } });
      const reason: string = JSON.parse(out).hookSpecificOutput.permissionDecisionReason;
      expect(reason).toContain('fix/thing');
      expect(reason).toContain('EnterWorktree({path: ...})');
    });
  });

  describe('nudge.sh / session-start.sh', () => {
    const contextFor = (script: string, cwd: string): string => {
      const out = run(script, { cwd }).trim();
      return out === '' ? '' : JSON.parse(out).hookSpecificOutput.additionalContext;
    };

    it('carries the same refresh-the-base instruction as the guard', () => {
      for (const script of ['nudge.sh', 'session-start.sh']) {
        const context = contextFor(script, repo);
        expect(context).toContain('git fetch --quiet origin');
        expect(context).toContain('git merge --ff-only origin/main');
      }
    });

    it('authorizes EnterWorktree while sitting on the default branch', () => {
      // Without this the guard would be a dead end: EnterWorktree refuses to
      // fire unless instruction context asks for a worktree.
      for (const script of ['nudge.sh', 'session-start.sh']) {
        const context = contextFor(script, repo);
        expect(context).toContain('EnterWorktree');
        expect(context).toMatch(/authorized and expected/);
      }
    });

    it('stays silent inside a worktree, where the policy no longer applies', () => {
      const wt = path.join(repo, '.claude', 'worktrees', 'feat', 'y');
      git(repo, ['worktree', 'add', '--quiet', '-b', 'feat/y', wt, 'main']);
      expect(contextFor('nudge.sh', wt)).toBe('');
      expect(contextFor('session-start.sh', wt)).toBe('');
    });

    it('stays silent outside a git repository and on a feature branch', () => {
      expect(contextFor('nudge.sh', base)).toBe('');
      git(repo, ['checkout', '--quiet', '-b', 'feat/z']);
      expect(contextFor('nudge.sh', repo)).toBe('');
    });

    it('reports the hook event name matching the script that emitted it', () => {
      const nudge = JSON.parse(run('nudge.sh', { cwd: repo }));
      const start = JSON.parse(run('session-start.sh', { cwd: repo }));
      expect(nudge.hookSpecificOutput.hookEventName).toBe('UserPromptSubmit');
      expect(start.hookSpecificOutput.hookEventName).toBe('SessionStart');
    });

    it('tells a fresh session there are no worktrees yet', () => {
      expect(contextFor('session-start.sh', repo)).toContain('No Claude worktrees exist');
    });
  });

  describe('guard.sh :: un-versioned project failsafe', () => {
    // These fixtures deliberately do NOT live under the system temp directory:
    // the failsafe exempts temp dirs by design, so a fixture in /tmp would be
    // waved through and every assertion here would pass for the wrong reason.
    let projBase: string;

    beforeEach(() => {
      projBase = fs.mkdtempSync(path.join(os.homedir(), '.nfg-hooktest-'));
    });

    afterEach(() => {
      fs.rmSync(projBase, { recursive: true, force: true });
    });

    /** A project-shaped directory with no git repository. */
    function project(name: string, marker = 'package.json'): string {
      const dir = path.join(projBase, name);
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, marker), '{}\n');
      return dir;
    }

    const reasonFor = (filePath: string): string => {
      const out = run('guard.sh', { tool_name: 'Edit', tool_input: { file_path: filePath } }).trim();
      return out === '' ? '' : JSON.parse(out).hookSpecificOutput.permissionDecisionReason;
    };

    it('blocks an edit in a project that has no repository', () => {
      const dir = project('api');
      expect(decisionFor(path.join(dir, 'src', 'index.ts'))).toBe('deny');
    });

    it('tells Claude to ask first, and never to run git init unilaterally', () => {
      const dir = project('api');
      const reason = reasonFor(path.join(dir, 'src', 'index.ts'));

      expect(reason).toContain('git init -b main');
      expect(reason).toContain('git commit -m "initial commit"');
      expect(reason).toMatch(/Ask the user before doing anything/);
      expect(reason).toMatch(/Do not run it without their agreement/);
      // The user must be able to see what the initial commit would sweep up.
      expect(reason).toContain('git status --short');
    });

    it('finds the project root from a file nested well below it', () => {
      const dir = project('api');
      const deep = path.join(dir, 'src', 'a', 'b', 'c.ts');
      expect(reasonFor(deep)).toContain(dir);
    });

    it('recognizes projects by any of the common markers', () => {
      for (const marker of ['pyproject.toml', 'Cargo.toml', 'go.mod', 'Makefile', 'tsconfig.json']) {
        const dir = project(`p-${marker}`, marker);
        expect(decisionFor(path.join(dir, 'src', 'x'))).toBe('deny');
      }
    });

    it('stays silent for a directory that is merely a directory', () => {
      // A lone notes file is not a project; nagging here is how a guard gets
      // switched off entirely.
      const dir = path.join(projBase, 'notes');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'todo.md'), 'x');
      expect(decisionFor(path.join(dir, 'todo.md'))).toBe('allow');
    });

    it('stays silent inside the system temp directory', () => {
      // Scratch work is not project work. `base` is a mkdtemp under os.tmpdir().
      const dir = path.join(base, 'scratch-proj');
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'package.json'), '{}\n');
      expect(decisionFor(path.join(dir, 'src', 'x.ts'))).toBe('allow');
    });

    it('honours the per-project opt-out marker', () => {
      const dir = project('api');
      expect(decisionFor(path.join(dir, 'src', 'index.ts'))).toBe('deny');

      fs.writeFileSync(path.join(dir, '.claude-allow-no-git'), '');
      expect(decisionFor(path.join(dir, 'src', 'index.ts'))).toBe('allow');
    });

    it('never proposes git init at $HOME, even with a marker sitting there', () => {
      // `git init` in a home directory is a well-known footgun, and it would
      // make this very hook treat all of $HOME as a repo on its default branch.
      const fakeHome = path.join(projBase, 'home');
      fs.mkdirSync(fakeHome, { recursive: true });
      fs.writeFileSync(path.join(fakeHome, 'package.json'), '{}\n');

      const out = execFileSync(path.join(HOOK_DIR, 'guard.sh'), {
        input: JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: path.join(fakeHome, 'x.ts') } }),
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, HOME: fakeHome },
      });
      expect(out.trim()).toBe('');
    });

    it('stays out of temp dirs and config dirs even when they look like projects', () => {
      const fakeHome = path.join(projBase, 'home2');
      const exempt = [
        path.join(fakeHome, '.claude', 'skills', 'x'),
        path.join(fakeHome, '.config', 'nfg'),
        path.join(fakeHome, '.cache', 'thing'),
        path.join(fakeHome, '.local', 'share', 'thing'),
      ];
      for (const dir of exempt) {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'package.json'), '{}\n');

        const out = execFileSync(path.join(HOOK_DIR, 'guard.sh'), {
          input: JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: path.join(dir, 'f.ts') } }),
          encoding: 'utf8',
          stdio: ['pipe', 'pipe', 'pipe'],
          env: { ...process.env, HOME: fakeHome },
        });
        expect(out.trim()).toBe('');
      }
    });

    it('does not re-block the moment the project is initialized', () => {
      // The whole failsafe deadlocks if it does: init leaves you on the default
      // branch, which is the other thing this guard blocks. It works because an
      // unborn HEAD has no branch ref yet -- pinned here so it stays true.
      const dir = project('api');
      expect(decisionFor(path.join(dir, 'src', 'index.ts'))).toBe('deny');

      git(dir, ['init', '--quiet', '-b', 'main']);
      expect(git0(dir, ['rev-parse', '--verify', 'HEAD'])).toBe(false); // unborn
      expect(decisionFor(path.join(dir, 'src', 'index.ts'))).toBe('allow');
    });

    it('starts guarding normally once the first commit exists', () => {
      const dir = project('api');
      git(dir, ['init', '--quiet', '-b', 'main']);
      git(dir, ['config', 'user.email', 'nfg-test@example.com']);
      git(dir, ['config', 'user.name', 'nfg test']);
      git(dir, ['config', 'commit.gpgsign', 'false']);
      git(dir, ['add', '-A']);
      git(dir, ['commit', '--quiet', '-m', 'initial commit']);

      const reason = reasonFor(path.join(dir, 'src', 'index.ts'));
      expect(reason).toContain('EnterWorktree');
      expect(reason).not.toContain('git init');
    });

    it('tells a subagent to hand back rather than initialize anything', () => {
      const dir = project('api');
      const out = run('guard.sh', {
        tool_name: 'Edit',
        tool_input: { file_path: path.join(dir, 'src', 'index.ts') },
        agent_id: 'agent_123',
        agent_type: 'Explore',
      });
      const reason: string = JSON.parse(out).hookSpecificOutput.permissionDecisionReason;
      expect(reason).not.toContain('git init');
      expect(reason).toMatch(/return what you have/);
    });
  });

  describe('session-start.sh housekeeping', () => {
    const excludeFile = () => path.join(repo, '.git', 'info', 'exclude');
    const excludeLines = () =>
      fs.existsSync(excludeFile())
        ? fs.readFileSync(excludeFile(), 'utf8').split('\n').filter((l) => l.trim() === '.claude/worktrees/')
        : [];

    it('excludes .claude/worktrees/ so it never dirties git status', () => {
      expect(excludeLines()).toHaveLength(0);
      run('session-start.sh', { cwd: repo });
      expect(excludeLines()).toHaveLength(1);
    });

    it('is idempotent across sessions', () => {
      run('session-start.sh', { cwd: repo });
      run('session-start.sh', { cwd: repo });
      expect(excludeLines()).toHaveLength(1);
    });

    it('writes nothing when the project already ignores the path', () => {
      fs.writeFileSync(path.join(repo, '.gitignore'), '.claude/worktrees/\n');
      git(repo, ['add', '-A']);
      git(repo, ['commit', '--quiet', '-m', 'ignore worktrees']);

      run('session-start.sh', { cwd: repo });
      expect(excludeLines()).toHaveLength(0);
    });

    it('still runs on a feature branch, where the policy itself is silent', () => {
      git(repo, ['checkout', '--quiet', '-b', 'feat/z']);
      expect(run('session-start.sh', { cwd: repo }).trim()).toBe('');
      expect(excludeLines()).toHaveLength(1);
    });

    it('warns loudly when jq is missing, since the guard then fails open', () => {
      // A silent no-op would leave you believing you were protected.
      const stubBin = path.join(base, 'nojq-bin');
      fs.mkdirSync(stubBin);
      for (const bin of ['bash', 'cat', 'git', 'dirname', 'basename', 'grep', 'mkdir', 'sh']) {
        try {
          const real = execFileSync('sh', ['-c', `command -v ${bin}`], { encoding: 'utf8' }).trim();
          if (real) fs.symlinkSync(real, path.join(stubBin, bin));
        } catch {
          // not present on this machine; the script tolerates its absence
        }
      }

      const out = execFileSync(path.join(HOOK_DIR, 'session-start.sh'), {
        input: JSON.stringify({ cwd: repo }),
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, PATH: stubBin },
      });

      expect(JSON.parse(out).systemMessage).toMatch(/jq is not installed/);
      expect(JSON.parse(out).systemMessage).toMatch(/INACTIVE/);
    });
  });
});
