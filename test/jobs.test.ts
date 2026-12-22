import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { claudeCode } from '../src/agents/claude-code.js';
import { parseConfig } from '../src/config/schema.js';
import { JobRunner, type JobDependencies } from '../src/core/jobs.js';
import { AGENT_INSTRUCTION, RESOLVED_FILE, TASK_FILE } from '../src/core/prompts.js';
import type { TaskContext } from '../src/core/queue.js';
import type { GitApi } from '../src/git/git.js';
import type { GitHubApi, Issue, PullRequestDetail } from '../src/github/types.js';
import type { ExecOptions, ExecResult, SpawnSpec } from '../src/util/exec.js';
import { fakeRunner } from './helpers.js';

const issue: Issue = {
  number: 7,
  title: 'Crash on empty input',
  body: 'It crashes.',
  author: 'octo',
  labels: ['bug'],
  url: 'https://github.com/acme/app/issues/7',
};

const pullRequest: PullRequestDetail = {
  number: 12,
  title: 'Add parser',
  body: 'Adds a parser.',
  author: 'octo',
  labels: [],
  isDraft: false,
  reviewState: 'changes_requested',
  checkStatus: 'failing',
  headRef: 'feature/parser',
  baseRef: 'main',
  headSha: 'abc',
  url: 'https://github.com/acme/app/pull/12',
  isFork: false,
  hasMergeConflicts: false,
  checks: [{ name: 'unit tests', state: 'failing', url: 'https://ci.test/1' }],
  reviews: [{ author: 'rev', state: 'CHANGES_REQUESTED', body: 'Please handle null.' }],
  comments: [],
  threads: [
    { id: 'PRRT_1', path: 'src/parser.ts', line: 10, comments: [{ author: 'rev', body: 'Null check here.' }] },
    { id: 'PRRT_2', path: 'src/parser.ts', line: 20, comments: [{ author: 'rev', body: 'Rename this.' }] },
  ],
};

let root: string;
let events: string[];
let logs: string[];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ovd-jobs-'));
  events = [];
  logs = [];
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function setup(options: {
  ahead?: number;
  existingPullRequest?: string;
  trackedFiles?: string[];
  git?: Partial<GitApi>;
  agent?: (spec: SpawnSpec, execOptions: ExecOptions) => Partial<ExecResult> | Promise<Partial<ExecResult>>;
  resolveThread?: (id: string) => Promise<void>;
  overrides?: Partial<JobDependencies>;
}) {
  const git: GitApi = {
    fetch: async (branch, remote) => void events.push(`fetch ${branch}${remote ? ` via ${remote}` : ''}`),
    ensureRemote: async (name, url) => void events.push(`remote ${name} ${url}`),
    repoUrl: async (slug) => `https://github.com/${slug}.git`,
    ensureWorktree: async (request) => {
      events.push(`worktree ${request.branch} from ${request.startPoint} reset=${request.reset}`);
      await mkdir(request.path, { recursive: true });
    },
    removeWorktree: async (path) => {
      events.push('remove worktree');
      rmSync(path, { recursive: true, force: true });
    },
    commitAll: async (_cwd, message) => {
      events.push(`commit ${message}`);
      return true;
    },
    isTracked: async (_cwd, file) => (options.trackedFiles ?? []).includes(file),
    excludeLocally: async (_cwd, pattern) => void events.push(`exclude ${pattern}`),
    aheadCount: async () => options.ahead ?? 1,
    push: async (_cwd, branch, remote) => void events.push(`push ${branch}${remote ? ` via ${remote}` : ''}`),
    ...options.git,
  };
  const github: GitHubApi = {
    listIssues: async () => [issue],
    getIssue: async () => issue,
    listPullRequests: async () => [pullRequest],
    unresolvedThreadCounts: async () => new Map(),
    getPullRequest: async () => pullRequest,
    findPullRequestForBranch: async () => options.existingPullRequest,
    createPullRequest: async (_repo, pr) => {
      events.push(`create pr ${pr.head} -> ${pr.base}: ${pr.title} | ${pr.body.split('\n')[0]}`);
      return 'https://github.com/acme/app/pull/99';
    },
    resolveReviewThread: async (id) => {
      events.push(`resolve ${id}`);
      await options.resolveThread?.(id);
    },
  };
  const agent = fakeRunner(options.agent);
  const jobs = new JobRunner({
    config: parseConfig({ agents: { 'claude-code': { model: 'opus' } } }),
    repo: 'acme/app',
    defaultBranch: 'main',
    worktreeRoot: root,
    github,
    git,
    getAgent: (id) => (id === claudeCode.id ? claudeCode : undefined),
    runner: agent.runner,
    ...options.overrides,
  });
  const controller = new AbortController();
  const context: TaskContext = { signal: controller.signal, log: (text) => void logs.push(text) };
  return { jobs, agent, context, controller };
}

