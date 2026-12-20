import { EventEmitter } from 'node:events';

export type TaskStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';

export interface TaskOutcome {
  status: 'succeeded' | 'failed' | 'cancelled';
  message?: string;
  url?: string;
}

export interface Task<P> {
  /** Unique identity; adding the same key twice never creates two tasks. */
  readonly key: string;
  title: string;
  payload: P;
  status: TaskStatus;
  /** Number of times the task has started running. */
  attempts: number;
  cancelRequested: boolean;
  logs: string[];
  message?: string;
  url?: string;
  startedAt?: number;
  finishedAt?: number;
}

export interface TaskContext {
  signal: AbortSignal;
  log: (text: string) => void;
}

export type TaskRunner<P> = (task: Task<P>, context: TaskContext) => Promise<TaskOutcome>;

export interface TaskQueueOptions<P> {
  concurrency: number;
  run: TaskRunner<P>;
  maxLogLines?: number;
  now?: () => number;
}

const isFinished = (status: TaskStatus): boolean =>
  status === 'succeeded' || status === 'failed' || status === 'cancelled';

/** Matches the upper bound of `concurrency` in the config schema. */
const MAX_CONCURRENCY = 32;

const normalizeLimit = (limit: number): number | undefined =>
  Number.isFinite(limit) ? Math.min(MAX_CONCURRENCY, Math.max(1, Math.floor(limit))) : undefined;

/**
 * FIFO queue that runs at most `concurrency` tasks at once.
 * Emits `change` whenever any task or the queue itself changes, and
 * `settled` (with the task) when a task finishes.
 */
export class TaskQueue<P> extends EventEmitter {
  private readonly tasks = new Map<string, Task<P>>();
  private readonly waiting: string[] = [];
  private readonly controllers = new Map<string, AbortController>();
  private readonly run: TaskRunner<P>;
  private readonly maxLogLines: number;
  private readonly now: () => number;
  private limit: number;

  constructor(options: TaskQueueOptions<P>) {
    super();
    this.limit = normalizeLimit(options.concurrency) ?? 1;
    this.run = options.run;
    this.maxLogLines = options.maxLogLines ?? 5000;
    this.now = options.now ?? Date.now;
  }

  get concurrency(): number {
    return this.limit;
  }

  get runningCount(): number {
    return this.controllers.size;
  }

  get queuedCount(): number {
    return this.waiting.length;
  }

  list(): Task<P>[] {
    return [...this.tasks.values()];
  }

  get(key: string): Task<P> | undefined {
    return this.tasks.get(key);
  }

  /** True when the key is waiting or running. */
  isActive(key: string): boolean {
    const task = this.tasks.get(key);
    return task !== undefined && !isFinished(task.status);
  }

  /**
   * Adds a task. If the key is already waiting or running, the existing task is
   * returned untouched; if it already finished, it is queued again.
   */
  add(spec: { key: string; title: string; payload: P }): Task<P> {
    const existing = this.tasks.get(spec.key);
    if (existing) {
      if (isFinished(existing.status)) {
        existing.title = spec.title;
        existing.payload = spec.payload;
        this.requeue(existing);
      }
      return existing;
    }
    const task: Task<P> = {
      key: spec.key,
      title: spec.title,
      payload: spec.payload,
      status: 'queued',
      attempts: 0,
      cancelRequested: false,
      logs: [],
    };
    this.tasks.set(task.key, task);
    this.waiting.push(task.key);
    this.changed();
    this.pump();
    return task;
  }

  /** Cancels a waiting task immediately, or signals a running one to stop. */
  cancel(key: string): boolean {
    const task = this.tasks.get(key);
    if (!task) return false;
    if (task.status === 'queued') {
      this.waiting.splice(this.waiting.indexOf(key), 1);
      task.status = 'cancelled';
      task.message = 'Cancelled before start';
      task.finishedAt = this.now();
      this.changed();
      this.emit('settled', task);
      return true;
    }
    if (task.status === 'running' && !task.cancelRequested) {
      task.cancelRequested = true;
      this.controllers.get(key)?.abort();
      this.changed();
      return true;
    }
    return false;
  }

  cancelAll(): void {
    for (const task of this.list()) this.cancel(task.key);
  }

  /** Re-queues a finished task. */
  retry(key: string): boolean {
    const task = this.tasks.get(key);
    if (!task || !isFinished(task.status)) return false;
    this.requeue(task);
    return true;
  }

  /** Removes a finished task from the list. */
  remove(key: string): boolean {
    const task = this.tasks.get(key);
    if (!task || !isFinished(task.status)) return false;
    this.tasks.delete(key);
    this.changed();
    return true;
  }

  /** Changes the limit; a value that is not a finite number is ignored. */
  setConcurrency(limit: number): void {
    const next = normalizeLimit(limit);
    if (next === undefined) return;
    this.limit = next;
    this.changed();
    this.pump();
  }

  /** Resolves once nothing is waiting or running. */
  async idle(): Promise<void> {
    while (this.controllers.size > 0 || this.waiting.length > 0) {
      await new Promise<void>((resolve) => this.once('settled', () => resolve()));
    }
  }

  private requeue(task: Task<P>): void {
    task.status = 'queued';
    task.cancelRequested = false;
    task.message = undefined;
    task.url = undefined;
    task.startedAt = undefined;
    task.finishedAt = undefined;
    this.waiting.push(task.key);
    this.changed();
    this.pump();
  }

  private pump(): void {
    while (this.controllers.size < this.limit) {
      const key = this.waiting.shift();
      if (key === undefined) return;
      const task = this.tasks.get(key);
      if (task) this.start(task);
    }
  }

  private start(task: Task<P>): void {
    const controller = new AbortController();
    this.controllers.set(task.key, controller);
    task.status = 'running';
    task.attempts += 1;
    task.startedAt = this.now();
    if (task.attempts > 1) this.appendLog(task, `──── attempt ${task.attempts} ────`);
    this.changed();

    const context: TaskContext = {
      signal: controller.signal,
      log: (text) => {
        this.appendLog(task, text);
        this.changed();
      },
    };

    // Promise.resolve().then() also converts a synchronous throw into a rejection.
    Promise.resolve()
      .then(() => this.run(task, context))
      .catch((error: unknown): TaskOutcome => ({
        status: 'failed',
        message: error instanceof Error ? error.message : String(error),
      }))
      .then((outcome) => {
        this.controllers.delete(task.key);
        const cancelled = controller.signal.aborted && outcome.status !== 'succeeded';
        task.status = cancelled ? 'cancelled' : outcome.status;
        task.message = cancelled ? (outcome.message ?? 'Cancelled') : outcome.message;
        task.url = outcome.url;
        task.finishedAt = this.now();
        if (task.message) this.appendLog(task, `[${task.status}] ${task.message}`);
        this.changed();
        this.emit('settled', task);
        this.pump();
      });
  }

  private appendLog(task: Task<P>, text: string): void {
    for (const line of text.split(/\r?\n/)) task.logs.push(line);
    const overflow = task.logs.length - this.maxLogLines;
    if (overflow > 0) task.logs.splice(0, overflow);
  }

  private changed(): void {
    this.emit('change');
  }
}
