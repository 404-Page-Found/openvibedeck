import { settingsOf, type AgentAdapter } from './types.js';

/**
 * GitHub Copilot CLI in prompt mode.
 *
 * Settings: `allowAllTools` (default true; prompt mode cannot ask for approval),
 * `allowTools` (string[], used instead when `allowAllTools` is false).
 */
export const copilot: AgentAdapter = {
  id: 'copilot',
  displayName: 'GitHub Copilot CLI',
  buildCommand({ prompt, cwd, settings }) {
    const permissions = settingsOf.boolean(settings, 'allowAllTools', true)
      ? ['--allow-all-tools']
      : settingsOf.strings(settings, 'allowTools').flatMap((tool) => ['--allow-tool', tool]);
    return {
      command: settingsOf.command(settings, 'copilot'),
      args: [
        '-p',
        prompt,
        ...permissions,
        '--no-color',
        ...settingsOf.model(settings, '--model'),
        ...settingsOf.extraArgs(settings),
      ],
      cwd,
    };
  },
};
