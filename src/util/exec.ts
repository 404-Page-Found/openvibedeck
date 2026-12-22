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

const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);

/** A complete CSI, OSC (BEL or ST terminated) or two-character escape sequence. Built from strings so the pattern has no literal control characters. */
const TERMINAL_SEQUENCE = new RegExp(
  `${ESC}\\[[0-?]*[ -/]*[@-~]|${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)|${ESC}[@-Z\\\\-_]`,
  'g',
);

/** A sequence still missing its final bytes at the end of the text. */
const INCOMPLETE_TAIL = new RegExp(`${ESC}(?:\\[[0-?]*[ -/]*|\\][^${BEL}${ESC}]*${ESC}?)?$`);

/**
 * Strips terminal control sequences from streamed output. A sequence split
 * across chunks is held back until the next chunk completes it; one still
 * unfinished when the process exits is dropped.
 */
export function createTerminalSanitizer(): { push(chunk: string): string } {
  let pending = '';
  return {
    push(chunk) {
      const text = (pending + chunk).replace(TERMINAL_SEQUENCE, '');
      const tail = INCOMPLETE_TAIL.exec(text);
      pending = tail?.[0] ?? '';
      return tail ? text.slice(0, tail.index) : text;
    },
  };
}

/** Windows environment names are case-insensitive, so an override replaces an inherited value whatever its casing. */
function mergeWindowsEnv(overrides: Record<string, string> = {}): Record<string, string> {
  const merged = { ...process.env } as Record<string, string>;
  for (const [key, value] of Object.entries(overrides)) {
    for (const existing of Object.keys(merged)) {
      if (existing.toUpperCase() === key.toUpperCase()) delete merged[existing];
    }
    merged[key] = value;
  }
  return merged;
}

/**
 * Paths are used as given. A bare name is searched on the configured PATH
 * first, because node-pty only searches the parent process's PATH.
 */
function resolveWindowsCommand(command: string, env: Record<string, string>): string {
  if (/[\\/]/.test(command)) return command;
  const find = (name: string): string | undefined =>
    Object.entries(env).find(([key]) => key.toUpperCase() === name)?.[1];
  const extensions = extname(command)
    ? ['']
    : (find('PATHEXT') ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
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
  if (spec.stdin !== undefined) {
    throw new Error(`${spec.command} cannot receive stdin when it runs under a pseudo-console`);
  }
  const { spawn: spawnPty } = await import('node-pty').catch((error: unknown) => {
    throw new Error(`${spec.command} needs a Windows pseudo-console, but node-pty could not be loaded`, {
      cause: error,
    });
  });
  if (signal?.aborted) return { code: null, stdout: '', stderr: '' };
  const env = mergeWindowsEnv(spec.env);
  const executable = resolveWindowsCommand(spec.command, env);
  if (/\.(cmd|bat)$/i.test(executable)) {
    throw new Error(
      `${spec.command} resolves to a batch file, which cannot run under a pseudo-console; set command to the executable`,
    );
  }
  const child = spawnPty(executable, spec.args, {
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
  const killPtyTree = (): Promise<void> =>
    new Promise<void>((done) => {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
      killer.on('error', () => {
        child.kill();
        done();
      });
      killer.on('close', () => done());
    });
  return new Promise<ExecResult>((resolve) => {
    const onAbort = (): void => {
      void killPtyTree();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    const sanitizer = createTerminalSanitizer();
    child.onData((data) => {
      const text = sanitizer.push(data);
      if (text === '') return;
      if (capture) stdout += text;
      onOutput?.(text, 'stdout');
    });
    child.onExit(async ({ exitCode }) => {
      signal?.removeEventListener('abort', onAbort);
      // Descendants that outlived the root may keep the worktree locked. taskkill can only find
      // those still linked to a live parent, so this is best effort; wait for it before resolving.
      await killPtyTree();
      // Releases the pseudo-console.
      try {
        child.kill();
      } catch {
        // Already released.
      }
      resolve({ code: exitCode, stdout, stderr: '' });
    });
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