describe('JobRunner: issue to pull request', () => {
  it('runs the agent in an isolated worktree, pushes the branch and opens a PR', async () => {
    let taskFileSeenByAgent = '';
    const { jobs, agent, context } = setup({
      agent: (spec, execOptions) => {
        taskFileSeenByAgent = readFileSync(join(spec.cwd ?? '', TASK_FILE), 'utf8');
        execOptions.onOutput?.('{"type":"result","result":"Fixed it","is_error":false}\n', 'stdout');
        return {};
      },
    });

    const outcome = await jobs.run({ kind: 'issue', number: 7, agentId: 'claude-code' }, context);

    expect(outcome).toEqual({
      status: 'succeeded',
      message: 'Pull request: https://github.com/acme/app/pull/99',
      url: 'https://github.com/acme/app/pull/99',
    });
    expect(events).toEqual([
      'fetch main',
      'worktree ovd/issue-7 from origin/main reset=false',
      'exclude /.ovd-task.md',
      'exclude /.ovd-resolved.txt',
      'commit Resolve #7: Crash on empty input',
      'push ovd/issue-7',
      'create pr ovd/issue-7 -> main: Crash on empty input | Closes #7',
      'remove worktree',
    ]);

    const worktree = join(root, 'issue-7');
    expect(agent.calls).toHaveLength(1);
    expect(agent.calls[0]).toMatchObject({ command: 'claude', cwd: worktree });
    expect(agent.calls[0]?.args.slice(0, 2)).toEqual(['-p', AGENT_INSTRUCTION]);
    expect(agent.calls[0]?.args).toContain('opus');
    expect(taskFileSeenByAgent).toContain('Crash on empty input');
    expect(taskFileSeenByAgent).toContain('```text\nIt crashes.\n```');
    expect(logs).toContain('✓ Fixed it');
  });

  it('reuses an existing pull request for the branch', async () => {
    const { jobs, context } = setup({ existingPullRequest: 'https://github.com/acme/app/pull/5' });
    const outcome = await jobs.run({ kind: 'issue', number: 7, agentId: 'claude-code' }, context);
    expect(outcome.url).toBe('https://github.com/acme/app/pull/5');
    expect(events.some((event) => event.startsWith('create pr'))).toBe(false);
  });

  it('fails without pushing when the agent changed nothing', async () => {
    const { jobs, context } = setup({ ahead: 0 });
    const outcome = await jobs.run({ kind: 'issue', number: 7, agentId: 'claude-code' }, context);
    expect(outcome.status).toBe('failed');
    expect(events.some((event) => event.startsWith('push'))).toBe(false);
  });

  it('fails, removes the task file and keeps the worktree when the agent exits non-zero', async () => {
    const { jobs, context } = setup({ agent: () => ({ code: 2 }) });
    const outcome = await jobs.run({ kind: 'issue', number: 7, agentId: 'claude-code' }, context);

    expect(outcome).toEqual({ status: 'failed', message: 'Claude Code exited with code 2' });
    expect(events).not.toContain('remove worktree');
    expect(existsSync(join(root, 'issue-7'))).toBe(true);
    expect(existsSync(join(root, 'issue-7', TASK_FILE))).toBe(false);
    expect(events.some((event) => event.startsWith('commit'))).toBe(false);
  });

  it('reports cancellation when aborted while the agent runs', async () => {
    const { jobs, context, controller } = setup({
      agent: () => {
        controller.abort();
        return { code: null };
      },
    });
    const outcome = await jobs.run({ kind: 'issue', number: 7, agentId: 'claude-code' }, context);
    expect(outcome.status).toBe('cancelled');
    expect(events.some((event) => event.startsWith('push'))).toBe(false);
  });

  it('leaves a task file tracked by the repository alone and fails', async () => {
    const { jobs, agent, context } = setup({
      trackedFiles: [TASK_FILE],
      git: {
        ensureWorktree: async (request) => {
          await mkdir(request.path, { recursive: true });
          writeFileSync(join(request.path, TASK_FILE), 'project notes\n');
        },
      },
    });
    const outcome = await jobs.run({ kind: 'issue', number: 7, agentId: 'claude-code' }, context);

    expect(outcome.status).toBe('failed');
    expect(outcome.message).toContain(TASK_FILE);
    expect(agent.calls).toHaveLength(0);
    expect(readFileSync(join(root, 'issue-7', TASK_FILE), 'utf8')).toBe('project notes\n');
    expect(events.some((event) => event.startsWith('commit'))).toBe(false);
  });

  it('does not open a pull request when cancelled during the push', async () => {
    const { jobs, context, controller } = setup({
      git: { push: async () => controller.abort() },
    });
    const outcome = await jobs.run({ kind: 'issue', number: 7, agentId: 'claude-code' }, context);
    expect(outcome.status).toBe('cancelled');
    expect(events.some((event) => event.startsWith('create pr'))).toBe(false);
  });

  it('reports a worktree that could not be removed after a successful run', async () => {
    const { jobs, context } = setup({
      git: {
        removeWorktree: async () => {
          throw new Error('worktree is locked');
        },
      },
    });
    const outcome = await jobs.run({ kind: 'issue', number: 7, agentId: 'claude-code' }, context);
    expect(outcome.status).toBe('succeeded');
    expect(outcome.message).toContain('could not be removed');
    expect(logs.some((line) => line.includes('worktree is locked'))).toBe(true);
  });

  it('fails for an unknown agent', async () => {
    const { jobs, context } = setup({});
    const outcome = await jobs.run({ kind: 'issue', number: 7, agentId: 'nope' }, context);
    expect(outcome).toEqual({ status: 'failed', message: 'Unknown agent "nope"' });
  });
});

