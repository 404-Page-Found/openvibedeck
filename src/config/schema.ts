import { z } from 'zod';

const stringList = z.array(z.string()).default([]);

const agentSettingsSchema = z.looseObject({
  command: z.string().optional(),
  model: z.string().optional(),
  extraArgs: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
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
  pollIntervalSeconds: z.number().int().min(10).default(60),
  /** Auto mode: how many times one PR may be driven per session. */
  maxAutoAttempts: z.number().int().min(1).default(3),
  /** Maximum number of issues / PRs fetched per refresh. */
  listLimit: z.number().int().min(1).max(1000).default(100),
  /** Where worktrees are created. Defaults to ~/.ovd/worktrees/<owner>-<repo>. */
  worktreeDir: z.string().optional(),
  branchPrefix: z.string().default('ovd/'),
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
  agents: z.record(z.string(), agentSettingsSchema).default({}),
});

export type Config = z.infer<typeof configSchema>;
export type Mode = Config['mode'];

export function parseConfig(raw: unknown): Config {
  const result = configSchema.safeParse(raw ?? {});
  if (!result.success) throw new Error(`Invalid configuration:\n${z.prettifyError(result.error)}`);
  return result.data;
}
