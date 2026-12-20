import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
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
  fetch(branch: string): Promise<void>;
  ensureWorktree(request: WorktreeRequest): Promise<void>;
  removeWorktree(path: string): Promise<void>;
  /** Stages and commits everything; returns false when there was nothing to commit. */
  commitAll(cwd: string, message: string): Promise<boolean>;
  /** Number of commits on HEAD that are not on `base`. */
  aheadCount(cwd: string, base: string): Promise<number>;
  push(cwd: string, remoteBranch: string): Promise<void>;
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

  async fetch(branch: string): Promise<void> {
    await this.git(['fetch', this.remote, branch]);
  }

  private async branchExists(branch: string): Promise<boolean> {
    const result = await this.runner({
      command: 'git',
      args: ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`],
      cwd: this.repoRoot,
    });
    return result.code === 0;
  }

  async ensureWorktree({ path, branch, startPoint, reset }: WorktreeRequest): Promise<void> {
    if (existsSync(path)) {
      if (!reset) return;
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
    await this.runner({
      command: 'git',
      args: ['worktree', 'remove', '--force', path],
      cwd: this.repoRoot,
    });
    await rm(path, { recursive: true, force: true });
    await this.git(['worktree', 'prune']);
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

  async push(cwd: string, remoteBranch: string): Promise<void> {
    await this.git(['push', this.remote, `HEAD:refs/heads/${remoteBranch}`], cwd);
  }
}
