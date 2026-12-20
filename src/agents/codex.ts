import { settingsOf, type AgentAdapter } from './types.js';

/**
 * OpenAI Codex CLI via `codex exec`.
 *
 * Settings: `sandbox` (default `workspace-write`).
 */
export const codex: AgentAdapter = {
  id: 'codex',
  displayName: 'Codex CLI',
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
