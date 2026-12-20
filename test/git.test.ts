import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Git } from '../src/git/git.js';
import { spawnRunner } from '../src/util/exec.js';

// Exercises the real git binary against a throwaway remote and clone.
describe('Git (integration)', () => {
  let base: string;
  let clone: string;
  let git: Git;
  const run = (cwd: string, ...args: string[]): string =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

  beforeAll(() => {
    base = mkdtempSync(join(tmpdir(), 'ovd-git-'));
    const remote = join(base, 'remote.git');
    const seed = join(base, 'seed');
    clone = join(base, 'clone');
    run(base, 'init', '--bare', '--initial-branch=main', remote);
    run(base, 'clone', remote, seed);
    for (const [key, value] of [['user.name', 'Test'], ['user.email', 'test@example.test'], ['commit.gpgsign', 'false']] as const) {
      run(seed, 'config', key, value);
    }
    writeFileSync(join(seed, 'README.md'), 'hello\n');
    run(seed, 'add', '-A');
    run(seed, 'commit', '-m', 'initial');
    run(seed, 'push', 'origin', 'HEAD:main');
    run(base, 'clone', remote, clone);
    for (const [key, value] of [['user.name', 'Test'], ['user.email', 'test@example.test'], ['commit.gpgsign', 'false']] as const) {
      run(clone, 'config', key, value);
    }
    git = new Git(spawnRunner, clone);
  });

  afterAll(() => {
    rmSync(base, { recursive: true, force: true });
  });

  it('creates a worktree, commits, pushes, and removes it', async () => {
    const path = join(base, 'worktrees', 'issue-1');
    await git.fetch('main');
    await git.ensureWorktree({ path, branch: 'ovd/issue-1', startPoint: 'origin/main', reset: false });
    expect(run(path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('ovd/issue-1');

    expect(await git.commitAll(path, 'nothing')).toBe(false);
    expect(await git.aheadCount(path, 'origin/main')).toBe(0);

    writeFileSync(join(path, 'fix.txt'), 'fixed\n');
    expect(await git.commitAll(path, 'Resolve #1')).toBe(true);
    expect(await git.aheadCount(path, 'origin/main')).toBe(1);

    await git.push(path, 'ovd/issue-1');
    expect(run(clone, 'ls-remote', '--heads', 'origin', 'ovd/issue-1')).toContain('refs/heads/ovd/issue-1');

    await git.removeWorktree(path);
    expect(existsSync(path)).toBe(false);
    expect(run(clone, 'worktree', 'list')).not.toContain('issue-1');
  });

  it('reuses the existing branch when not resetting, and discards local state when resetting', async () => {
    const path = join(base, 'worktrees', 'issue-1');
    await git.ensureWorktree({ path, branch: 'ovd/issue-1', startPoint: 'origin/main', reset: false });
    expect(existsSync(join(path, 'fix.txt'))).toBe(true);

    writeFileSync(join(path, 'scratch.txt'), 'uncommitted\n');
    await git.ensureWorktree({ path, branch: 'ovd/issue-1', startPoint: 'origin/main', reset: false });
    expect(existsSync(join(path, 'scratch.txt'))).toBe(true);

    await git.ensureWorktree({ path, branch: 'ovd/issue-1', startPoint: 'origin/main', reset: true });
    expect(existsSync(join(path, 'scratch.txt'))).toBe(false);
    expect(existsSync(join(path, 'fix.txt'))).toBe(false);
    await git.removeWorktree(path);
  });

  it('finds the repository root', async () => {
    const root = await Git.findRoot(spawnRunner, clone);
    expect(root.replace(/\\/g, '/').toLowerCase()).toContain('/clone');
  });
});

describe('spawnRunner', () => {
  it('captures output and the exit code', async () => {
    const result = await spawnRunner({
      command: process.execPath,
      args: ['-e', 'process.stdout.write("out"); process.stderr.write("err"); process.exit(3)'],
    });
    expect(result).toEqual({ code: 3, stdout: 'out', stderr: 'err' });
  });

  it('passes stdin and environment variables', async () => {
    const result = await spawnRunner({
      command: process.execPath,
      args: ['-e', 'process.stdin.on("data", (d) => process.stdout.write(process.env.OVD_TEST + d))'],
      stdin: 'ping',
      env: { OVD_TEST: 'value:' },
    });
    expect(result.stdout).toBe('value:ping');
  });

  it('kills the process when the signal is aborted', async () => {
    const controller = new AbortController();
    const started = Date.now();
    const promise = spawnRunner(
      { command: process.execPath, args: ['-e', 'console.log("up"); setTimeout(() => {}, 60000)'] },
      { signal: controller.signal, onOutput: () => controller.abort() },
    );
    const result = await promise;
    expect(result.code).not.toBe(0);
    expect(Date.now() - started).toBeLessThan(15000);
  });

  it('rejects when the executable does not exist', async () => {
    await expect(spawnRunner({ command: 'ovd-definitely-not-a-command', args: [] })).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });
});
