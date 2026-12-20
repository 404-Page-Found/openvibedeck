import { describe, expect, it } from 'vitest';
import { TaskQueue, type TaskOutcome } from '../src/core/queue.js';

interface Deferred {
  resolve: (outcome: TaskOutcome) => void;
  reject: (error: Error) => void;
  signal: AbortSignal;
}

/** A queue whose tasks stay running until the test settles them. */
function controlledQueue(concurrency: number, settleOnAbort = true) {
  const started: string[] = [];
  const pending = new Map<string, Deferred>();
  const queue = new TaskQueue<null>({
    concurrency,
    run: (task, { signal }) =>
      new Promise<TaskOutcome>((resolve, reject) => {
        started.push(task.key);
        pending.set(task.key, { resolve, reject, signal });
        if (settleOnAbort) signal.addEventListener('abort', () => resolve({ status: 'cancelled' }));
      }),
  });
  const add = (key: string) => queue.add({ key, title: key, payload: null });
  const finish = async (key: string, outcome: TaskOutcome = { status: 'succeeded' }) => {
    pending.get(key)?.resolve(outcome);
    await flush();
  };
  return { queue, started, pending, add, finish };
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('TaskQueue', () => {
  it('never runs more tasks than the concurrency limit and starts them in FIFO order', async () => {
    const { queue, started, add, finish } = controlledQueue(2);
    for (const key of ['a', 'b', 'c', 'd']) add(key);
    await flush();

    expect(started).toEqual(['a', 'b']);
    expect(queue.runningCount).toBe(2);
    expect(queue.queuedCount).toBe(2);

    await finish('a');
    expect(started).toEqual(['a', 'b', 'c']);
    expect(queue.runningCount).toBe(2);

    await finish('b');
    await finish('c');
    await finish('d');
    await queue.idle();
    expect(queue.list().map((task) => task.status)).toEqual(Array(4).fill('succeeded'));
  });

  it('starts waiting tasks when the limit is raised and holds new ones when lowered', async () => {
    const { queue, started, add, finish } = controlledQueue(1);
    for (const key of ['a', 'b', 'c']) add(key);
    await flush();
    expect(started).toEqual(['a']);

    queue.setConcurrency(3);
    await flush();
    expect(started).toEqual(['a', 'b', 'c']);

    queue.setConcurrency(1);
    add('d');
    await finish('a');
    await finish('b');
    expect(started).not.toContain('d');
    await finish('c');
    expect(started).toContain('d');

    queue.setConcurrency(0);
    expect(queue.concurrency).toBe(1);
  });

  it('does not duplicate a key that is waiting or running', async () => {
    const { queue, add } = controlledQueue(1);
    const first = add('a');
    expect(add('a')).toBe(first);
    add('b');
    add('b');
    expect(queue.list()).toHaveLength(2);
  });

  it('cancels a waiting task without ever running it', async () => {
    const { queue, started, add, finish } = controlledQueue(1);
    add('a');
    add('b');
    await flush();

    expect(queue.cancel('b')).toBe(true);
    expect(queue.get('b')?.status).toBe('cancelled');
    await finish('a');
    expect(started).toEqual(['a']);
  });

  it('aborts a running task, marks it cancelled and frees the slot', async () => {
    const { queue, started, pending, add } = controlledQueue(1);
    add('a');
    add('b');
    await flush();

    expect(queue.cancel('a')).toBe(true);
    expect(queue.get('a')?.cancelRequested).toBe(true);
    expect(pending.get('a')?.signal.aborted).toBe(true);
    await flush();

    expect(queue.get('a')?.status).toBe('cancelled');
    expect(started).toEqual(['a', 'b']);
    expect(queue.cancel('a')).toBe(false);
  });

  it('reports a failure when the runner fails after a cancel request as cancelled', async () => {
    const { queue, pending, add } = controlledQueue(1, false);
    add('a');
    await flush();
    queue.cancel('a');
    await flush();
    expect(queue.get('a')?.status).toBe('running');

    pending.get('a')?.resolve({ status: 'failed', message: 'killed' });
    await flush();
    expect(queue.get('a')).toMatchObject({ status: 'cancelled', message: 'killed' });
  });

  it('never accepts a concurrency limit that is not a finite number', async () => {
    const { queue, started, add } = controlledQueue(Number.NaN);
    expect(queue.concurrency).toBe(1);
    queue.setConcurrency(Number.POSITIVE_INFINITY);
    queue.setConcurrency(Number.NaN);
    expect(queue.concurrency).toBe(1);
    add('a');
    add('b');
    await flush();
    expect(started).toEqual(['a']);
  });

  it('clamps a runtime concurrency increase to the configured maximum', () => {
    const { queue } = controlledQueue(1);
    queue.setConcurrency(1000);
    expect(queue.concurrency).toBe(32);
  });

  it('turns a thrown error into a failed task and keeps going', async () => {
    const { queue, pending, started, add } = controlledQueue(1);
    add('a');
    add('b');
    await flush();
    pending.get('a')?.reject(new Error('boom'));
    await flush();

    expect(queue.get('a')).toMatchObject({ status: 'failed', message: 'boom' });
    expect(started).toEqual(['a', 'b']);
  });

  it('retries only finished tasks, behind tasks already waiting', async () => {
    const { queue, started, add, finish } = controlledQueue(1);
    add('a');
    add('b');
    await flush();
    expect(queue.retry('a')).toBe(false);

    await finish('a', { status: 'failed', message: 'nope' });
    expect(queue.retry('a')).toBe(true);
    expect(queue.get('a')).toMatchObject({ status: 'queued', message: undefined });

    await finish('b');
    expect(started).toEqual(['a', 'b', 'a']);
    expect(queue.get('a')?.attempts).toBe(2);
    await finish('a');
    expect(queue.get('a')?.status).toBe('succeeded');
  });

  it('re-queues a finished task when its key is added again', async () => {
    const { queue, started, add, finish } = controlledQueue(1);
    add('a');
    await flush();
    await finish('a');
    add('a');
    await flush();
    expect(started).toEqual(['a', 'a']);
    expect(queue.list()).toHaveLength(1);
  });

  it('removes finished tasks only', async () => {
    const { queue, add, finish } = controlledQueue(1);
    add('a');
    await flush();
    expect(queue.remove('a')).toBe(false);
    await finish('a');
    expect(queue.remove('a')).toBe(true);
    expect(queue.list()).toEqual([]);
  });

  it('collects log lines, caps them, and records the outcome', async () => {
    const queue = new TaskQueue<null>({
      concurrency: 1,
      maxLogLines: 3,
      run: async (_task, { log }) => {
        log('one\ntwo');
        log('three');
        log('four');
        return { status: 'succeeded', message: 'done', url: 'https://example.test/pr/1' };
      },
    });
    let changes = 0;
    queue.on('change', () => (changes += 1));
    queue.add({ key: 'a', title: 'a', payload: null });
    await queue.idle();

    const task = queue.get('a');
    expect(task?.logs).toEqual(['three', 'four', '[succeeded] done']);
    expect(task?.url).toBe('https://example.test/pr/1');
    expect(changes).toBeGreaterThan(0);
  });
});
