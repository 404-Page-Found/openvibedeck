import { settingsOf, type AgentAdapter } from './types.js';

/**
 * Pi coding agent in print mode.
 *
 * Settings: `provider`.
 */
export const pi: AgentAdapter = {
  id: 'pi',
  displayName: 'Pi',
  settingTypes: { provider: 'string' },
  buildCommand({ prompt, cwd, settings }) {
    const provider = settingsOf.string(settings, 'provider');
    return {
      command: settingsOf.command(settings, 'pi'),
      args: [
        '-p',
        ...(provider ? ['--provider', provider] : []),
        ...settingsOf.model(settings, '--model'),
        ...settingsOf.extraArgs(settings),
        prompt,
      ],
      cwd,
    };
  },
};