describe('JobRunner: driving a pull request', () => {
  it('resets the worktree to the PR head, passes the feedback to the agent and pushes to the PR branch', async () => {
    let task = '';
    const { jobs, context } = setup({
      ahead: 2,
      agent: (spec) => {
        task = readFileSync(join(spec.cwd ?? '', TASK_FILE), 'utf8');
        return {};
      },
    });

    const outcome = await jobs.run({ kind: 'pr', number: 12, agentId: 'claude-code' }, context);

    expect(outcome).toEqual({
      status: 'succeeded',
      message: 'Pushed 2 commit(s) to feature/parser',
      url: pullRequest.url,
    });
    expect(events).toEqual([
      'fetch feature/parser',
      'worktree ovd/pr-12 from origin/feature/parser reset=true',
      'exclude /.ovd-task.md',
      'exclude /.ovd-resolved.txt',
      'commit Address feedback on #12',
      'push feature/parser',
      'remove worktree',
    ]);
    expect(task).toContain('unit tests (https://ci.test/1)');
    expect(task).toContain('src/parser.ts:10');
    expect(task).toContain('```text\nNull check here.\n```');
    expect(task).toContain('```text\nPlease handle null.\n```');
  });

  it('succeeds without pushing when nothing needed to change', async () => {
    const { jobs, context } = setup({ ahead: 0 });
    const outcome = await jobs.run({ kind: 'pr', number: 12, agentId: 'claude-code' }, context);
    expect(outcome).toMatchObject({ status: 'succeeded', message: 'No changes were needed' });
    expect(events.some((event) => event.startsWith('push'))).toBe(false);
  });

  it('resolves only the open threads the agent declared, after pushing', async () => {
    const { jobs, context } = setup({
      ahead: 1,
      agent: (spec) => {
        writeFileSync(join(spec.cwd ?? '', RESOLVED_FILE), 'PRRT_1\nPRRT_UNKNOWN\n');
        return {};
      },
    });

    const outcome = await jobs.run({ kind: 'pr', number: 12, agentId: 'claude-code' }, context);

    expect(outcome).toEqual({
      status: 'succeeded',
      message: 'Pushed 1 commit(s) to feature/parser; resolved 1 review thread(s)',
      url: pullRequest.url,
    });
    expect(events.filter((event) => event.startsWith('resolve'))).toEqual(['resolve PRRT_1']);
    expect(events.indexOf('push feature/parser')).toBeLessThan(events.indexOf('resolve PRRT_1'));
    expect(logs).toContain('Ignoring thread PRRT_UNKNOWN: it is not an open review thread on #12');
  });

  it('discards the declared threads when the agent exits non-zero', async () => {
    const { jobs, context } = setup({
      ahead: 1,
      agent: (spec) => {
        writeFileSync(join(spec.cwd ?? '', RESOLVED_FILE), 'PRRT_1\n');
        return { code: 2 };
      },
    });

    const outcome = await jobs.run({ kind: 'pr', number: 12, agentId: 'claude-code' }, context);

    expect(outcome).toEqual({ status: 'failed', message: 'Claude Code exited with code 2' });
    expect(events.some((event) => event.startsWith('push'))).toBe(false);
    expect(events.some((event) => event.startsWith('resolve'))).toBe(false);
  });

  it('reports the declaration read error when the agent leaves a directory in its place', async () => {
    const { jobs, context } = setup({
      ahead: 1,
      agent: (spec) => {
        mkdirSync(join(spec.cwd ?? '', RESOLVED_FILE));
        return {};
      },
    });

    const outcome = await jobs.run({ kind: 'pr', number: 12, agentId: 'claude-code' }, context);

    expect(outcome).toMatchObject({ status: 'failed', message: expect.stringContaining('EISDIR: illegal operation on a directory, read') });
    expect(events.some((event) => event.startsWith('push'))).toBe(false);
  });

  it('does not resolve anything when no commit was pushed', async () => {
    const { jobs, context } = setup({
      ahead: 0,
      agent: (spec) => {
        writeFileSync(join(spec.cwd ?? '', RESOLVED_FILE), 'PRRT_1\n');
        return {};
      },
    });

    const outcome = await jobs.run({ kind: 'pr', number: 12, agentId: 'claude-code' }, context);

    expect(outcome).toMatchObject({ status: 'succeeded', message: 'No changes were needed' });
    expect(events.some((event) => event.startsWith('resolve'))).toBe(false);
  });

  it('keeps the job successful when a thread cannot be resolved', async () => {
    const { jobs, context } = setup({
      ahead: 1,
      resolveThread: async (id) => {
        if (id === 'PRRT_1') throw new Error('forbidden');
      },
      agent: (spec) => {
        writeFileSync(join(spec.cwd ?? '', RESOLVED_FILE), 'PRRT_1\nPRRT_2\n');
        return {};
      },
    });

    const outcome = await jobs.run({ kind: 'pr', number: 12, agentId: 'claude-code' }, context);

    expect(outcome).toEqual({
      status: 'succeeded',
      message: 'Pushed 1 commit(s) to feature/parser; resolved 1 review thread(s); 1 review thread(s) could not be resolved',
      url: pullRequest.url,
    });
    expect(events).toContain('resolve PRRT_2');
    expect(logs.some((line) => line.includes('forbidden'))).toBe(true);
  });

  it('drives a fork PR through a remote for the fork when maintainers can push to it', async () => {
    const { jobs, context, agent } = setup({
      ahead: 1,
      overrides: {
        github: {
          getPullRequest: async () => ({
            ...pullRequest,
            isFork: true,
            headRepo: 'octo/app',
            maintainerCanModify: true,
          }),
        } as unknown as GitHubApi,
      },
    });
    const outcome = await jobs.run({ kind: 'pr', number: 12, agentId: 'claude-code' }, context);

    expect(outcome).toEqual({
      status: 'succeeded',
      message: 'Pushed 1 commit(s) to feature/parser',
      url: pullRequest.url,
    });
    expect(events).toEqual([
      'remote ovd-fork-octo--app https://github.com/octo/app.git',
      'fetch feature/parser via ovd-fork-octo--app',
      'worktree ovd/pr-12 from ovd-fork-octo--app/feature/parser reset=true',
      'exclude /.ovd-task.md',
      'exclude /.ovd-resolved.txt',
      'commit Address feedback on #12',
      'push feature/parser via ovd-fork-octo--app',
      'remove worktree',
    ]);
    expect(agent.calls).toHaveLength(1);
  });

  it('refuses a fork whose owner does not let maintainers push, before running the agent', async () => {
    const { jobs, context, agent } = setup({
      overrides: {
        github: {
          getPullRequest: async () => ({
            ...pullRequest,
            isFork: true,
            headRepo: 'octo/app',
            maintainerCanModify: false,
          }),
        } as unknown as GitHubApi,
      },
    });
    const outcome = await jobs.run({ kind: 'pr', number: 12, agentId: 'claude-code' }, context);

    expect(outcome.status).toBe('failed');
    expect(outcome.message).toContain('Allow edits from maintainers');
    expect(agent.calls).toHaveLength(0);
    expect(events.some((event) => event.startsWith('fetch'))).toBe(false);
  });
});
