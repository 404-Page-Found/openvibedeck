import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { appendFile, mkdir, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { runChecked, type ProcessRunner } from '../util/exec.js';

export interface WorktreeRequest {
  path: string;
  branch: string;
  /** Commit-ish the branch starts from when it is created or reset. */
  startPoint: string;
  /** Discard any existing worktree/branch state and start from `startPoint`. */
  reset: boolean;
}

/** The git operations jobs need. Implemented by `Git`, faked in tests. */
export interface GitApi {
  /** Fetches `branch` from `remote`, defaulting to the clone's remote. */
  fetch(branch: string, remote?: string): Promise<void>;
  /** Adds the remote `name` pointing at `url`, or updates its URL when it exists. */
  ensureRemote(name: string, url: string): Promise<void>;
  /** URL of the GitHub repository `owner/name`, over the same transport as the clone's remote. */
  repoUrl(slug: string): Promise<string>;
  ensureWorktree(request: WorktreeRequest): Promise<void>;
  removeWorktree(path: string): Promise<void>;
  /** True when `file` (relative to `cwd`) is tracked by git. */
  isTracked(cwd: string, file: string): Promise<boolean>;
  /** Adds an ignore pattern to the clone's local, uncommitted exclude list. */
  excludeLocally(cwd: string, pattern: string): Promise<void>;
  /** Stages and commits everything; returns false when there was nothing to commit. */
  commitAll(cwd: string, message: string): Promise<boolean>;
  /** Number of commits on HEAD that are not on `base`. */
  aheadCount(cwd: string, base: string): Promise<number>;
  /** Pushes HEAD to `remoteBranch` on `remote`, defaulting to the clone's remote. */
  push(cwd: string, remoteBranch: string, remote?: string): Promise<void>;
}

/** Extracts `owner/name` from a git remote URL (https, ssh or scp-like). */
export function parseRepoSlug(url: string): string | undefined {
  const match = /([^/:\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(url.trim());
  return match ? `${match[1]}/${match[2]}` : undefined;
}

function canonical(path: string): string {
  let real: string;
  try {
    real = realpathSync.native(path);
  } catch {
    real = resolve(path);
  }
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

function isEmptyDirectory(path: string): boolean {
  try {
    return readdirSync(path).length === 0;
  } catch {
    return false;
  }
}

export class Git implements GitApi {
  constructor(
    private readonly runner: ProcessRunner,
    private readonly repoRoot: string,
    private readonly remote = 'origin',
  ) {}

  static async findRoot(runner: ProcessRunner, cwd: string): Promise<string> {
    return runChecked(runner, { command: 'git', args: ['rev-parse', '--show-toplevel'], cwd });
  }

  private git(args: string[], cwd = this.repoRoot): Promise<string> {
    return runChecked(this.runner, { command: 'git', args, cwd });
  }

  /** `owner/name` of the remote jobs fetch from and push to, when its URL has that shape. */
  async remoteRepo(): Promise<string | undefined> {
    return parseRepoSlug(await this.git(['remote', 'get-url', this.remote]));
  }

  async repoUrl(slug: string): Promise<string> {
    const origin = await this.git(['remote', 'get-url', '--push', this.remote]);
    const ssh = /^ssh:\/\/([^/]+)\//.exec(origin);
    if (ssh) return `ssh://${ssh[1]}/${slug}.git`;
    const scp = /^(?![a-zA-Z][a-zA-Z0-9+.-]*:\/\/)(?![a-zA-Z]:[\\/])((?:[^/:\s@]+@)?[^/:\s@]+):/.exec(origin);
    if (scp) return `${scp[1]}:${slug}.git`;
    const https = /^https:\/\/(?:[^/@]+@)?([^/]+)\//.exec(origin);
    if (https) return `https://${https[1]}/${slug}.git`;
    return `https://github.com/${slug}.git`;
  }

  async ensureRemote(name: string, url: string): Promise<void> {
    const remotes = (await this.git(['remote'])).split(/\r?\n/);
    if (!remotes.includes(name)) {
      await this.git(['remote', 'add', name, url]);
      return;
    }
    await this.git(['remote', 'set-url', name, url]);
    // A push URL takes precedence over the fetch URL for pushes; clear any stale one. Exit code 5 means none was set.
    const unset = await this.runner({
      command: 'git',
      args: ['config', '--unset-all', `remote.${name}.pushurl`],
      cwd: this.repoRoot,
    });
    if (unset.code !== 0 && unset.code !== 5) {
      throw new Error(`Could not clear the push URL of remote ${name}: ${unset.stderr.trim()}`);
    }
  }

  async fetch(branch: string, remote = this.remote): Promise<void> {
    // An explicit destination keeps the remote-tracking ref current even in
    // single-branch clones, whose configured refspec does not cover `branch`.
    await this.git(['fetch', remote, `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`]);
  }

  private async branchExists(branch: string): Promise<boolean> {
    const result = await this.runner({
      command: 'git',
      args: ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`],
      cwd: this.repoRoot,
    });
    return result.code === 0;
  }

  /** The worktree of this repository registered at `path`, if there is one. */
  private async findWorktree(
    path: string,
  ): Promise<{ branch?: string; locked: boolean; main: boolean } | undefined> {
    const wanted = canonical(path);
    const listing = await this.git(['worktree', 'list', '--porcelain']);
    for (const [index, block] of listing.split(/\r?\n\r?\n/).entries()) {
      const lines = block.split(/\r?\n/);
      const listed = lines.find((line) => line.startsWith('worktree '))?.slice('worktree '.length);
      if (listed === undefined || canonical(listed) !== wanted) continue;
      const ref = lines.find((line) => line.startsWith('branch '))?.slice('branch '.length);
      return {
        branch: ref?.replace(/^refs\/heads\//, ''),
        locked: lines.some((line) => line === 'locked' || line.startsWith('locked ')),
        // Git lists the main working tree first.
        main: index === 0,
      };
    }
    return undefined;
  }

  async ensureWorktree({ path, branch, startPoint, reset }: WorktreeRequest): Promise<void> {
    if (existsSync(path) && !isEmptyDirectory(path)) {
      const existing = await this.findWorktree(path);
      if (!existing) {
        throw new Error(`${path} exists but is not a worktree of this repository; remove it and retry`);
      }
      if (!reset) {
        if (existing.branch !== branch) {
          throw new Error(
            `${path} is on ${existing.branch ?? 'a detached HEAD'} instead of ${branch}; remove the worktree and retry`,
          );
        }
        return;
      }
      await this.removeWorktree(path);
    }
    await this.git(['worktree', 'prune']);
    if (!reset && (await this.branchExists(branch))) {
      await this.git(['worktree', 'add', path, branch]);
    } else {
      await this.git(['worktree', 'add', '-B', branch, path, startPoint]);
    }
  }

  async removeWorktree(path: string): Promise<void> {
    if (existsSync(path)) {
      // Only paths registered to this clone are deleted; a path it does not know is left untouched.
      if (!(await this.findWorktree(path))) {
        throw new Error(`${path} is not a worktree of this repository; refusing to delete it`);
      }
      try {
        await this.git(['worktree', 'remove', '--force', path]);
      } catch (error) {
        // Git can leave a linked worktree half-removed: its .git file is gone but the registration
        // remains. Only that state is deleted directly; anything else keeps Git's error.
        if (!(await this.isHalfRemovedLinkedWorktree(path))) throw error;
        await rm(path, { recursive: true, force: true });
      }
    }
    await this.git(['worktree', 'prune']);
  }

  /** A registered, unlocked linked worktree whose .git file is missing. Re-reads the lock state right before deletion. */
  private async isHalfRemovedLinkedWorktree(path: string): Promise<boolean> {
    const current = await this.findWorktree(path);
    return current !== undefined && !current.main && !current.locked && !existsSync(join(path, '.git'));
  }

  async isTracked(cwd: string, file: string): Promise<boolean> {
    return (await this.git(['ls-files', '--', file], cwd)) !== '';
  }

  async excludeLocally(cwd: string, pattern: string): Promise<void> {
    const commonDir = resolve(cwd, await this.git(['rev-parse', '--git-common-dir'], cwd));
    const file = join(commonDir, 'info', 'exclude');
    const current = await readFile(file, 'utf8').catch(() => '');
    if (current.split(/\r?\n/).includes(pattern)) return;
    await mkdir(join(commonDir, 'info'), { recursive: true });
    await appendFile(file, `${current === '' || current.endsWith('\n') ? '' : '\n'}${pattern}\n`, 'utf8');
  }

  async commitAll(cwd: string, message: string): Promise<boolean> {
    await this.git(['add', '-A'], cwd);
    if ((await this.git(['status', '--porcelain'], cwd)) === '') return false;
    await this.git(['commit', '-m', message], cwd);
    return true;
  }

  async aheadCount(cwd: string, base: string): Promise<number> {
    return Number(await this.git(['rev-list', '--count', `${base}..HEAD`], cwd));
  }

  async push(cwd: string, remoteBranch: string, remote = this.remote): Promise<void> {
    await this.git(['push', remote, `HEAD:refs/heads/${remoteBranch}`], cwd);
  }
}
