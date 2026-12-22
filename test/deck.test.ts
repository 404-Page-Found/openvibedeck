import { describe, expect, it } from 'vitest';
import { parseConfig } from '../src/config/schema.js';
import { Deck, type DeckOptions } from '../src/core/deck.js';
import { shouldAutoDrive } from '../src/core/drive-policy.js';
import type { JobPayload } from '../src/core/jobs.js';
import type { GitHubApi, PullRequest } from '../src/github/types.js';

const pr = (number: number, overrides: Partial<PullRequest> = {}): PullRequest => ({
  number,
  title: `PR ${number}`,
  author: 'alice',
  labels: ['agent'],
  isDraft: false,
  reviewState: 'changes_requested',
  checkStatus: 'passing',
  headRef: `branch-${number}`,
  baseRef: 'main',
  headSha: 'abc',
  url: `https://github.com/acme/app/pull/${number}`,
  isFork: false,
  hasMergeConflicts: false,
  ...overrides,
});

function setup(rawConfig: object, pullRequests: PullRequest[]) {
  const state = { pullRequests, clock: 1000 };
  const ran: JobPayload[] = [];
  const options: DeckOptions = {
    config: parseConfig(rawConfig),
    repo: 'acme/app',
    github: {
      listIssues: async () => [],
      listPullRequests: async () => state.pullRequests,
    } as unknown as GitHubApi,
    runJob: async (payload) => {
      ran.push(payload);
      return { status: 'succeeded' };
    },
    agentIds: ['claude-code', 'codex'],
    now: () => state.clock,
  };
  return { deck: new Deck(options), ran, state };
}

const autoConfig = { mode: 'auto', filters: { pullRequests: { labels: ['agent'] } } };

