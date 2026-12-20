import { z } from 'zod';
import { getAgent, listAgents } from '../agents/registry.js';
import type { SettingType } from '../agents/types.js';

const stringList = z.array(z.string()).default([]);

const agentSettingsSchema = z.looseObject({
  command: z.string().optional(),
  model: z.string().optional(),
  extraArgs: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
});

const COMMON_AGENT_SETTINGS = new Set(['command', 'model', 'extraArgs', 'env']);

const SETTING_SCHEMAS: Record<SettingType, z.ZodType> = {
  string: z.string().min(1),
  boolean: z.boolean(),
  'string[]': z.array(z.string()),
};

/**
 * Agent sections are checked against the keys each adapter declares, so a typo
 * or a wrongly typed permission setting fails at load time instead of silently
 * falling back to the adapter's default.
 */
const agentsSchema = z.record(z.string(), agentSettingsSchema).superRefine((agents, context) => {
  for (const [id, settings] of Object.entries(agents)) {
    const adapter = getAgent(id);
    if (!adapter) {
      const known = listAgents()
        .map((agent) => agent.id)
        .join(', ');
      context.addIssue({ code: 'custom', path: [id], message: `unknown agent (available: ${known})` });
      continue;
    }
    for (const [key, value] of Object.entries(settings)) {
      if (COMMON_AGENT_SETTINGS.has(key)) continue;
      const type = adapter.settingTypes?.[key];
      if (type === undefined) {
        context.addIssue({ code: 'custom', path: [id, key], message: `unknown setting for ${id}` });
      } else if (!SETTING_SCHEMAS[type].safeParse(value).success) {
        context.addIssue({ code: 'custom', path: [id, key], message: `expected ${type}` });
      }
    }
  }
});

const pullRequestFilterSchema = z.strictObject({
  labels: stringList,
  anyLabels: stringList,
  excludeLabels: stringList,
  authors: stringList,
  excludeAuthors: stringList,
  reviewStates: z
    .array(z.enum(['approved', 'changes_requested', 'review_required', 'none']))
    .default([]),
  checkStatuses: z.array(z.enum(['passing', 'failing', 'pending', 'none'])).default([]),
  baseBranches: stringList,
  includeDrafts: z.boolean().default(false),
});

const issueFilterSchema = z.strictObject({
  labels: stringList,
  assignee: z.string().optional(),
});

export const configSchema = z.strictObject({
  /** `owner/name`; defaults to the repository of the current directory. */
  repo: z
    .string()
    .regex(/^[^/\s]+\/[^/\s]+$/, 'expected "owner/name"')
    .optional(),
  defaultAgent: z.string().default('claude-code'),
  /** Maximum number of issues and PRs processed in parallel. */
  concurrency: z.number().int().min(1).max(32).default(2),
  mode: z.enum(['auto', 'manual']).default('manual'),
  // The upper bound keeps the interval within what Node timers accept.
  pollIntervalSeconds: z.number().int().min(10).max(86_400).default(60),
  /** Auto mode: how many times one PR may be driven per session. */
  maxAutoAttempts: z.number().int().min(1).default(3),
  /** Maximum number of issues / PRs fetched per refresh. */
  listLimit: z.number().int().min(1).max(1000).default(100),
  /** Where worktrees are created. Defaults to ~/.ovd/worktrees; <owner>/<repo> is added below it. */
  worktreeDir: z.string().optional(),
  branchPrefix: z
    .string()
    .regex(
      /^[A-Za-z0-9_](?:[\w-]|[./](?![./]))*$/,
      'expected a non-empty git branch prefix of letters, digits, "_", "-", and single "." or "/"',
    )
    .default('ovd/'),
  /** Keep worktrees after a successful run (failed runs are always kept). */
  keepWorktrees: z.boolean().default(false),
  /** Open issue PRs as drafts. */
  draftPullRequests: z.boolean().default(false),
  filters: z
    .strictObject({
      pullRequests: pullRequestFilterSchema.prefault({}),
      issues: issueFilterSchema.prefault({}),
    })
    .prefault({}),
  agents: agentsSchema.default({}),
});

export type Config = z.infer<typeof configSchema>;
export type Mode = Config['mode'];

export function parseConfig(raw: unknown): Config {
  const result = configSchema.safeParse(raw ?? {});
  if (!result.success) throw new Error(`Invalid configuration:\n${z.prettifyError(result.error)}`);
  return result.data;
}
