import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Git, parseRepoSlug } from '../src/git/git.js';
import { spawnRunner } from '../src/util/exec.js';

// Inherited variables such as GIT_DIR or GIT_INDEX_FILE (set when tests run from
// a git hook) would point the fixture's git commands at the caller's repository.
const inheritedGitEnv = new Map<string, string | undefined>();
beforeAll(() => {
  for (const name of Object.keys(process.env)) {
    if (!name.startsWith('GIT_')) continue;
    inheritedGitEnv.set(name, process.env[name]);
    delete process.env[name];
  }
});
afterAll(() => {
  for (const [name, value] of inheritedGitEnv) process.env[name] = value;
});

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
    run(base, 'init', '--bare', remote);
    run(remote, 'symbolic-ref', 'HEAD', 'refs/heads/main');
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
    const path = join(base, 'worktrees', 'issue-2');
    await git.ensureWorktree({ path, branch: 'ovd/issue-2', startPoint: 'origin/main', reset: true });
    writeFileSync(join(path, 'fix.txt'), 'fixed\n');
    expect(await git.commitAll(path, 'Resolve #2')).toBe(true);
    await git.removeWorktree(path);

    await git.ensureWorktree({ path, branch: 'ovd/issue-2', startPoint: 'origin/main', reset: false });
    expect(existsSync(join(path, 'fix.txt'))).toBe(true);

    writeFileSync(join(path, 'scratch.txt'), 'uncommitted\n');
    await git.ensureWorktree({ path, branch: 'ovd/issue-2', startPoint: 'origin/main', reset: false });
    expect(existsSync(join(path, 'scratch.txt'))).toBe(true);

    await git.ensureWorktree({ path, branch: 'ovd/issue-2', startPoint: 'origin/main', reset: true });
    expect(existsSync(join(path, 'scratch.txt'))).toBe(false);
    expect(existsSync(join(path, 'fix.txt'))).toBe(false);
    await git.removeWorktree(path);
  });

  it('never adopts or deletes a directory that is not a worktree of the clone', async () => {
    const path = join(base, 'worktrees', 'foreign');
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, 'precious.txt'), 'keep me\n');
    const request = { path, branch: 'ovd/foreign', startPoint: 'origin/main' };

    await expect(git.ensureWorktree({ ...request, reset: false })).rejects.toThrow(/not a worktree/);
    await expect(git.ensureWorktree({ ...request, reset: true })).rejects.toThrow(/not a worktree/);
    await expect(git.removeWorktree(path)).rejects.toThrow(/not a worktree/);
    expect(readFileSync(join(path, 'precious.txt'), 'utf8')).toBe('keep me\n');
  });

  it('refuses to reuse a worktree that is on another branch', async () => {
    const path = join(base, 'worktrees', 'issue-3');
    await git.ensureWorktree({ path, branch: 'ovd/issue-3', startPoint: 'origin/main', reset: false });
    await expect(
      git.ensureWorktree({ path, branch: 'ovd/other', startPoint: 'origin/main', reset: false }),
    ).rejects.toThrow(/instead of ovd\/other/);
    await git.removeWorktree(path);
  });

  it('keeps a locked worktree that git refuses to remove', async () => {
    const path = join(base, 'worktrees', 'issue-4');
    await git.ensureWorktree({ path, branch: 'ovd/issue-4', startPoint: 'origin/main', reset: false });
    writeFileSync(join(path, 'wip.txt'), 'uncommitted\n');
    run(clone, 'worktree', 'lock', path);

    await expect(git.removeWorktree(path)).rejects.toThrow();
    expect(existsSync(join(path, 'wip.txt'))).toBe(true);

    run(clone, 'worktree', 'unlock', path);
    await git.removeWorktree(path);
    expect(existsSync(path)).toBe(false);
  });

  it('removes a half-removed worktree whose .git file is gone', async () => {
    const path = join(base, 'worktrees', 'issue-6');
    await git.ensureWorktree({ path, branch: 'ovd/issue-6', startPoint: 'origin/main', reset: false });
    rmSync(join(path, '.git'));
    writeFileSync(join(path, 'leftover.txt'), 'left behind\n');

    await git.removeWorktree(path);
    expect(existsSync(path)).toBe(false);
    expect(run(clone, 'worktree', 'list')).not.toContain('issue-6');
  });

  it('never deletes the main working tree or a different repository at a worktree path', async () => {
    await expect(git.removeWorktree(clone)).rejects.toThrow();
    expect(existsSync(join(clone, '.git'))).toBe(true);
    expect(existsSync(join(clone, 'README.md'))).toBe(true);

    const path = join(base, 'worktrees', 'issue-7');
    await git.ensureWorktree({ path, branch: 'ovd/issue-7', startPoint: 'origin/main', reset: false });
    rmSync(join(path, '.git'));
    mkdirSync(join(path, '.git'));
    writeFileSync(join(path, '.git', 'config'), 'precious\n');

    await expect(git.removeWorktree(path)).rejects.toThrow();
    expect(readFileSync(join(path, '.git', 'config'), 'utf8')).toBe('precious\n');
  });

  it('fetches a branch into its remote-tracking ref in a single-branch clone', async () => {
    run(clone, 'push', 'origin', 'origin/main:refs/heads/feature');
    const single = join(base, 'single');
    run(base, 'clone', '--single-branch', '--branch', 'main', join(base, 'remote.git'), single);
    await new Git(spawnRunner, single).fetch('feature');
    expect(run(single, 'rev-parse', '--verify', 'origin/feature')).toMatch(/^[0-9a-f]{40}/);
  });

  it('fetches a branch from a named fork remote, replacing a stale URL and push URL', async () => {
    const fork = join(base, 'fork.git');
    const stale = join(base, 'stale.git');
    run(base, 'init', '--bare', fork);
    run(base, 'init', '--bare', stale);
    run(clone, 'push', fork, 'origin/main:refs/heads/fork-feature');

    await git.ensureRemote('ovd-fork-octo-app', stale);
    run(clone, 'remote', 'set-url', '--push', 'ovd-fork-octo-app', stale);
    await git.ensureRemote('ovd-fork-octo-app', fork);
    await git.fetch('fork-feature', 'ovd-fork-octo-app');
    expect(run(clone, 'rev-parse', '--verify', 'ovd-fork-octo-app/fork-feature')).toMatch(/^[0-9a-f]{40}/);
    expect(run(clone, 'remote', 'get-url', 'ovd-fork-octo-app')).toBe(fork);
    expect(run(clone, 'remote', 'get-url', '--push', 'ovd-fork-octo-app')).toBe(fork);
  });

  it('builds a fork URL over the same transport as origin', async () => {
    run(clone, 'remote', 'add', 'mirror', 'git@github.com:acme/app.git');
    expect(await new Git(spawnRunner, clone, 'mirror').repoUrl('octo/app')).toBe('git@github.com:octo/app.git');
    run(clone, 'remote', 'add', 'ssh-mirror', 'ssh://git@example.com:2222/acme/app.git');
    expect(await new Git(spawnRunner, clone, 'ssh-mirror').repoUrl('octo/app')).toBe(
      'ssh://git@example.com:2222/octo/app.git',
    );
    run(clone, 'remote', 'add', 'userless', 'github.com:acme/app.git');
    expect(await new Git(spawnRunner, clone, 'userless').repoUrl('octo/app')).toBe('github.com:octo/app.git');
    run(clone, 'remote', 'add', 'one-letter', 'a:acme/app.git');
    expect(await new Git(spawnRunner, clone, 'one-letter').repoUrl('octo/app')).toBe('a:octo/app.git');
    run(clone, 'remote', 'add', 'ghes', 'https://user@ghes.example.com/acme/app.git');
    expect(await new Git(spawnRunner, clone, 'ghes').repoUrl('octo/app')).toBe('https://ghes.example.com/octo/app.git');
    expect(await git.repoUrl('octo/app')).toBe('https://github.com/octo/app.git');
  });

  it('builds a fork URL over the transport origin pushes with', async () => {
    run(clone, 'remote', 'add', 'split', 'https://github.com/acme/app.git');
    run(clone, 'remote', 'set-url', '--push', 'split', 'git@github.com:acme/app.git');
    expect(await new Git(spawnRunner, clone, 'split').repoUrl('octo/app')).toBe('git@github.com:octo/app.git');
  });

  it('reports tracked files and excludes a pattern locally, once', async () => {
    const path = join(base, 'worktrees', 'issue-5');
    await git.ensureWorktree({ path, branch: 'ovd/issue-5', startPoint: 'origin/main', reset: false });
    expect(await git.isTracked(path, 'README.md')).toBe(true);
    expect(await git.isTracked(path, '.ovd-task.md')).toBe(false);

    await git.excludeLocally(path, '/.ovd-task.md');
    await git.excludeLocally(path, '/.ovd-task.md');
    const exclude = readFileSync(join(clone, '.git', 'info', 'exclude'), 'utf8');
    expect(exclude.split('\n').filter((line) => line === '/.ovd-task.md')).toHaveLength(1);

    writeFileSync(join(path, '.ovd-task.md'), 'task\n');
    expect(await git.commitAll(path, 'nothing to commit')).toBe(false);
    rmSync(join(path, '.ovd-task.md'));
    await git.removeWorktree(path);
  });

  it('reads owner/name from remote URLs', () => {
    expect(parseRepoSlug('https://github.com/acme/app.git\n')).toBe('acme/app');
    expect(parseRepoSlug('git@github.com:acme/app.git')).toBe('acme/app');
    expect(parseRepoSlug('ssh://git@github.com/acme/my.app/')).toBe('acme/my.app');
    expect(parseRepoSlug('remote')).toBeUndefined();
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
