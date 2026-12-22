import { spawn } from 'cross-spawn';
import type { ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, extname, join } from 'node:path';

export interface SpawnSpec {
  command: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
  stdin?: string;
  /** On Windows, run under a pseudo-console: some programs refuse a piped stdout. */
  needsConsole?: boolean;
}

export interface ExecResult {
  /** Exit code, or null when the process was killed by a signal. */
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface ExecOptions {
  signal?: AbortSignal;
  onOutput?: (chunk: string, stream: 'stdout' | 'stderr') => void;
  /** Set to false to skip buffering output (for long-running, chatty processes). */
  capture?: boolean;
}

/**
 * Runs a process to completion. Every external command in OpenVibeDeck goes
 * through this type so tests can substitute a fake.
 */
export type ProcessRunner = (spec: SpawnSpec, options?: ExecOptions) => Promise<ExecResult>;

const KILL_GRACE_MS = 5000;

/** Terminates the process tree; returns a function that cancels the pending escalation. */
function killTree(child: ChildProcess): () => void {
  if (child.pid === undefined) return () => undefined;
  if (process.platform === 'win32') {
    // child.kill() only terminates the shim process on Windows, not its children.
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' }).on(
      'error',
      () => child.kill(),
    );
    return () => undefined;
  }
  const pid = child.pid;
  const signalGroup = (sig: NodeJS.Signals): void => {
    try {
      process.kill(-pid, sig);
    } catch {
      child.kill(sig);
    }
  };
  signalGroup('SIGTERM');
  // Escalate even when the leader has exited: a descendant that ignores SIGTERM
  // can keep the pipes open, and then the run would never settle.
  const timer = setTimeout(() => signalGroup('SIGKILL'), KILL_GRACE_MS);
  timer.unref();
  return () => clearTimeout(timer);
}

/** Escape sequences and carriage returns that a pseudo-console adds to its output. */
const TERMINAL_CONTROL = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07|\x1b[@-Z\\-_]|\r/g;

/** node-pty does not search PATH on Windows, so find the executable (and its PATHEXT extension) first. */
function resolveWindowsCommand(command: string, env: Record<string, string>): string {
  if (/[\\/]/.test(command) || extname(command)) return command;
  const find = (name: string): string | undefined =>
    Object.entries(env).find(([key]) => key.toUpperCase() === name)?.[1];
  const extensions = (find('PATHEXT') ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
  for (const dir of (find('PATH') ?? '').split(delimiter).filter(Boolean)) {
    for (const extension of extensions) {
      const candidate = join(dir, command + extension);
      if (existsSync(candidate)) return candidate;
    }
  }
  return command;
}

async function runInPseudoConsole(spec: SpawnSpec, options: ExecOptions): Promise<ExecResult> {
  const { signal, onOutput, capture = true } = options;
  if (signal?.aborted) return { code: null, stdout: '', stderr: '' };
  const { spawn: spawnPty } = await import('node-pty').catch(() => {
    throw new Error(`${spec.command} needs a Windows pseudo-console, but node-pty is not installed`);
  });
  const env = { ...process.env, ...spec.env } as Record<string, string>;
  const child = spawnPty(resolveWindowsCommand(spec.command, env), spec.args, {
    name: 'xterm-256color',
    cols: 200,
    rows: 50,
    cwd: spec.cwd ?? process.cwd(),
    env,
    // The bundled conpty.dll: the built-in ConPTY kill path forks a helper that
    // writes to this process's stderr and fails once the agent has exited.
    useConptyDll: true,
  });

  let stdout = '';
  return new Promise<ExecResult>((resolve) => {
    const onAbort = (): void => {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' }).on('error', () => child.kill());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    child.onData((data) => {
      const text = data.replace(TERMINAL_CONTROL, '');
      if (capture) stdout += text;
      onOutput?.(text, 'stdout');
    });
    child.onExit(({ exitCode }) => {
      signal?.removeEventListener('abort', onAbort);
      // Releases the pseudo-console; the process itself has already exited.
      try {
        child.kill();
      } catch {
        // Already released.
      }
      resolve({ code: exitCode, stdout, stderr: '' });
    });
    if (spec.stdin !== undefined) child.write(spec.stdin);
  });
}

const runPiped: ProcessRunner = (spec, options = {}) =>
  new Promise<ExecResult>((resolve, reject) => {
    const { signal, onOutput, capture = true } = options;
    if (signal?.aborted) {
      resolve({ code: null, stdout: '', stderr: '' });
      return;
    }
    const child = spawn(spec.command, spec.args, {
      cwd: spec.cwd,
      env: { ...process.env, ...spec.env },
      stdio: [spec.stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      windowsHide: true,
      // Own process group on POSIX so cancellation reaches grandchildren.
      detached: process.platform !== 'win32',
    });

    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      if (capture) stdout += chunk;
      onOutput?.(chunk, 'stdout');
    });
    child.stderr?.on('data', (chunk: string) => {
      if (capture) stderr += chunk;
      onOutput?.(chunk, 'stderr');
    });
    if (spec.stdin !== undefined && child.stdin) {
      child.stdin.on('error', () => undefined);
      child.stdin.end(spec.stdin);
    }

    let cancelEscalation = (): void => undefined;
    const onAbort = (): void => {
      cancelEscalation = killTree(child);
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    child.on('error', (error) => {
      signal?.removeEventListener('abort', onAbort);
      cancelEscalation();
      reject(error);
    });
    // `close` fires once the whole tree has released the pipes, so the group is
    // gone and its id must not be signalled any more.
    child.on('close', (code) => {
      signal?.removeEventListener('abort', onAbort);
      cancelEscalation();
      resolve({ code, stdout, stderr });
    });
  });

export const spawnRunner: ProcessRunner = (spec, options = {}) =>
  spec.needsConsole && process.platform === 'win32' ? runInPseudoConsole(spec, options) : runPiped(spec, options);

export class CommandError extends Error {
  constructor(
    readonly spec: SpawnSpec,
    readonly result: ExecResult,
  ) {
    const detail = (result.stderr || result.stdout).trim().split(/\r?\n/).slice(-5).join('\n');
    super(
      `${spec.command} ${spec.args.slice(0, 3).join(' ')} failed (exit ${result.code ?? 'signal'})` +
        (detail ? `: ${detail}` : ''),
    );
    this.name = 'CommandError';
  }
}

/** Runs a command and returns trimmed stdout, throwing CommandError on a non-zero exit. */
export async function runChecked(
  runner: ProcessRunner,
  spec: SpawnSpec,
  options?: ExecOptions,
): Promise<string> {
  const result = await runner(spec, options);
  if (result.code !== 0) throw new CommandError(spec, result);
  return result.stdout.trim();
}
