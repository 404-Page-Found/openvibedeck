import type { ProcessRunner } from '../util/exec.js';
import type { AgentAdapter, AgentResult, AgentRunContext } from './types.js';

export interface RunAgentOptions {
  runner: ProcessRunner;
  signal?: AbortSignal;
  /** Receives display-ready output, one or more complete lines at a time. */
  onOutput?: (text: string) => void;
}

const MAX_PENDING_LINE = 16_384;
const LF = 10;
const CR = 13;

/**
 * Splits a chunked stream into lines. `\n`, `\r\n` and a lone `\r` (progress
 * output) all end a line, and an over-long line is emitted in pieces, so
 * output never stalls or accumulates without bound.
 */
function lineSplitter(onLine: (line: string) => void): { push(chunk: string): void; flush(): void } {
  let pending = '';
  let afterCarriageReturn = false;
  return {
    push(chunk) {
      let start = 0;
      if (afterCarriageReturn && chunk.charCodeAt(0) === LF) start = 1;
      if (chunk !== '') afterCarriageReturn = false;
      for (let index = start; index < chunk.length; index += 1) {
        const code = chunk.charCodeAt(index);
        if (code !== LF && code !== CR) continue;
        onLine(pending + chunk.slice(start, index));
        pending = '';
        if (code === CR) {
          if (index === chunk.length - 1) afterCarriageReturn = true;
          else if (chunk.charCodeAt(index + 1) === LF) index += 1;
        }
        start = index + 1;
      }
      pending += chunk.slice(start);
      while (pending.length > MAX_PENDING_LINE) {
        onLine(pending.slice(0, MAX_PENDING_LINE));
        pending = pending.slice(MAX_PENDING_LINE);
      }
    },
    flush() {
      if (pending !== '') onLine(pending);
      pending = '';
    },
  };
}

const describe = (error: unknown): string => (error instanceof Error ? error.message : String(error));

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

  let spec;
  try {
    const built = adapter.buildCommand(context);
    spec = {
      ...built,
      cwd: built.cwd ?? context.cwd,
      env: { ...context.settings.env, ...built.env },
    };
  } catch (error) {
    return {
      status: 'failure',
      exitCode: null,
      message: `Could not build the ${adapter.displayName} command: ${describe(error)}`,
    };
  }

  const emit = (line: string): void => {
    const text = adapter.formatLine ? adapter.formatLine(line) : line;
    if (text !== null) onOutput?.(text);
  };
  const stdout = lineSplitter(emit);
  const stderr = lineSplitter((line) => onOutput?.(line));

  let result;
  try {
    result = await runner(spec, {
      signal,
      capture: false,
      onOutput: (chunk, stream) => (stream === 'stdout' ? stdout : stderr).push(chunk),
    });
    stdout.flush();
    stderr.flush();
  } catch (error) {
    if (signal?.aborted) return { status: 'cancelled', exitCode: null, message: 'Cancelled' };
    const code = (error as NodeJS.ErrnoException).code;
    const message =
      code === 'ENOENT'
        ? `${adapter.displayName} executable "${spec.command}" was not found on PATH`
        : `Failed to start ${adapter.displayName}: ${describe(error)}`;
    return { status: 'failure', exitCode: null, message };
  }

  if (signal?.aborted) return { status: 'cancelled', exitCode: result.code, message: 'Cancelled' };
  try {
    const ok = adapter.isSuccess ? adapter.isSuccess({ code: result.code }) : result.code === 0;
    if (!ok) {
      return {
        status: 'failure',
        exitCode: result.code,
        message: `${adapter.displayName} exited with code ${result.code ?? 'null (killed)'}`,
      };
    }
    const problem = await adapter.verify?.(context);
    if (signal?.aborted) return { status: 'cancelled', exitCode: result.code, message: 'Cancelled' };
    if (problem !== undefined) {
      return { status: 'failure', exitCode: result.code, message: `${adapter.displayName} ${problem}` };
    }
  } catch (error) {
    return {
      status: 'failure',
      exitCode: result.code,
      message: `Could not check the ${adapter.displayName} result: ${describe(error)}`,
    };
  }
  return { status: 'success', exitCode: result.code };
}
