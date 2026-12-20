import { settingsOf, type AgentAdapter } from './types.js';

/**
 * OpenAI Codex CLI via `codex exec`.
 *
 * Settings: `sandbox` (default `workspace-write`). That sandbox blocks network
 * access, so the agent cannot fetch CI logs with `gh` or install dependencies
 * unless the network is enabled, for example with
 * `extraArgs: ["-c", "sandbox_workspace_write.network_access=true"]`.
 */
export const codex: AgentAdapter = {
  id: 'codex',
  displayName: 'Codex CLI',
  settingTypes: { sandbox: 'string' },
  buildCommand({ prompt, cwd, settings }) {
    return {
      command: settingsOf.command(settings, 'codex'),
      args: [
        'exec',
        '--sandbox',
        settingsOf.string(settings, 'sandbox') ?? 'workspace-write',
        ...settingsOf.model(settings, '--model'),
        ...settingsOf.extraArgs(settings),
        prompt,
      ],
      cwd,
    };
  },
};
