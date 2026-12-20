import { settingsOf, type AgentAdapter } from './types.js';

/**
 * OpenCode CLI via `opencode run`.
 *
 * Settings: `autoApprove` (default true), `agent`. `model` uses `provider/model`.
 */
export const opencode: AgentAdapter = {
  id: 'opencode',
  displayName: 'OpenCode',
  settingTypes: { autoApprove: 'boolean', agent: 'string' },
  buildCommand({ prompt, cwd, settings }) {
    const agent = settingsOf.string(settings, 'agent');
    return {
      command: settingsOf.command(settings, 'opencode'),
      args: [
        'run',
        ...(settingsOf.boolean(settings, 'autoApprove', true) ? ['--auto'] : []),
        ...settingsOf.model(settings, '--model'),
        ...(agent ? ['--agent', agent] : []),
        ...settingsOf.extraArgs(settings),
        prompt,
      ],
      cwd,
    };
  },
};
