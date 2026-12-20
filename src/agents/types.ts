import type { ExecResult, SpawnSpec } from '../util/exec.js';

/**
 * Per-agent settings from the `agents.<id>` section of the config file.
 * The common keys are understood by every adapter; an adapter declares any
 * further keys it reads in `settingTypes`.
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

export type SettingType = 'string' | 'boolean' | 'string[]';

export interface AgentRunContext {
  /** Single-line instruction. The full task lives in a file inside `cwd`. */
  prompt: string;
  /** Worktree the agent must operate in. */
  cwd: string;
  settings: AgentSettings;
  /** Per-run directory outside the worktree for files that must not be committed. */
  scratchDir?: string;
}

export interface AgentAdapter {
  /** Stable identifier used in the config file. */
  readonly id: string;
  readonly displayName: string;
  /**
   * The adapter-specific keys accepted under `agents.<id>`, with their types.
   * The config is rejected when it contains any other key or a wrong type.
   */
  readonly settingTypes?: Readonly<Record<string, SettingType>>;
  /** Builds the non-interactive invocation. Must be pure: no I/O, no spawning. */
  buildCommand(context: AgentRunContext): SpawnSpec;
  /**
   * Optional: turn one raw stdout line into display text (for agents that emit
   * structured output). Return null to hide the line.
   */
  formatLine?(line: string): string | null;
  /**
   * Optional: override the default "exit code 0 means success" rule. Only the
   * exit code is available: agent output is streamed, not buffered.
   */
  isSuccess?(result: Pick<ExecResult, 'code'>): boolean;
  /**
   * Optional: inspect the outcome of a run that exited successfully. Return a
   * reason (phrased to follow the agent name) to turn it into a failure.
   */
  verify?(context: AgentRunContext): Promise<string | undefined>;
}

export type AgentStatus = 'success' | 'failure' | 'cancelled';

export interface AgentResult {
  status: AgentStatus;
  exitCode: number | null;
  /** Human-readable reason when the status is not success. */
  message?: string;
}

function stringArray(value: unknown, key: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new Error(`setting "${key}" must be a list of strings`);
  }
  return value as string[];
}

/**
 * Helpers shared by adapters when reading settings. The config schema already
 * rejects bad values; the list and boolean helpers also throw, so a setting
 * that controls permissions can never silently fall back to a default.
 */
export const settingsOf = {
  command: (settings: AgentSettings, fallback: string): string =>
    typeof settings.command === 'string' && settings.command !== '' ? settings.command : fallback,
  model: (settings: AgentSettings, flag: string): string[] =>
    typeof settings.model === 'string' && settings.model !== '' ? [flag, settings.model] : [],
  extraArgs: (settings: AgentSettings): string[] => stringArray(settings.extraArgs, 'extraArgs'),
  string: (settings: AgentSettings, key: string): string | undefined => {
    // Empty values are rejected by the config schema, so "" never reaches here.
    const value = settings[key];
    return typeof value === 'string' && value !== '' ? value : undefined;
  },
  boolean: (settings: AgentSettings, key: string, fallback: boolean): boolean => {
    const value = settings[key];
    if (value === undefined) return fallback;
    if (typeof value !== 'boolean') throw new Error(`setting "${key}" must be true or false`);
    return value;
  },
  strings: (settings: AgentSettings, key: string): string[] => stringArray(settings[key], key),
};