describe('Deck', () => {
  it('auto mode queues PRs that match the filters, and only those', async () => {
    const { deck, ran } = setup(autoConfig, [pr(1), pr(2, { labels: [] }), pr(3, { isFork: true }), pr(4)]);
    await deck.refresh();
    await deck.queue.idle();

    expect(ran).toEqual([
      { kind: 'pr', number: 4, agentId: 'claude-code' },
      { kind: 'pr', number: 1, agentId: 'claude-code' },
    ]);
    expect(deck.filteredPullRequests().map((item) => item.number)).toEqual([4, 3, 1]);
  });

  it('asks GitHub for filter matches beyond the newest PRs and merges both lists', async () => {
    const { deck } = setup({ filters: { pullRequests: { authors: ['alice'], labels: ['agent'] } } }, []);
    const queries: unknown[] = [];
    (deck as unknown as { options: DeckOptions }).options.github.listPullRequests = async (_repo, _limit, query) => {
      queries.push(query);
      return query ? [pr(5), pr(90)] : [pr(100, { author: 'bob' }), pr(90)];
    };
    await deck.refresh();

    expect(queries).toEqual(expect.arrayContaining([undefined, { author: 'alice', labels: ['agent'] }]));
    expect(deck.pullRequests.map((item) => item.number)).toEqual([100, 90, 5]);
    expect(deck.filteredPullRequests().map((item) => item.number)).toEqual([90, 5]);
  });

  it('loads thread counts once per refresh and keeps the lists when the count lookup fails', async () => {
    const { deck } = setup({ filters: { pullRequests: { labels: ['agent'] } } }, []);
    const options = (deck as unknown as { options: DeckOptions }).options;
    options.github.listPullRequests = async (_repo, _limit, query) => (query ? [pr(5)] : [pr(100), pr(90)]);
    let countedNumbers: number[] = [];
    options.github.unresolvedThreadCounts = async (_repo, numbers) => {
      countedNumbers = numbers;
      return new Map([[100, 3]]);
    };

    await deck.refresh();
    expect(countedNumbers).toEqual([100, 90, 5]);
    expect(deck.pullRequests.map((item) => [item.number, item.unresolvedThreads])).toEqual([
      [100, 3],
      [90, undefined],
      [5, undefined],
    ]);

    options.github.unresolvedThreadCounts = async () => {
      throw new Error('graphql down');
    };
    await deck.refresh();
    expect(deck.error).toBeUndefined();
    expect(deck.pullRequests.map((item) => item.number)).toEqual([100, 90, 5]);
  });

  it('manual mode queues nothing until the user adds a PR', async () => {
    const { deck, ran } = setup({ ...autoConfig, mode: 'manual' }, [pr(1), pr(2)]);
    await deck.refresh();
    await deck.queue.idle();
    expect(ran).toEqual([]);

    deck.setAgent('codex');
    deck.enqueuePullRequest(pr(2));
    await deck.queue.idle();
    expect(ran).toEqual([{ kind: 'pr', number: 2, agentId: 'codex' }]);
  });

  it('auto mode does not drive an unchanged PR again, but does after a new review', async () => {
    const { deck, ran, state } = setup(autoConfig, [pr(1)]);
    await deck.refresh();
    await deck.queue.idle();

    state.clock = 2000;
    await deck.refresh();
    await deck.queue.idle();
    expect(ran).toHaveLength(1);

    state.clock = 5000;
    state.pullRequests = [pr(1, { latestReviewAt: new Date(4000).toISOString() })];
    await deck.refresh();
    await deck.queue.idle();
    expect(ran).toHaveLength(2);
  });

  it('auto mode stops re-driving a PR with failing checks after maxAutoAttempts', async () => {
    const { deck, ran, state } = setup({ ...autoConfig, maxAutoAttempts: 2 }, [pr(1, { checkStatus: 'failing' })]);
    for (let round = 0; round < 5; round += 1) {
      state.clock += 1000;
      await deck.refresh();
      await deck.queue.idle();
    }
    expect(ran).toHaveLength(2);
  });

  it('auto mode re-drives a PR for a review submitted while the agent was running', async () => {
    const { deck, ran, state } = setup(autoConfig, [pr(1)]);
    const options = (deck as unknown as { options: DeckOptions }).options;
    options.runJob = async (payload) => {
      ran.push(payload);
      state.clock += 5000;
      return { status: 'succeeded' };
    };
    await deck.refresh();
    await deck.queue.idle();
    expect(ran).toHaveLength(1);

    // Started at 1000, finished at 6000; the review arrived in between.
    state.clock = 7000;
    state.pullRequests = [pr(1, { latestReviewAt: new Date(3000).toISOString() })];
    await deck.refresh();
    await deck.queue.idle();
    expect(ran).toHaveLength(2);
  });

  it('auto mode does not queue a cancelled PR straight back', async () => {
    const { deck, ran, state } = setup({ ...autoConfig, concurrency: 1 }, [pr(1), pr(2)]);
    const options = (deck as unknown as { options: DeckOptions }).options;
    options.runJob = (payload, { signal }) =>
      new Promise((resolve) => {
        ran.push(payload);
        signal.addEventListener('abort', () => resolve({ status: 'cancelled' }));
      });
    await deck.refresh();
    deck.queue.cancelAll(); // PR 2 while running, PR 1 while still waiting
    await deck.queue.idle();
    expect(ran).toHaveLength(1);

    state.clock = 2000;
    await deck.refresh();
    await deck.queue.idle();
    expect(ran).toHaveLength(1);
    expect(deck.queue.list().map((task) => task.status)).toEqual(['cancelled', 'cancelled']);
  });

  it('a refresh still in flight when the deck is stopped queues nothing', async () => {
    const { deck, ran } = setup(autoConfig, [pr(1)]);
    const refreshing = deck.refresh();
    deck.stop();
    await refreshing;
    await deck.queue.idle();
    expect(ran).toEqual([]);
    expect(deck.pullRequests).toHaveLength(1);
  });

  it('switching to auto mode refreshes and queues matching PRs', async () => {
    const { deck, ran } = setup({ ...autoConfig, mode: 'manual' }, [pr(1)]);
    deck.setMode('auto');
    await new Promise((resolve) => setImmediate(resolve));
    await deck.queue.idle();
    expect(ran).toHaveLength(1);
  });

  it('respects the configured concurrency', async () => {
    let active = 0;
    let peak = 0;
    const { deck } = setup({ concurrency: 2 }, []);
    const slow = new Deck({
      ...(deck as unknown as { options: DeckOptions }).options,
      runJob: async () => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active -= 1;
        return { status: 'succeeded' };
      },
    });
    for (let number = 1; number <= 6; number += 1) slow.enqueuePullRequest(pr(number));
    await slow.queue.idle();
    expect(peak).toBe(2);
  });

  it('records a GitHub failure instead of throwing', async () => {
    const { deck } = setup({}, []);
    (deck as unknown as { options: DeckOptions }).options.github.listPullRequests = async () => {
      throw new Error('rate limited');
    };
    await deck.refresh();
    expect(deck.error).toBe('rate limited');
    expect(deck.loading).toBe(false);
  });

  it('cycles through the available agents', () => {
    const { deck } = setup({}, []);
    deck.cycleAgent();
    expect(deck.agentId).toBe('codex');
    deck.cycleAgent();
    expect(deck.agentId).toBe('claude-code');
  });
});

describe('shouldAutoDrive', () => {
  it('drives a PR the first time, never a fork', () => {
    expect(shouldAutoDrive(pr(1), undefined, 3)).toBe(true);
    expect(shouldAutoDrive(pr(1, { isFork: true }), undefined, 3)).toBe(false);
  });

  it('re-drives only for a newer review or failing checks, within the attempt limit', () => {
    const at = Date.parse('2026-01-02T00:00:00Z');
    const record = { drivenAt: at + 60_000, feedbackSeenAt: at, attempts: 1 };
    expect(shouldAutoDrive(pr(1), record, 3)).toBe(false);
    expect(shouldAutoDrive(pr(1, { latestReviewAt: '2026-01-01T00:00:00Z' }), record, 3)).toBe(false);
    expect(shouldAutoDrive(pr(1, { latestReviewAt: '2026-01-02T00:00:30Z' }), record, 3)).toBe(true);
    expect(shouldAutoDrive(pr(1, { checkStatus: 'failing' }), record, 3)).toBe(true);
    expect(shouldAutoDrive(pr(1, { checkStatus: 'failing' }), { ...record, attempts: 3 }, 3)).toBe(false);
  });
});
