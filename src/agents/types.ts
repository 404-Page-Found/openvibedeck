import type { ExecResult, SpawnSpec } from '../util/exec.js';

/**
 * Per-agent settings from the `agents.<id>` section of the config file.
 * The common keys are understood by every adapter; adapters may read extra keys.
 */
export interface AgentSettings {
  /** Override the executable name or path. */
  command?: string;
  model?: string;
  /** Extra arguments inserted before the prompt. */
  extraArgs?: string[];
  /** Extra environment variables for the agent process. */
  env?: Record<string, string>;
  [key: string]: unknown;
}

export interface AgentRunContext {
  /** Single-line instruction. The full task lives in a file inside `cwd`. */
  prompt: string;
  /** Worktree the agent must operate in. */
  cwd: string;
  settings: AgentSettings;
}

export interface AgentAdapter {
  /** Stable identifier used in the config file. */
  readonly id: string;
  readonly displayName: string;
  /** Builds the non-interactive invocation. Must be pure: no I/O, no spawning. */
  buildCommand(context: AgentRunContext): SpawnSpec;
  /**
   * Optional: turn one raw stdout line into display text (for agents that emit
   * structured output). Return null to hide the line.
   */
  formatLine?(line: string): string | null;
  /** Optional: override the default "exit code 0 means success" rule. */
  isSuccess?(result: ExecResult): boolean;
}

export type AgentStatus = 'success' | 'failure' | 'cancelled';

export interface AgentResult {
  status: AgentStatus;
  exitCode: number | null;
  /** Human-readable reason when the status is not success. */
  message?: string;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

/** Helpers shared by adapters when reading settings. */
export const settingsOf = {
  command: (settings: AgentSettings, fallback: string): string =>
    typeof settings.command === 'string' && settings.command !== '' ? settings.command : fallback,
  model: (settings: AgentSettings, flag: string): string[] =>
    typeof settings.model === 'string' && settings.model !== '' ? [flag, settings.model] : [],
  extraArgs: (settings: AgentSettings): string[] => stringArray(settings.extraArgs),
  string: (settings: AgentSettings, key: string): string | undefined => {
    const value = settings[key];
    return typeof value === 'string' && value !== '' ? value : undefined;
  },
  boolean: (settings: AgentSettings, key: string, fallback: boolean): boolean => {
    const value = settings[key];
    return typeof value === 'boolean' ? value : fallback;
  },
  strings: (settings: AgentSettings, key: string): string[] => stringArray(settings[key]),
};
