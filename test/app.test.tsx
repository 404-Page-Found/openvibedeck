import { render } from 'ink-testing-library';
import { describe, expect, it } from 'vitest';
import { parseConfig } from '../src/config/schema.js';
import { Deck } from '../src/core/deck.js';
import type { TaskOutcome } from '../src/core/queue.js';
import type { GitHubApi, Issue, PullRequest } from '../src/github/types.js';
import { App } from '../src/tui/App.js';
import { cleanLine, formatDuration, truncate, windowStart } from '../src/tui/format.js';

const issue: Issue = { number: 7, title: 'Crash on empty input', body: '', author: 'octo', labels: ['bug'], url: 'u' };
const pullRequest = (number: number, labels: string[]): PullRequest => ({
  number,
  title: `Pull ${number}`,
  author: 'alice',
  labels,
  isDraft: false,
  reviewState: 'changes_requested',
  checkStatus: 'failing',
  headRef: 'b',
  baseRef: 'main',
  headSha: 's',
  url: 'u',
  isFork: false,
});

const tick = (milliseconds = 120) => new Promise((resolve) => setTimeout(resolve, milliseconds));

async function setup() {
  let finish: (outcome: TaskOutcome) => void = () => undefined;
  const deck = new Deck({
    config: parseConfig({ filters: { pullRequests: { labels: ['agent'] } } }),
    repo: 'acme/app',
    github: {
      listIssues: async () => [issue],
      listPullRequests: async () => [pullRequest(1, ['agent']), pullRequest(2, [])],
    } as unknown as GitHubApi,
    runJob: (_payload, { log, signal }) =>
      new Promise<TaskOutcome>((resolve) => {
        log('agent says \u001b[31mhello\u001b[0m');
        finish = resolve;
        signal.addEventListener('abort', () => resolve({ status: 'cancelled' }));
      }),
    agentIds: ['claude-code', 'codex'],
  });
  await deck.refresh();
  const app = render(<App deck={deck} />);
  await tick();
  const press = async (keys: string) => {
    app.stdin.write(keys);
    await tick();
  };
  return { deck, app, press, finish: (outcome: TaskOutcome) => finish(outcome) };
}

describe('App', () => {
  it('starts an issue, shows its log in the queue view, and supports cancel and retry', async () => {
    const { deck, app, press } = await setup();
    expect(app.lastFrame()).toContain('acme/app');
    expect(app.lastFrame()).toContain('#7');
    expect(app.lastFrame()).toContain('Crash on empty input');

    await press('\r');
    expect(deck.queue.get('issue:7')?.status).toBe('running');

    await press('3');
    expect(app.lastFrame()).toContain('Issue #7');
    expect(app.lastFrame()).toContain('agent says hello');
    expect(app.lastFrame()).toContain('running 1/2');

    await press('c');
    expect(deck.queue.get('issue:7')?.status).toBe('cancelled');
    expect(app.lastFrame()).toContain('cancelled');

    await press('r');
    expect(deck.queue.get('issue:7')).toMatchObject({ status: 'running', attempts: 2 });
    deck.queue.cancelAll();
    app.unmount();
  });

  it('lists filtered PRs, toggles all PRs, and adds a PR to the driving queue', async () => {
    const { deck, app, press } = await setup();
    await press('2');
    expect(app.lastFrame()).toContain('1 of 2 match the filters');
    expect(app.lastFrame()).toContain('Pull 1');
    expect(app.lastFrame()).not.toContain('Pull 2');
    expect(app.lastFrame()).toContain('changes');
    expect(app.lastFrame()).toContain('failing');

    await press('v');
    expect(app.lastFrame()).toContain('Pull 2');

    await press('\r');
    expect(deck.queue.get('pr:2')?.status).toBe('running');
    deck.queue.cancelAll();
    app.unmount();
  });

  it('changes mode, agent and concurrency from the keyboard', async () => {
    const { deck, app, press } = await setup();
    await press('a');
    expect(deck.agentId).toBe('codex');
    await press('+');
    expect(deck.queue.concurrency).toBe(3);
    await press('-');
    await press('-');
    await press('-');
    expect(deck.queue.concurrency).toBe(1);
    await press('m');
    expect(deck.mode).toBe('auto');
    await tick();
    expect(deck.queue.get('pr:1')).toBeDefined();
    expect(deck.queue.get('pr:2')).toBeUndefined();
    deck.queue.cancelAll();
    app.unmount();
  });
});

describe('format helpers', () => {
  it('strips escape sequences and control characters', () => {
    expect(cleanLine('\u001b[1;32mok\u001b[0m\tdone\r\u0007')).toBe('ok  done');
    expect(cleanLine('\u001b]0;title\u0007text')).toBe('text');
  });

  it('truncates, windows and formats durations', () => {
    expect(truncate('abcdef', 4)).toBe('abc…');
    expect(truncate('abc', 4)).toBe('abc');
    expect(windowStart(0, 100, 10)).toBe(0);
    expect(windowStart(50, 100, 10)).toBe(45);
    expect(windowStart(99, 100, 10)).toBe(90);
    expect(windowStart(3, 5, 10)).toBe(0);
    expect(formatDuration(65_000)).toBe('1:05');
    expect(formatDuration(3_725_000)).toBe('1h02m');
  });
});
