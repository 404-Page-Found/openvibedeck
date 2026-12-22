import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { claudeCode, formatClaudeStreamLine } from '../src/agents/claude-code.js';
import { cline } from '../src/agents/cline.js';
import { codex } from '../src/agents/codex.js';
import { copilot } from '../src/agents/copilot.js';
import { miniSweAgent } from '../src/agents/mini-swe-agent.js';
import { opencode } from '../src/agents/opencode.js';
import { pi } from '../src/agents/pi.js';
import { getAgent, listAgents } from '../src/agents/registry.js';
import { runAgent } from '../src/agents/run.js';
import type { AgentAdapter, AgentSettings } from '../src/agents/types.js';
import { fakeRunner } from './helpers.js';

const PROMPT = 'Do the task';
const CWD = '/work/tree';

const build = (adapter: AgentAdapter, settings: AgentSettings = {}) =>
  adapter.buildCommand({ prompt: PROMPT, cwd: CWD, settings });

describe('adapter command construction', () => {
  it('claude-code: print mode with streaming JSON and edit permissions', () => {
    expect(build(claudeCode)).toEqual({
      command: 'claude',
      args: ['-p', PROMPT, '--output-format', 'stream-json', '--verbose', '--permission-mode', 'acceptEdits'],
      cwd: CWD,
    });
    expect(
      build(claudeCode, {
        command: '/opt/claude',
        model: 'opus',
        permissionMode: 'bypassPermissions',
        allowedTools: ['Edit', 'Bash(npm test)'],
        extraArgs: ['--max-turns', '40'],
      }),
    ).toEqual({
      command: '/opt/claude',
      args: [
        '--max-turns',
        '40',
        '-p',
        PROMPT,
        '--output-format',
        'stream-json',
        '--verbose',
        '--permission-mode',
        'bypassPermissions',
        '--model',
        'opus',
        '--allowedTools',
        'Edit,Bash(npm test)',
      ],
      cwd: CWD,
    });
  });

  it('codex: exec with a workspace-write sandbox and the prompt last', () => {
    expect(build(codex)).toEqual({
      command: 'codex',
      args: ['exec', '--sandbox', 'workspace-write', PROMPT],
      cwd: CWD,
    });
    expect(build(codex, { model: 'gpt-5', sandbox: 'danger-full-access', extraArgs: ['--json'] }).args).toEqual([
      'exec',
      '--sandbox',
      'danger-full-access',
      '--model',
      'gpt-5',
      '--json',
      PROMPT,
    ]);
  });

  it('copilot: prompt mode with tool approval', () => {
    expect(build(copilot)).toEqual({
      command: 'copilot',
      args: ['-p', PROMPT, '--allow-all-tools', '--no-color'],
      cwd: CWD,
    });
    expect(
      build(copilot, { allowAllTools: false, allowTools: ['write', 'shell(npm)'], model: 'gpt-5' }).args,
    ).toEqual(['-p', PROMPT, '--allow-tool', 'write', '--allow-tool', 'shell(npm)', '--no-color', '--model', 'gpt-5']);
    expect(build(copilot, { extraArgs: ['--log-level', 'debug'] }).args.slice(0, 4)).toEqual([
      '--log-level', 'debug', '-p', PROMPT,
    ]);
  });

  it('cline: headless prompt with auto-approval', () => {
    expect(build(cline)).toEqual({
      command: 'cline',
      args: ['--auto-approve', 'true', PROMPT],
      cwd: CWD,
    });
    expect(build(cline, { autoApprove: false, provider: 'anthropic', model: 'sonnet' }).args).toEqual([
      '--auto-approve',
      'false',
      '--provider',
      'anthropic',
      '--model',
      'sonnet',
      PROMPT,
    ]);
  });

  it('opencode: run subcommand', () => {
    expect(build(opencode)).toEqual({
      command: 'opencode',
      args: ['run', '--auto', PROMPT],
      cwd: CWD,
    });
    expect(
      build(opencode, { autoApprove: false, model: 'anthropic/claude-sonnet', agent: 'build' }).args,
    ).toEqual(['run', '--model', 'anthropic/claude-sonnet', '--agent', 'build', PROMPT]);
  });

  it('pi: print mode', () => {
    expect(build(pi)).toEqual({ command: 'pi', args: ['-p', PROMPT], cwd: CWD });
    expect(build(pi, { provider: 'openai', model: 'gpt-4o' }).args).toEqual([
      '-p',
      '--provider',
      'openai',
      '--model',
      'gpt-4o',
      PROMPT,
    ]);
  });

  it('mini-swe-agent: yolo mode that exits when done', () => {
    expect(build(miniSweAgent)).toEqual({
      command: 'mini',
      args: ['--task', PROMPT, '--yolo', '--exit-immediately'],
      cwd: CWD,
      needsConsole: true,
    });
    expect(build(miniSweAgent, { model: 'claude-sonnet', config: 'mini.yaml' }).args).toEqual([
      '--task',
      PROMPT,
      '--yolo',
      '--exit-immediately',
      '--model',
      'claude-sonnet',
      '--config',
      'mini.yaml',
    ]);
  });

  it('mini-swe-agent: extra arguments go before the prompt, as the README documents', () => {
    expect(build(miniSweAgent, { extraArgs: ['--verbose'] }).args.slice(0, 3)).toEqual(['--verbose', '--task', PROMPT]);
  });

  it('never falls back to a permissive default for a wrongly typed setting', () => {
    const bad = (settings: object) => settings as unknown as AgentSettings;
    expect(() => build(copilot, bad({ allowAllTools: 'false' }))).toThrow(/allowAllTools/);
    expect(() => build(cline, bad({ autoApprove: 'false' }))).toThrow(/autoApprove/);
    expect(() => build(copilot, bad({ allowAllTools: false, allowTools: 'shell(git)' }))).toThrow(/allowTools/);
    expect(() => build(codex, bad({ extraArgs: 'nope' }))).toThrow(/extraArgs/);
    expect(build(codex, bad({ model: 5, command: '' }))).toEqual(build(codex));
  });

  it('mini-swe-agent: fails a run that stopped at a limit although mini exited 0', async () => {
    const scratchDir = mkdtempSync(join(tmpdir(), 'ovd-mini-'));
    try {
      const context = { prompt: PROMPT, cwd: CWD, settings: {}, scratchDir };
      const trajectory = join(scratchDir, 'mini.traj.json');
      expect(miniSweAgent.buildCommand(context).args).toEqual([
        '--task', PROMPT, '--yolo', '--exit-immediately', '--output', trajectory,
      ]);
      const run = (exitStatus?: string) =>
        runAgent(miniSweAgent, context, {
          runner: fakeRunner(() => {
            if (exitStatus !== undefined) writeFileSync(trajectory, JSON.stringify({ info: { exit_status: exitStatus } }));
            return {};
          }).runner,
        });

      expect(await run('Submitted')).toEqual({ status: 'success', exitCode: 0 });
      expect(await run('LimitsExceeded')).toEqual({
        status: 'failure',
        exitCode: 0,
        message: 'mini-SWE-agent stopped without finishing (LimitsExceeded)',
      });
      rmSync(trajectory);
      expect((await run()).status).toBe('failure');
    } finally {
      rmSync(scratchDir, { recursive: true, force: true });
    }
  });
});

