import { settingsOf, type AgentAdapter } from './types.js';

/**
 * Cline CLI in headless mode (a prompt argument runs the task and exits).
 *
 * Settings: `autoApprove` (default true), `provider`.
 */
export const cline: AgentAdapter = {
  id: 'cline',
  displayName: 'Cline',
  settingTypes: { autoApprove: 'boolean', provider: 'string' },
  buildCommand({ prompt, cwd, settings }) {
    const provider = settingsOf.string(settings, 'provider');
    return {
      command: settingsOf.command(settings, 'cline'),
      args: [
        '--auto-approve',
        String(settingsOf.boolean(settings, 'autoApprove', true)),
        ...(provider ? ['--provider', provider] : []),
        ...settingsOf.model(settings, '--model'),
        ...settingsOf.extraArgs(settings),
        prompt,
      ],
      cwd,
    };
  },
};
