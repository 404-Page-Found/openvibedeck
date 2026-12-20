import type { ProcessRunner } from '../util/exec.js';
import type { AgentAdapter, AgentResult, AgentRunContext } from './types.js';

export interface RunAgentOptions {
  runner: ProcessRunner;
  signal?: AbortSignal;
  /** Receives display-ready output, one or more complete lines at a time. */
  onOutput?: (text: string) => void;
}

/** Splits a chunked stream into complete lines. */
function lineSplitter(onLine: (line: string) => void): { push(chunk: string): void; flush(): void } {
  let pending = '';
  return {
    push(chunk) {
      pending += chunk;
      const lines = pending.split(/\r?\n/);
      pending = lines.pop() ?? '';
      for (const line of lines) onLine(line);
    },
    flush() {
      if (pending !== '') onLine(pending);
      pending = '';
    },
  };
}

/**
 * Runs an adapter non-interactively, streaming its output and mapping the
 * outcome to success, failure, or cancellation. Never throws.
 */
export async function runAgent(
  adapter: AgentAdapter,
  context: AgentRunContext,
  options: RunAgentOptions,
): Promise<AgentResult> {
  const { runner, signal, onOutput } = options;
  if (signal?.aborted) return { status: 'cancelled', exitCode: null, message: 'Cancelled' };

  const built = adapter.buildCommand(context);
  const spec = {
    ...built,
    cwd: built.cwd ?? context.cwd,
    env: { ...context.settings.env, ...built.env },
  };

  const emit = (line: string): void => {
    const text = adapter.formatLine ? adapter.formatLine(line) : line;
    if (text !== null) onOutput?.(text);
  };
  const stdout = lineSplitter(emit);
  const stderr = lineSplitter((line) => onOutput?.(line));

  try {
    const result = await runner(spec, {
      signal,
      capture: false,
      onOutput: (chunk, stream) => (stream === 'stdout' ? stdout : stderr).push(chunk),
    });
    stdout.flush();
    stderr.flush();
    if (signal?.aborted) return { status: 'cancelled', exitCode: result.code, message: 'Cancelled' };
    const ok = adapter.isSuccess ? adapter.isSuccess(result) : result.code === 0;
    return ok
      ? { status: 'success', exitCode: result.code }
      : {
          status: 'failure',
          exitCode: result.code,
          message: `${adapter.displayName} exited with code ${result.code ?? 'null (killed)'}`,
        };
  } catch (error) {
    if (signal?.aborted) return { status: 'cancelled', exitCode: null, message: 'Cancelled' };
    const code = (error as NodeJS.ErrnoException).code;
    const message =
      code === 'ENOENT'
        ? `${adapter.displayName} executable "${spec.command}" was not found on PATH`
        : `Failed to start ${adapter.displayName}: ${(error as Error).message}`;
    return { status: 'failure', exitCode: null, message };
  }
}
