import { render } from 'ink-testing-library';
import { describe, expect, it } from 'vitest';
import { parseConfig } from '../src/config/schema.js';
import { Deck } from '../src/core/deck.js';
import type { TaskOutcome } from '../src/core/queue.js';
import type { GitHubApi, Issue, PullRequest } from '../src/github/types.js';
import { App } from '../src/tui/App.js';
import { cleanLine, formatDuration, pad, truncate, windowStart } from '../src/tui/format.js';

const issue: Issue = {
  number: 7,
  title: 'Crash on \u001b[2Jempty\u0007 input',
  body: '',
  author: 'octo',
  labels: ['bug'],
  url: 'https://github.com/acme/app/issues/7',
};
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
  url: `https://github.com/acme/app/pull/${number}`,
  isFork: false,
  hasMergeConflicts: false,
});

const tick = (milliseconds = 120) => new Promise((resolve) => setTimeout(resolve, milliseconds));

async function setup(openUrl: (url: string) => Promise<void> = async () => undefined) {
  let finish: (outcome: TaskOutcome) => void = () => undefined;
  const deck = new Deck({
    config: parseConfig({ filters: { pullRequests: { labels: ['agent'] } } }),
    repo: 'acme/app',
    github: {
      listIssues: async () => [issue],
      listPullRequests: async () => [{ ...pullRequest(1, ['agent']), hasMergeConflicts: true }, pullRequest(2, [])],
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
  const app = render(<App deck={deck} openUrl={openUrl} />);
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
    // Escape sequences in GitHub text are stripped rather than sent to the terminal.
    expect(app.lastFrame()).toContain('Crash on empty input');

    await press('\r');
    expect(deck.queue.get('issue:7')?.status).toBe('running');
    await press('\r');
    expect(app.lastFrame()).toContain('Issue #7 is already running');

    await press('3');
    expect(app.lastFrame()).toContain('Issue #7: Crash on empty input');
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

  it('does not rerun an issue that already succeeded when Enter is pressed again', async () => {
    const { deck, app, press, finish } = await setup();
    await press('\r');
    finish({ status: 'succeeded' });
    await tick();
    expect(deck.queue.get('issue:7')?.status).toBe('succeeded');

    await press('\r');
    expect(deck.queue.get('issue:7')).toMatchObject({ status: 'succeeded', attempts: 1 });
    expect(app.lastFrame()).toContain('already succeeded');
    app.unmount();
  });

  it('shows the newest log lines of the next task after a scrolled-back task is removed', async () => {
    const { deck, app, press, finish } = await setup();
    await press('\r');
    deck.queue.get('issue:7')?.logs.push(...Array.from({ length: 200 }, (_, index) => `line ${index}`));
    finish({ status: 'succeeded' });
    deck.enqueuePullRequest(pullRequest(1, ['agent']));
    await press('3');
    await press('\u001b[5~');
    await press('\u001b[5~');
    expect(app.lastFrame()).toContain('scrolled');

    await press('x');
    expect(deck.queue.get('issue:7')).toBeUndefined();
    expect(app.lastFrame()).toContain('agent says hello');
    expect(app.lastFrame()).not.toContain('scrolled');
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
    expect(app.lastFrame()).toContain('merge conflicts');

    await press('v');
    const pr2Row = app.lastFrame()?.split('\n').find((line) => line.includes('Pull 2'));
    expect(pr2Row).toBeDefined();
    expect(pr2Row).not.toContain('merge conflicts');

    await press('\r');
    expect(deck.queue.get('pr:2')?.status).toBe('running');
    deck.queue.cancelAll();
    app.unmount();
  });

  it('opens the selected issue or pull request in the browser with o', async () => {
    const opened: string[] = [];
    const { app, press } = await setup(async (url) => {
      opened.push(url);
    });
    await press('o');
    expect(opened).toEqual(['https://github.com/acme/app/issues/7']);
    expect(app.lastFrame()).toContain('Opened https://github.com/acme/app/issues/7 in the browser');

    await press('2');
    await press('o');
    expect(opened).toEqual(['https://github.com/acme/app/issues/7', 'https://github.com/acme/app/pull/1']);

    await press('3');
    await press('o');
    expect(opened).toHaveLength(2);
    app.unmount();
  });

  it('reports when the browser cannot be opened', async () => {
    const { app, press } = await setup(async () => {
      throw new Error('no opener');
    });
    await press('o');
    expect(app.lastFrame()).toContain('Could not open https://github.com/acme/app/issues/7 in the browser');
    app.unmount();
  });

  it('ignores a slow earlier open result once a newer o press has been made', async () => {
    let finishFirst: () => void = () => undefined;
    let calls = 0;
    const { app, press } = await setup(async () => {
      calls += 1;
      if (calls === 1) await new Promise<void>((resolve) => (finishFirst = resolve));
    });
    await press('o');
    await press('2');
    await press('o');
    expect(app.lastFrame()).toContain('Opened https://github.com/acme/app/pull/1 in the browser');
    finishFirst();
    await tick();
    expect(app.lastFrame()).toContain('Opened https://github.com/acme/app/pull/1 in the browser');
    expect(app.lastFrame()).not.toContain('Opened https://github.com/acme/app/issues/7');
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
    // Wide and multi-code-point characters are measured in columns and never split.
    expect(truncate('日本語のタイトル', 7)).toBe('日本語…');
    expect(truncate('ab👨‍👩‍👧cd', 4)).toBe('ab…');
    expect(pad('日本', 6)).toBe('日本  ');
    expect(windowStart(0, 100, 10)).toBe(0);
    expect(windowStart(50, 100, 10)).toBe(45);
    expect(windowStart(99, 100, 10)).toBe(90);
    expect(windowStart(3, 5, 10)).toBe(0);
    expect(formatDuration(65_000)).toBe('1:05');
    expect(formatDuration(3_725_000)).toBe('1h02m');
  });
});