describe('registry', () => {
  it('exposes every built-in adapter under a unique id', () => {
    const ids = listAgents().map((agent) => agent.id);
    expect(ids).toEqual(['claude-code', 'codex', 'copilot', 'cline', 'opencode', 'pi', 'mini-swe-agent']);
    expect(getAgent('pi')).toBe(pi);
    expect(getAgent('missing')).toBeUndefined();
  });
});

describe('runAgent', () => {
  const context = { prompt: PROMPT, cwd: CWD, settings: { env: { API_KEY_NAME: 'value' } } };

  it('spawns the built command and streams whole lines from both streams', async () => {
    const output: string[] = [];
    const { runner, calls } = fakeRunner((_spec, options) => {
      options.onOutput?.('first li', 'stdout');
      options.onOutput?.('ne\nsecond line\npartial', 'stdout');
      options.onOutput?.('warning\n', 'stderr');
      return {};
    });

    const result = await runAgent(codex, context, { runner, onOutput: (text) => output.push(text) });

    expect(result).toEqual({ status: 'success', exitCode: 0 });
    expect(calls).toEqual([{ ...build(codex), env: { API_KEY_NAME: 'value' } }]);
    expect(output).toEqual(['first line', 'second line', 'warning', 'partial']);
  });

  it('ends lines at carriage returns and emits an over-long line in pieces', async () => {
    const output: string[] = [];
    const { runner } = fakeRunner((_spec, options) => {
      options.onOutput?.('10%\r50%\r', 'stdout');
      options.onOutput?.('100%\r', 'stdout');
      options.onOutput?.('\ndone\r\n', 'stdout');
      options.onOutput?.('x'.repeat(40_000), 'stdout');
      return {};
    });
    await runAgent(codex, context, { runner, onOutput: (text) => output.push(text) });

    expect(output.slice(0, 4)).toEqual(['10%', '50%', '100%', 'done']);
    expect(output.slice(4).map((line) => line.length)).toEqual([16_384, 16_384, 7232]);
  });

  it('reports an adapter that cannot build its command as a failure', async () => {
    const { runner, calls } = fakeRunner();
    const result = await runAgent(copilot, { ...context, settings: { allowAllTools: 'no' } }, { runner });
    expect(result.status).toBe('failure');
    expect(result.message).toContain('allowAllTools');
    expect(calls).toEqual([]);
  });

  it('reports a non-zero exit as failure', async () => {
    const { runner } = fakeRunner(() => ({ code: 3 }));
    expect(await runAgent(pi, context, { runner })).toEqual({
      status: 'failure',
      exitCode: 3,
      message: 'Pi exited with code 3',
    });
  });

  it('reports cancellation when the signal is aborted during the run', async () => {
    const controller = new AbortController();
    const { runner } = fakeRunner(() => {
      controller.abort();
      return { code: null };
    });
    const result = await runAgent(cline, context, { runner, signal: controller.signal });
    expect(result.status).toBe('cancelled');
  });

  it('does not spawn anything when already cancelled', async () => {
    const controller = new AbortController();
    controller.abort();
    const { runner, calls } = fakeRunner();
    const result = await runAgent(opencode, context, { runner, signal: controller.signal });
    expect(result.status).toBe('cancelled');
    expect(calls).toEqual([]);
  });

  it('explains a missing executable', async () => {
    const result = await runAgent(miniSweAgent, context, {
      runner: async () => {
        throw Object.assign(new Error('spawn mini ENOENT'), { code: 'ENOENT' });
      },
    });
    expect(result).toEqual({
      status: 'failure',
      exitCode: null,
      message: 'mini-SWE-agent executable "mini" was not found on PATH',
    });
  });

  it('honours an adapter-specific success rule and line formatter', async () => {
    const adapter: AgentAdapter = {
      ...copilot,
      isSuccess: (result) => result.code === 7,
      formatLine: (line) => (line.startsWith('#') ? null : line.toUpperCase()),
    };
    const output: string[] = [];
    const { runner } = fakeRunner((_spec, options) => {
      options.onOutput?.('# hidden\nshown\n', 'stdout');
      return { code: 7 };
    });
    const result = await runAgent(adapter, context, { runner, onOutput: (text) => output.push(text) });
    expect(result.status).toBe('success');
    expect(output).toEqual(['SHOWN']);
  });
});

describe('formatClaudeStreamLine', () => {
  it('renders assistant text and tool calls, and hides other events', () => {
    const assistant = JSON.stringify({
      type: 'assistant',
      message: {
        content: [
          { type: 'text', text: 'Looking at the parser.' },
          { type: 'tool_use', name: 'Edit', input: { file_path: 'src/a.ts' } },
        ],
      },
    });
    expect(formatClaudeStreamLine(assistant)).toBe('Looking at the parser.\n→ Edit {"file_path":"src/a.ts"}');
    expect(formatClaudeStreamLine('{"type":"system","subtype":"init"}')).toBeNull();
    expect(formatClaudeStreamLine('{"type":"result","result":"Done","is_error":false}')).toBe('✓ Done');
    expect(formatClaudeStreamLine('{"type":"result","result":"Out of turns","is_error":true}')).toBe('✗ Out of turns');
  });

  it('passes through anything that is not JSON', () => {
    expect(formatClaudeStreamLine('plain text')).toBe('plain text');
    expect(formatClaudeStreamLine('   ')).toBeNull();
  });
});
