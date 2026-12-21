import { EventEmitter } from 'node:events';
import type { Config, Mode } from '../config/schema.js';
import type { GitHubApi, Issue, PullRequest } from '../github/types.js';
import { shouldAutoDrive, type DriveRecord } from './drive-policy.js';
import { matchesPullRequestFilter, toPullRequestQuery } from './filters.js';
import type { JobPayload } from './jobs.js';
import { TaskQueue, type Task, type TaskRunner } from './queue.js';

export interface DeckOptions {
  config: Config;
  repo: string;
  github: GitHubApi;
  runJob: (payload: JobPayload, context: Parameters<TaskRunner<JobPayload>>[1]) => ReturnType<TaskRunner<JobPayload>>;
  /** Ids of the selectable agents, in display order. */
  agentIds: string[];
  now?: () => number;
}

export const issueKey = (number: number): string => `issue:${number}`;
export const pullRequestKey = (number: number): string => `pr:${number}`;

/**
 * Application state behind the TUI: the fetched issues and PRs, the work queue,
 * and the auto/manual driving mode. Emits `change` when anything is updated.
 */
export class Deck extends EventEmitter {
  readonly queue: TaskQueue<JobPayload>;
  readonly repo: string;
  issues: Issue[] = [];
  pullRequests: PullRequest[] = [];
  loading = false;
  error: string | undefined;
  lastRefreshAt: number | undefined;
  mode: Mode;
  agentId: string;

  private readonly options: DeckOptions;
  private readonly now: () => number;
  private readonly driveRecords = new Map<number, DriveRecord>();
  private timer: NodeJS.Timeout | undefined;
  private stopped = false;

  constructor(options: DeckOptions) {
    super();
    this.options = options;
    this.repo = options.repo;
    this.now = options.now ?? Date.now;
    this.mode = options.config.mode;
    this.agentId = options.config.defaultAgent;
    this.queue = new TaskQueue<JobPayload>({
      concurrency: options.config.concurrency,
      now: this.now,
      run: (task, context) => options.runJob(task.payload, context),
    });
    // Every finished PR task is recorded, including cancelled ones (even those
    // cancelled while waiting), so auto mode does not immediately re-queue them.
    this.queue.on('settled', (task: Task<JobPayload>) => {
      if (task.payload.kind !== 'pr') return;
      const finishedAt = task.finishedAt ?? this.now();
      this.driveRecords.set(task.payload.number, {
        drivenAt: finishedAt,
        feedbackSeenAt: task.startedAt ?? finishedAt,
        attempts: (this.driveRecords.get(task.payload.number)?.attempts ?? 0) + 1,
      });
    });
    this.queue.on('change', () => this.emit('change'));
  }

  get agentIds(): string[] {
    return this.options.agentIds;
  }

  /** Open PRs that match the configured filters. */
  filteredPullRequests(): PullRequest[] {
    const filter = this.options.config.filters.pullRequests;
    return this.pullRequests.filter((pr) => matchesPullRequestFilter(pr, filter));
  }

  /** Starts polling GitHub. */
  start(): void {
    this.stopped = false;
    if (this.timer) clearInterval(this.timer);
    void this.refresh();
    this.timer = setInterval(
      () => void this.refresh(),
      this.options.config.pollIntervalSeconds * 1000,
    );
    this.timer.unref();
  }

  /** Stops polling. A refresh that is still in flight no longer queues anything. */
  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Reloads issues and PRs; in auto mode also queues matching PRs. */
  async refresh(): Promise<void> {
    if (this.loading) return;
    const { config, github } = this.options;
    const startedAt = this.now();
    this.loading = true;
    this.emit('change');
    try {
      // The newest PRs alone can miss every match in a busy repository, so the
      // filter is also sent to GitHub and both result sets are merged.
      const query = toPullRequestQuery(config.filters.pullRequests);
      const [issues, recent, matching] = await Promise.all([
        github.listIssues(this.repo, { ...config.filters.issues, limit: config.listLimit }),
        github.listPullRequests(this.repo, config.listLimit),
        query ? github.listPullRequests(this.repo, config.listLimit, query) : [],
      ]);
      const merged = new Map([...recent, ...matching].map((pr) => [pr.number, pr]));
      const threadCounts = await this.loadThreadCounts([...merged.keys()]);
      this.issues = issues;
      this.pullRequests = [...merged.values()]
        .map((pr) => ({ ...pr, unresolvedThreads: threadCounts.get(pr.number) }))
        .sort((a, b) => b.number - a.number);
      this.error = undefined;
      this.lastRefreshAt = this.now();
      if (this.mode === 'auto' && !this.stopped) this.autoEnqueue(startedAt);
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
    } finally {
      this.loading = false;
      this.emit('change');
    }
  }

  /** Counts are optional, so a failed lookup leaves them blank instead of dropping the lists. */
  private async loadThreadCounts(numbers: number[]): Promise<Map<number, number>> {
    try {
      return await this.options.github.unresolvedThreadCounts(this.repo, numbers);
    } catch {
      return new Map();
    }
  }

  enqueueIssue(issue: Issue): Task<JobPayload> {
    return this.queue.add({
      key: issueKey(issue.number),
      title: `Issue #${issue.number}: ${issue.title}`,
      payload: { kind: 'issue', number: issue.number, agentId: this.agentId },
    });
  }

  enqueuePullRequest(pr: PullRequest): Task<JobPayload> {
    return this.queue.add({
      key: pullRequestKey(pr.number),
      title: `PR #${pr.number}: ${pr.title}`,
      payload: { kind: 'pr', number: pr.number, agentId: this.agentId },
    });
  }

  setMode(mode: Mode): void {
    this.mode = mode;
    this.emit('change');
    if (mode === 'auto') void this.refresh();
  }

  setAgent(agentId: string): void {
    this.agentId = agentId;
    this.emit('change');
  }

  cycleAgent(): void {
    const ids = this.agentIds;
    if (ids.length === 0) return;
    this.setAgent(ids[(ids.indexOf(this.agentId) + 1) % ids.length] ?? this.agentId);
  }

  /**
   * Queues every filtered PR that needs driving. `fetchedAt` is when the PR
   * data was requested: PRs driven after that are skipped because the data
   * predates the agent's push.
   */
  private autoEnqueue(fetchedAt: number): void {
    for (const pr of this.filteredPullRequests()) {
      const record = this.driveRecords.get(pr.number);
      if (this.queue.isActive(pullRequestKey(pr.number))) continue;
      if (record && record.drivenAt >= fetchedAt) continue;
      if (shouldAutoDrive(pr, record, this.options.config.maxAutoAttempts)) {
        this.enqueuePullRequest(pr);
      }
    }
  }
}
