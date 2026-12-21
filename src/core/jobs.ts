import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAgent } from '../agents/run.js';
import type { AgentAdapter, AgentSettings } from '../agents/types.js';
import type { Config } from '../config/schema.js';
import type { GitApi } from '../git/git.js';
import type { GitHubApi, PullRequestDetail } from '../github/types.js';
import type { ProcessRunner } from '../util/exec.js';
import { AGENT_INSTRUCTION, RESOLVED_FILE, TASK_FILE, buildIssueTask, buildPullRequestTask } from './prompts.js';
import type { TaskContext, TaskOutcome } from './queue.js';

/** Files ovd writes into a worktree for the agent. They are never committed. */
const RESERVED_FILES = [TASK_FILE, RESOLVED_FILE];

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

/** Result of one agent run: a failure outcome, or the thread IDs the agent declared addressed. */
interface AgentRun {
  failure?: TaskOutcome;
  declaredThreadIds: string[];
}

/** Reads the IDs listed one per line in a file the agent wrote; a missing file lists none. */
async function readDeclaredThreadIds(file: string): Promise<string[]> {
  const text = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  return [...new Set(text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== ''))];
}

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

    const { failure } = await this.runAgentIn(path, buildIssueTask(repo, issue), payload, context);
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
    const remote = pr.isFork ? await this.forkRemote(pr) : undefined;
    const source = remote ?? 'origin';
    const branch = `${config.branchPrefix}pr-${pr.number}`;
    const path = join(this.deps.worktreeRoot, `pr-${pr.number}`);

    log(`Preparing worktree ${path} at ${pr.headRef}…`);
    await this.prepareWorktree(
      context,
      pr.headRef,
      {
        path,
        branch,
        startPoint: `${source}/${pr.headRef}`,
        reset: true,
      },
      remote,
    );

    const run = await this.runAgentIn(path, buildPullRequestTask(repo, pr), payload, context);
    if (run.failure) return run.failure;

    await git.commitAll(path, `Address feedback on #${pr.number}`);
    const ahead = await git.aheadCount(path, `${source}/${pr.headRef}`);
    this.checkpoint(context);
    let threadNote = '';
    if (ahead > 0) {
      log(`Pushing ${ahead} commit(s) to ${pr.headRef}…`);
      await git.push(path, pr.headRef, remote);
      threadNote = await this.resolveThreads(pr, run.declaredThreadIds, context);
    }
    const note = await this.cleanup(path, context);
    return {
      status: 'succeeded',
      message: `${ahead > 0 ? `Pushed ${ahead} commit(s) to ${pr.headRef}` : 'No changes were needed'}${threadNote}${note}`,
      url: pr.url,
    };
  }

  /** Points a remote at the fork a PR comes from; throws when maintainers cannot push to it. */
  private async forkRemote(pr: PullRequestDetail): Promise<string> {
    if (!pr.headRepo) throw new Error('The fork this pull request comes from no longer exists');
    if (!pr.maintainerCanModify) {
      throw new Error(
        `The fork ${pr.headRepo} does not allow maintainers to push; its owner must enable "Allow edits from maintainers"`,
      );
    }
    // GitHub owners cannot contain "--", so the first "--" separates owner from repo and the name is unique.
    const name = `ovd-fork-${pr.headRepo.replace('/', '--')}`;
    const url = await this.deps.git.repoUrl(pr.headRepo);
    await this.locked(() => this.deps.git.ensureRemote(name, url));
    return name;
  }

  /**
   * Resolves the review threads the agent declared addressed, once their fixes are pushed.
   * Only threads that are still open on the PR are touched; a failure is logged and does not fail the job.
   */
  private async resolveThreads(pr: PullRequestDetail, declaredIds: string[], context: TaskContext): Promise<string> {
    const open = new Set(pr.threads.map((thread) => thread.id));
    let resolved = 0;
    let failed = 0;
    for (const id of declaredIds) {
      if (!open.has(id)) {
        context.log(`Ignoring thread ${id}: it is not an open review thread on #${pr.number}`);
        continue;
      }
      try {
        await this.deps.github.resolveReviewThread(id);
        resolved++;
      } catch (error) {
        failed++;
        context.log(`Could not resolve thread ${id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (resolved > 0) context.log(`Resolved ${resolved} review thread(s).`);
    return [
      resolved > 0 ? `; resolved ${resolved} review thread(s)` : '',
      failed > 0 ? `; ${failed} review thread(s) could not be resolved` : '',
    ].join('');
  }

  /** Runs the agent on a task and reports a failure outcome, or the threads it declared addressed. */
  private async runAgentIn(path: string, task: string, payload: JobPayload, context: TaskContext): Promise<AgentRun> {
    const adapter = this.deps.getAgent(payload.agentId);
    if (!adapter) return { failure: { status: 'failed', message: `Unknown agent "${payload.agentId}"` }, declaredThreadIds: [] };
    const settings: AgentSettings = this.deps.config.agents[adapter.id] ?? {};
    const taskFile = join(path, TASK_FILE);

    this.checkpoint(context);
    // A worktree is created by git, so an untracked reserved file can only be a
    // leftover of an earlier run. A tracked one belongs to the repository and
    // must not be overwritten, deleted, or have that deletion committed.
    const tracked = await this.locked(async () => {
      for (const file of RESERVED_FILES) {
        if (await this.deps.git.isTracked(path, file)) return file;
      }
      // Ignored locally so that an agent running `git add -A` cannot commit them.
      for (const file of RESERVED_FILES) {
        await this.deps.git.excludeLocally(path, `/${file}`);
      }
      return undefined;
    });
    if (tracked) {
      return {
        failure: { status: 'failed', message: `The repository tracks a file named ${tracked}, which ovd reserves for its own use` },
        declaredThreadIds: [],
      };
    }
    const scratchDir = await mkdtemp(join(tmpdir(), 'ovd-run-'));
    let result;
    let declaredThreadIds: string[] = [];
    try {
      await writeFile(taskFile, task, 'utf8');
      context.log(`Running ${adapter.displayName}…`);
      result = await runAgent(
        adapter,
        { prompt: AGENT_INSTRUCTION, cwd: path, settings, scratchDir },
        { runner: this.deps.runner, signal: context.signal, onOutput: context.log },
      );
      declaredThreadIds = await readDeclaredThreadIds(join(path, RESOLVED_FILE));
    } finally {
      await Promise.all(
        RESERVED_FILES.map((file) => rm(join(path, file), { force: true, recursive: true }).catch(() => undefined)),
      );
      await rm(scratchDir, { recursive: true, force: true }).catch(() => undefined);
    }
    if (result.status === 'cancelled') return { failure: { status: 'cancelled', message: result.message }, declaredThreadIds: [] };
    if (result.status === 'failure') return { failure: { status: 'failed', message: result.message }, declaredThreadIds: [] };
    context.log(`${adapter.displayName} finished.`);
    return { declaredThreadIds };
  }

  private async prepareWorktree(
    context: TaskContext,
    fetchBranch: string,
    request: Parameters<GitApi['ensureWorktree']>[0],
    remote?: string,
  ): Promise<void> {
    await mkdir(this.deps.worktreeRoot, { recursive: true });
    await this.locked(async () => {
      this.checkpoint(context);
      await this.deps.git.fetch(fetchBranch, remote);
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
