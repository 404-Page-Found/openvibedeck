import { Box, Text, useApp, useInput, useWindowSize } from 'ink';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { issueKey, pullRequestKey, type Deck } from '../core/deck.js';
import type { JobPayload } from '../core/jobs.js';
import type { Task, TaskStatus } from '../core/queue.js';
import type { CheckStatus, Issue, PullRequest, ReviewState } from '../github/types.js';
import { spawnRunner } from '../util/exec.js';
import { openInBrowser } from '../util/open.js';
import { cleanLine, formatDuration, pad, truncate, windowStart } from './format.js';

type View = 'issues' | 'prs' | 'queue';
const VIEWS: View[] = ['issues', 'prs', 'queue'];
const QUIT_TIMEOUT_MS = 8000;

const STATUS_STYLE: Record<TaskStatus, { icon: string; color: string }> = {
  queued: { icon: '◌', color: 'gray' },
  running: { icon: '●', color: 'yellow' },
  succeeded: { icon: '✔', color: 'green' },
  failed: { icon: '✘', color: 'red' },
  cancelled: { icon: '⊘', color: 'gray' },
};

const REVIEW_STYLE: Record<ReviewState, { label: string; color: string }> = {
  approved: { label: 'approved', color: 'green' },
  changes_requested: { label: 'changes', color: 'red' },
  review_required: { label: 'review', color: 'yellow' },
  none: { label: '-', color: 'gray' },
};

const CHECK_STYLE: Record<CheckStatus, { label: string; color: string }> = {
  passing: { label: 'passing', color: 'green' },
  failing: { label: 'failing', color: 'red' },
  pending: { label: 'pending', color: 'yellow' },
  none: { label: '-', color: 'gray' },
};

const threadCountLabel = (count: number | undefined): string => (count ? `${count} open` : '-');
const threadCountColor = (count: number | undefined): string => (count ? 'yellow' : 'gray');

/** Re-renders (throttled) when the deck changes, and once a second for timers. */
function useDeckUpdates(deck: Deck): void {
  const [, setTick] = useState(0);
  useEffect(() => {
    let pending: NodeJS.Timeout | undefined;
    const bump = (): void => setTick((tick) => tick + 1);
    const onChange = (): void => {
      pending ??= setTimeout(() => {
        pending = undefined;
        bump();
      }, 50);
    };
    deck.on('change', onChange);
    const clock = setInterval(bump, 1000);
    return () => {
      deck.off('change', onChange);
      clearInterval(clock);
      if (pending) clearTimeout(pending);
    };
  }, [deck]);
}

function Pane(props: { title: string; width?: number | string; grow?: boolean; children: ReactNode }): ReactNode {
  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor="gray"
      width={props.width}
      flexGrow={props.grow ? 1 : 0}
      paddingX={1}
    >
      <Text bold wrap="truncate">
        {props.title}
      </Text>
      {props.children}
    </Box>
  );
}

function Rows<T>(props: {
  items: T[];
  cursor: number;
  height: number;
  empty: string;
  render: (item: T, selected: boolean) => ReactNode;
  keyOf: (item: T) => string;
}): ReactNode {
  const { items, cursor, height } = props;
  if (items.length === 0) return <Text color="gray">{props.empty}</Text>;
  const start = windowStart(cursor, items.length, height);
  return items.slice(start, start + height).map((item, offset) => {
    const selected = start + offset === cursor;
    return (
      <Text key={props.keyOf(item)} wrap="truncate" inverse={selected}>
        {selected ? '▸ ' : '  '}
        {props.render(item, selected)}
      </Text>
    );
  });
}

function QueueBadge({ task }: { task: Task<JobPayload> | undefined }): ReactNode {
  if (!task) return null;
  const style = STATUS_STYLE[task.status];
  return (
    <Text color={style.color}>
      {' '}
      {style.icon} {task.status}
    </Text>
  );
}

