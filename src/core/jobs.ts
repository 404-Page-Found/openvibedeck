import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAgent } from '../agents/run.js';
import type { AgentAdapter, AgentSettings } from '../agents/types.js';
import type { Config } from '../config/schema.js';
import type { GitApi } from '../git/git.js';
import type { GitHubApi } from '../github/types.js';
import type { ProcessRunner } from '../util/exec.js';
import { AGENT_INSTRUCTION, TASK_FILE, buildIssueTask, buildPullRequestTask } from './prompts.js';
import type { TaskContext, TaskOutcome } from './queue.js';

export interface JobPayload {
  kind: 'issue' | 'pr';
  number: number;
  agentId: string;
}

export interface JobDependencies {
  config: Config;
  repo: string;
  defaultBranch: string;
  worktreeRoot: string;
  github: GitHubApi;
  git: GitApi;
  getAgent: (id: string) => AgentAdapter | undefined;
  runner: ProcessRunner;
}

class Cancelled extends Error {}

/** Executes queue tasks: prepares a worktree, runs the agent, and publishes the result. */
export class JobRunner {
  // Serialises operations on the shared clone (fetch, worktree add/remove),
  // which take repository-level locks and fail when run concurrently.
  private repoLock: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: JobDependencies) {}

  run = async (payload: JobPayload, context: TaskContext): Promise<TaskOutcome> => {
    try {
      return payload.kind === 'issue'
        ? await this.runIssue(payload, context)
        : await this.runPullRequest(payload, context);
    } catch (error) {
      if (error instanceof Cancelled || context.signal.aborted) {
        return { status: 'cancelled', message: 'Cancelled' };
      }
      return { status: 'failed', message: error instanceof Error ? error.message : String(error) };
    }
  };

  private async runIssue(payload: JobPayload, context: TaskContext): Promise<TaskOutcome> {
    const { config, repo, defaultBranch, github, git } = this.deps;
    const { log } = context;

    log(`Loading issue #${payload.number} from ${repo}…`);
    const issue = await github.getIssue(repo, payload.number);
    const branch = `${config.branchPrefix}issue-${issue.number}`;
    const path = join(this.deps.worktreeRoot, `issue-${issue.number}`);

    log(`Preparing worktree ${path} on branch ${branch}…`);
    await this.prepareWorktree(context, defaultBranch, {
      path,
      branch,
      startPoint: `origin/${defaultBranch}`,
      reset: false,
    });

    const failure = await this.runAgentIn(path, buildIssueTask(repo, issue), payload, context);
    if (failure) return failure;

    await git.commitAll(path, `Resolve #${issue.number}: ${issue.title}`);
    if ((await git.aheadCount(path, `origin/${defaultBranch}`)) === 0) {
      return { status: 'failed', message: 'The agent finished without changing anything' };
    }
    this.checkpoint(context);

    log(`Pushing ${branch}…`);
    await git.push(path, branch);
    let url = await github.findPullRequestForBranch(repo, branch);
    if (url === undefined) {
      this.checkpoint(context);
      log('Opening pull request…');
      url = await github.createPullRequest(repo, {
        head: branch,
        base: defaultBranch,
        title: issue.title,
        body: `Closes #${issue.number}\n\nOpened by [OpenVibeDeck](https://github.com/404-Page-Found/openvibedeck) using the \`${payload.agentId}\` agent.`,
        draft: config.draftPullRequests,
      });
    }
    const note = await this.cleanup(path, context);
    return { status: 'succeeded', message: `Pull request: ${url}${note}`, url };
  }

  private async runPullRequest(payload: JobPayload, context: TaskContext): Promise<TaskOutcome> {
    const { config, repo, github, git } = this.deps;
    const { log } = context;

    log(`Loading pull request #${payload.number} from ${repo}…`);
    const pr = await github.getPullRequest(repo, payload.number);
    if (pr.isFork) {
      return { status: 'failed', message: 'Pull requests from forks are not supported' };
    }
    const branch = `${config.branchPrefix}pr-${pr.number}`;
    const path = join(this.deps.worktreeRoot, `pr-${pr.number}`);

    log(`Preparing worktree ${path} at ${pr.headRef}…`);
    await this.prepareWorktree(context, pr.headRef, {
      path,
      branch,
      startPoint: `origin/${pr.headRef}`,
      reset: true,
    });

    const failure = await this.runAgentIn(path, buildPullRequestTask(repo, pr), payload, context);
    if (failure) return failure;

    await git.commitAll(path, `Address feedback on #${pr.number}`);
    const ahead = await git.aheadCount(path, `origin/${pr.headRef}`);
    this.checkpoint(context);
    if (ahead > 0) {
      log(`Pushing ${ahead} commit(s) to ${pr.headRef}…`);
      await git.push(path, pr.headRef);
    }
    const note = await this.cleanup(path, context);
    return {
      status: 'succeeded',
      message: `${ahead > 0 ? `Pushed ${ahead} commit(s) to ${pr.headRef}` : 'No changes were needed'}${note}`,
      url: pr.url,
    };
  }

  /** Runs the agent on a task; returns an outcome only when it did not succeed. */
  private async runAgentIn(
    path: string,
    task: string,
    payload: JobPayload,
    context: TaskContext,
  ): Promise<TaskOutcome | undefined> {
    const adapter = this.deps.getAgent(payload.agentId);
    if (!adapter) return { status: 'failed', message: `Unknown agent "${payload.agentId}"` };
    const settings: AgentSettings = this.deps.config.agents[adapter.id] ?? {};
    const taskFile = join(path, TASK_FILE);

    this.checkpoint(context);
    // A worktree is created by git, so an untracked task file can only be a
    // leftover of an earlier run. A tracked one belongs to the repository and
    // must not be overwritten, deleted, or have that deletion committed.
    const tracked = await this.locked(async () => {
      if (await this.deps.git.isTracked(path, TASK_FILE)) return true;
      // Ignored locally so that an agent running `git add -A` cannot commit it.
      await this.deps.git.excludeLocally(path, `/${TASK_FILE}`);
      return false;
    });
    if (tracked) {
      return {
        status: 'failed',
        message: `The repository tracks a file named ${TASK_FILE}, which ovd reserves for its task file`,
      };
    }
    const scratchDir = await mkdtemp(join(tmpdir(), 'ovd-run-'));
    let result;
    try {
      await writeFile(taskFile, task, 'utf8');
      context.log(`Running ${adapter.displayName}…`);
      result = await runAgent(
        adapter,
        { prompt: AGENT_INSTRUCTION, cwd: path, settings, scratchDir },
        { runner: this.deps.runner, signal: context.signal, onOutput: context.log },
      );
    } finally {
      await rm(taskFile, { force: true });
      await rm(scratchDir, { recursive: true, force: true }).catch(() => undefined);
    }
    if (result.status === 'cancelled') return { status: 'cancelled', message: result.message };
    if (result.status === 'failure') return { status: 'failed', message: result.message };
    context.log(`${adapter.displayName} finished.`);
    return undefined;
  }

  private async prepareWorktree(
    context: TaskContext,
    fetchBranch: string,
    request: Parameters<GitApi['ensureWorktree']>[0],
  ): Promise<void> {
    await mkdir(this.deps.worktreeRoot, { recursive: true });
    await this.locked(async () => {
      this.checkpoint(context);
      await this.deps.git.fetch(fetchBranch);
      await this.deps.git.ensureWorktree(request);
    });
  }

  /** Removes the worktree; returns a note for the outcome message when that fails. */
  private async cleanup(path: string, context: TaskContext): Promise<string> {
    if (this.deps.config.keepWorktrees) return '';
    try {
      await this.locked(() => this.deps.git.removeWorktree(path));
      return '';
    } catch (error) {
      context.log(`Could not remove the worktree ${path}: ${error instanceof Error ? error.message : String(error)}`);
      return ` (the worktree ${path} could not be removed; delete it manually)`;
    }
  }

  private checkpoint(context: TaskContext): void {
    if (context.signal.aborted) throw new Cancelled();
  }

  private locked<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.repoLock.then(operation, operation);
    this.repoLock = next.catch(() => undefined);
    return next;
  }
}
