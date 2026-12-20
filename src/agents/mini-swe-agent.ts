import { settingsOf, type AgentAdapter } from './types.js';

/**
 * mini-SWE-agent's `mini` command, in yolo mode so it never waits for input.
 *
 * Settings: `config` (mini config file name or path).
 */
export const miniSweAgent: AgentAdapter = {
  id: 'mini-swe-agent',
  displayName: 'mini-SWE-agent',
  buildCommand({ prompt, cwd, settings }) {
    const config = settingsOf.string(settings, 'config');
    return {
      command: settingsOf.command(settings, 'mini'),
      args: [
        '--task',
        prompt,
        '--yolo',
        '--exit-immediately',
        ...settingsOf.model(settings, '--model'),
        ...(config ? ['--config', config] : []),
        ...settingsOf.extraArgs(settings),
      ],
      cwd,
    };
  },
};