export function App({
  deck,
  openUrl = (url) => openInBrowser(spawnRunner, url),
}: {
  deck: Deck;
  openUrl?: (url: string) => Promise<void>;
}): ReactNode {
  const { exit } = useApp();
  const { columns, rows } = useWindowSize();
  useDeckUpdates(deck);

  const [view, setView] = useState<View>('issues');
  const [cursors, setCursors] = useState<Record<View, number>>({ issues: 0, prs: 0, queue: 0 });
  const [showAllPullRequests, setShowAllPullRequests] = useState(false);
  const [logOffset, setLogOffset] = useState(0);
  const [notice, setNotice] = useState('');
  const [quitting, setQuitting] = useState(false);
  const latestOpen = useRef(0);

  const issues = deck.issues;
  const pullRequests = showAllPullRequests ? deck.pullRequests : deck.filteredPullRequests();
  const tasks = deck.queue.list();
  const lengths: Record<View, number> = {
    issues: issues.length,
    prs: pullRequests.length,
    queue: tasks.length,
  };
  const cursor = Math.max(0, Math.min(cursors[view], lengths[view] - 1));
  const selectedTask = tasks[Math.max(0, Math.min(cursors.queue, tasks.length - 1))];

  // Leave one spare row so the terminal never scrolls.
  const bodyHeight = Math.max(6, (rows || 24) - 6);
  const listHeight = bodyHeight - 3;
  const logHeight = Math.max(1, listHeight - 1);
  const width = columns || 80;

  const move = (delta: number): void => {
    setCursors((current) => ({
      ...current,
      [view]: Math.max(0, Math.min(cursor + delta, lengths[view] - 1)),
    }));
    if (view === 'queue') setLogOffset(0);
  };

  // Removing a task or re-sorting can change the selection without a key press.
  const selectedKey = selectedTask?.key;
  useEffect(() => setLogOffset(0), [selectedKey]);

  const quit = (): void => {
    setQuitting(true);
    deck.stop();
    deck.queue.cancelAll();
    const timeout = new Promise<void>((resolve) => setTimeout(resolve, QUIT_TIMEOUT_MS));
    void Promise.race([deck.queue.idle(), timeout]).then(() => exit());
  };

  const activate = (): void => {
    if (view === 'issues') {
      const issue = issues[cursor];
      if (!issue) return;
      const status = deck.queue.get(issueKey(issue.number))?.status;
      if (status === 'queued' || status === 'running') {
        setNotice(`Issue #${issue.number} is already ${status}`);
      } else if (status === 'succeeded') {
        setNotice(`Issue #${issue.number} already succeeded; press r in the Queue view to run it again`);
      } else {
        deck.enqueueIssue(issue);
        setNotice(`Queued issue #${issue.number} for ${deck.agentId}`);
      }
    } else if (view === 'prs') {
      const pr = pullRequests[cursor];
      if (!pr) return;
      const status = deck.queue.get(pullRequestKey(pr.number))?.status;
      if (status === 'queued' || status === 'running') {
        setNotice(`PR #${pr.number} is already ${status}`);
        return;
      }
      deck.enqueuePullRequest(pr);
      setNotice(`Added PR #${pr.number} to the driving queue for ${deck.agentId}`);
    }
  };

  useInput((input, key) => {
    if (quitting) return;
    if (input === 'q' || (key.ctrl && input === 'c')) return quit();
    if (key.tab) {
      const step = key.shift ? VIEWS.length - 1 : 1;
      return setView(VIEWS[(VIEWS.indexOf(view) + step) % VIEWS.length] ?? 'issues');
    }
    if (input === '1' || input === '2' || input === '3') return setView(VIEWS[Number(input) - 1] ?? view);
    if (key.upArrow || input === 'k') return move(-1);
    if (key.downArrow || input === 'j') return move(1);
    if (key.home || input === 'g') return move(-lengths[view]);
    if (key.end || input === 'G') return move(lengths[view]);
    if (key.return || input === ' ') return activate();
    if (input === 'f') {
      setNotice('Refreshing…');
      return void deck.refresh().then(() => setNotice(''));
    }
    if (input === 'm') {
      deck.setMode(deck.mode === 'auto' ? 'manual' : 'auto');
      return setNotice(`Switched to ${deck.mode} mode`);
    }
    if (input === 'a') {
      deck.cycleAgent();
      return setNotice(`Agent for new tasks: ${deck.agentId}`);
    }
    if (input === '+' || input === '=') return deck.queue.setConcurrency(deck.queue.concurrency + 1);
    if (input === '-' || input === '_') return deck.queue.setConcurrency(deck.queue.concurrency - 1);
    if (input === 'v' && view === 'prs') return setShowAllPullRequests((value) => !value);
    if (input === 'o' && view !== 'queue') {
      const url = view === 'issues' ? issues[cursor]?.url : pullRequests[cursor]?.url;
      if (!url) return;
      const label = cleanLine(url);
      const request = ++latestOpen.current;
      openUrl(url).then(
        () => request === latestOpen.current && setNotice(`Opened ${label} in the browser`),
        () => request === latestOpen.current && setNotice(`Could not open ${label} in the browser`),
      );
      return;
    }

    if (view !== 'queue' || !selectedTask) return;
    const maxOffset = Math.max(0, selectedTask.logs.length - logHeight);
    if (key.pageUp) return setLogOffset((offset) => Math.min(maxOffset, offset + logHeight));
    if (key.pageDown) return setLogOffset((offset) => Math.max(0, offset - logHeight));
    if (input === 'c') {
      return setNotice(
        deck.queue.cancel(selectedTask.key) ? `Cancelling ${selectedTask.key}…` : 'Task is not running',
      );
    }
    if (input === 'r') {
      return setNotice(
        deck.queue.retry(selectedTask.key) ? `Retrying ${selectedTask.key}` : 'Only finished tasks can be retried',
      );
    }
    if (input === 'x') {
      return setNotice(
        deck.queue.remove(selectedTask.key) ? 'Removed' : 'Only finished tasks can be removed',
      );
    }
  });

  const tab = (target: View, index: number, label: string): ReactNode => (
    <Text key={target} inverse={view === target} bold={view === target}>
      {` ${index} ${label} (${lengths[target]}) `}
    </Text>
  );

  let body: ReactNode;
  if (view === 'issues') {
    body = (
      <Pane title={`Open issues · Enter starts ${deck.agentId} on the selected issue`} grow>
        <Rows<Issue>
          items={issues}
          cursor={cursor}
          height={listHeight}
          empty={deck.loading ? 'Loading…' : 'No open issues match the issue filters.'}
          keyOf={(issue) => String(issue.number)}
          render={(issue) => (
            <>
              {pad(`#${issue.number}`, 7)}
              {truncate(cleanLine(issue.title), Math.max(10, width - 60))}
              <Text color="gray">
                {'  '}@{cleanLine(issue.author)}
                {issue.labels.length > 0 ? `  [${cleanLine(issue.labels.join(', '))}]` : ''}
              </Text>
              <QueueBadge task={deck.queue.get(issueKey(issue.number))} />
            </>
          )}
        />
      </Pane>
    );
  } else if (view === 'prs') {
    const scope = showAllPullRequests
      ? `all ${deck.pullRequests.length} open`
      : `${pullRequests.length} of ${deck.pullRequests.length} match the filters`;
    const hint =
      deck.mode === 'auto' ? 'auto mode queues matching PRs' : 'Enter adds the selected PR to the queue';
    body = (
      <Pane title={`Pull requests · ${scope} · ${hint}`} grow>
        <Text color="gray" wrap="truncate">
          {`  ${pad('#', 7)}${pad('review', 10)}${pad('checks', 9)}${pad('threads', 9)}${pad('conflicts', 16)}title`}
        </Text>
        <Rows<PullRequest>
          items={pullRequests}
          cursor={cursor}
          height={listHeight - 1}
          empty={deck.loading ? 'Loading…' : 'No open pull requests to show. Press v to toggle the filters.'}
          keyOf={(pr) => String(pr.number)}
          render={(pr) => (
            <>
              {pad(`#${pr.number}`, 7)}
              <Text color={REVIEW_STYLE[pr.reviewState].color}>{pad(REVIEW_STYLE[pr.reviewState].label, 10)}</Text>
              <Text color={CHECK_STYLE[pr.checkStatus].color}>{pad(CHECK_STYLE[pr.checkStatus].label, 9)}</Text>
              <Text color={threadCountColor(pr.unresolvedThreads)}>{pad(threadCountLabel(pr.unresolvedThreads), 9)}</Text>
              <Text color="red">{pad(pr.hasMergeConflicts ? 'merge conflicts' : '', 16)}</Text>
              <QueueBadge task={deck.queue.get(pullRequestKey(pr.number))} />
              {' '}
              {truncate(cleanLine(pr.title), Math.max(10, width - 100))}
              <Text color="gray">
                {'  '}@{cleanLine(pr.author)}
                {pr.isDraft ? '  draft' : ''}
                {pr.isFork ? '  fork' : ''}
              </Text>
            </>
          )}
        />
      </Pane>
    );
  } else {
    const leftWidth = Math.max(28, Math.min(56, Math.floor(width * 0.4)));
    let logs: ReactNode = <Text color="gray">Select a task to see its agent log.</Text>;
    if (selectedTask) {
      const end = Math.max(0, selectedTask.logs.length - logOffset);
      const visible = selectedTask.logs.slice(Math.max(0, end - logHeight), end);
      const elapsed =
        selectedTask.startedAt === undefined
          ? ''
          : ` · ${formatDuration((selectedTask.finishedAt ?? Date.now()) - selectedTask.startedAt)}`;
      logs = (
        <>
          <Text color={STATUS_STYLE[selectedTask.status].color} wrap="truncate">
            {selectedTask.cancelRequested && selectedTask.status === 'running' ? 'cancelling' : selectedTask.status}
            {` · ${selectedTask.payload.agentId} · attempt ${selectedTask.attempts}${elapsed}`}
            {selectedTask.url ? ` · ${cleanLine(selectedTask.url)}` : ''}
            {logOffset > 0 ? ` · scrolled −${logOffset}` : ''}
          </Text>
          {visible.length === 0 ? (
            <Text color="gray">No output yet.</Text>
          ) : (
            visible.map((line, index) => (
              <Text key={`${end}-${index}`} wrap="truncate">
                {cleanLine(line) || ' '}
              </Text>
            ))
          )}
        </>
      );
    }
    body = (
      <>
        <Pane title="Queue" width={leftWidth}>
          <Rows<Task<JobPayload>>
            items={tasks}
            cursor={cursor}
            height={listHeight}
            empty="Nothing queued yet."
            keyOf={(task) => task.key}
            render={(task) => (
              <>
                <Text color={STATUS_STYLE[task.status].color}>{STATUS_STYLE[task.status].icon} </Text>
                {truncate(cleanLine(task.title), leftWidth - 9)}
              </>
            )}
          />
        </Pane>
        <Pane title={selectedTask ? cleanLine(selectedTask.title) : 'Agent log'} grow>
          {logs}
        </Pane>
      </>
    );
  }

  const keys =
    view === 'queue'
      ? '↑↓ select · c cancel · r retry · x remove · PgUp/PgDn scroll log'
      : view === 'prs'
        ? '↑↓ select · Enter add to queue · o open · v all/filtered'
        : '↑↓ select · Enter start · o open';

  return (
    <Box flexDirection="column" width={width}>
      <Text wrap="truncate">
        <Text bold color="cyan">
          OpenVibeDeck
        </Text>
        {`  ${cleanLine(deck.repo)}  ·  mode `}
        <Text bold color={deck.mode === 'auto' ? 'green' : 'white'}>
          {deck.mode}
        </Text>
        {'  ·  agent '}
        <Text bold>{deck.agentId}</Text>
        {`  ·  running ${deck.queue.runningCount}/${deck.queue.concurrency}  ·  waiting ${deck.queue.queuedCount}`}
        {deck.loading ? '  ·  refreshing…' : ''}
      </Text>
      <Box>
        {tab('issues', 1, 'Issues')}
        {tab('prs', 2, 'Pull requests')}
        {tab('queue', 3, 'Queue')}
      </Box>
      <Box height={bodyHeight}>{body}</Box>
      <Text wrap="truncate" color={deck.error ? 'red' : 'yellow'}>
        {quitting
          ? 'Stopping agents and exiting…'
          : deck.error
            ? `GitHub error: ${cleanLine(deck.error.split('\n')[0] ?? '')}`
            : notice || ' '}
      </Text>
      <Text wrap="truncate" color="gray">
        {keys}
      </Text>
      <Text wrap="truncate" color="gray">
        Tab/1-3 view · f refresh · m mode · a agent · +/- concurrency · q quit
      </Text>
    </Box>
  );
}
