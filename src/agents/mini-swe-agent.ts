import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { settingsOf, type AgentAdapter, type AgentRunContext } from './types.js';

const trajectoryPath = (context: AgentRunContext): string | undefined =>
  context.scratchDir === undefined ? undefined : join(context.scratchDir, 'mini.traj.json');

/**
 * mini-SWE-agent's `mini` command, in yolo mode so it never waits for input.
 *
 * `mini` exits 0 even when it stops at a cost, step or time limit, so the run
 * is judged by the exit status recorded in its trajectory file.
 *
 * Settings: `config` (mini config file name or path).
 */
export const miniSweAgent: AgentAdapter = {
  id: 'mini-swe-agent',
  displayName: 'mini-SWE-agent',
  settingTypes: { config: 'string' },
  buildCommand(context) {
    const { prompt, cwd, settings } = context;
    const config = settingsOf.string(settings, 'config');
    const trajectory = trajectoryPath(context);
    return {
      command: settingsOf.command(settings, 'mini'),
      args: [
        ...settingsOf.extraArgs(settings),
        '--task',
        prompt,
        '--yolo',
        '--exit-immediately',
        ...(trajectory ? ['--output', trajectory] : []),
        ...settingsOf.model(settings, '--model'),
        ...(config ? ['--config', config] : []),
      ],
      cwd,
      needsConsole: true,
    };
  },
  async verify(context) {
    const trajectory = trajectoryPath(context);
    if (trajectory === undefined) return undefined;
    let raw: string;
    try {
      raw = await readFile(trajectory, 'utf8');
    } catch {
      return 'did not write a trajectory, so its result cannot be confirmed';
    }
    const status = (JSON.parse(raw) as { info?: { exit_status?: unknown } }).info?.exit_status;
    return status === 'Submitted' ? undefined : `stopped without finishing (${String(status || 'unknown status')})`;
  },
};
