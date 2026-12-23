import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { parse as parseYaml, stringify } from 'yaml';
import { CONFIG_FILE_NAMES, isRepoSlug, repoConfigDirectories } from './load.js';
import { configSchema, parseConfig, type Config } from './schema.js';

export interface Prompter {
  ask(question: string): Promise<string>;
  print(line: string): void;
  close(): void;
}

export function createTerminalPrompter(): Prompter {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  rl.on('SIGINT', () => rl.close());
  return {
    ask: (question) =>
      new Promise((resolve, reject) => {
        const onClose = (): void => reject(new Error('Cancelled.'));
        rl.once('close', onClose);
        rl.question(question, (answer) => {
          rl.off('close', onClose);
          resolve(answer);
        });
      }),
    print: (line) => process.stdout.write(`${line}\n`),
    close: () => rl.close(),
  };
}

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

const ok = <T>(value: T): Parsed<T> => ({ ok: true, value });
const fail = (error: string): Parsed<never> => ({ ok: false, error });

/** Asks until the answer parses. An empty answer keeps the current value. */
async function ask<T>(
  prompter: Prompter,
  label: string,
  current: T,
  show: (value: T) => string,
  parse: (raw: string) => Parsed<T>,
): Promise<T> {
  for (;;) {
    const raw = (await prompter.ask(`${label} [${show(current)}]: `)).trim();
    if (raw === '') return current;
    const parsed = parse(raw);
    if (parsed.ok) return parsed.value;
    prompter.print(`  ${parsed.error}`);
  }
}

const showText = (value: string | undefined): string => (value === undefined || value === '' ? 'unset' : value);
const showList = (values: readonly string[]): string => (values.length ? values.join(', ') : 'none');
const showFlag = (value: boolean): string => (value ? 'yes' : 'no');

const askOptionalText = (prompter: Prompter, label: string, current: string | undefined) =>
  ask(prompter, label, current, showText, (raw) => ok(raw === '-' ? undefined : raw));

/** A current value that is not one of `options` (e.g. an unregistered agent) is never kept silently. */
const askChoice = <T extends string>(
  prompter: Prompter,
  label: string,
  current: T,
  options: readonly T[],
): Promise<T> => {
  const known = options.includes(current);
  if (!known) prompter.print(`  "${current}" is not a valid choice; pick one of: ${options.join(', ')}`);
  return ask(prompter, label, known ? current : (options[0] as T), (value) => value, (raw) =>
    options.includes(raw as T) ? ok(raw as T) : fail(`expected one of: ${options.join(', ')}`),
  );
};

const askBoolean = (prompter: Prompter, label: string, current: boolean) =>
  ask(prompter, label, current, showFlag, (raw) => {
    const value = raw.toLowerCase();
    if (['yes', 'y', 'true'].includes(value)) return ok(true);
    if (['no', 'n', 'false'].includes(value)) return ok(false);
    return fail('expected yes or no');
  });

const askInteger = (prompter: Prompter, label: string, current: number, min: number, max: number) => {
  const error = `expected a whole number from ${min} to ${max}`;
  return ask(prompter, label, current, String, (raw) => {
    const value = Number(raw);
    return /^\d+$/.test(raw) && value >= min && value <= max ? ok(value) : fail(error);
  });
};

/** Comma-separated values; "-" clears the list. */
const askList = <T extends string>(prompter: Prompter, label: string, current: readonly T[], allowed?: readonly T[]) =>
  ask(prompter, label, [...current], showList, (raw) => {
    if (raw === '-') return ok([]);
    const items = raw.split(',').map((item) => item.trim()).filter((item) => item !== '');
    const unknown = allowed && items.find((item) => !allowed.includes(item as T));
    return unknown
      ? fail(`unknown value "${unknown}"; expected one of: ${allowed?.join(', ')}`)
      : ok(items as T[]);
  });

const REVIEW_STATES = ['approved', 'changes_requested', 'review_required', 'none'] as const;
const CHECK_STATUSES = ['passing', 'failing', 'pending', 'none'] as const;

/** Asks for the user-facing settings, starting from `current`, and returns the validated result. */
export async function promptConfig(prompter: Prompter, current: Config, agentIds: readonly string[]): Promise<Config> {
  const next: Config = structuredClone(current);
  prompter.print('Press Enter to keep the value in brackets. Enter "-" to clear an optional value.');

  next.defaultAgent = await askChoice(prompter, 'Default agent', current.defaultAgent, agentIds);
  const agentId = next.defaultAgent;
  const model = await askOptionalText(prompter, `Model for ${agentId}`, current.agents[agentId]?.model);
  const agents = { ...next.agents };
  const section = { ...agents[agentId] };
  if (model === undefined) delete section.model;
  else section.model = model;
  if (Object.keys(section).length > 0) agents[agentId] = section;
  else delete agents[agentId];
  next.agents = agents;

  next.concurrency = await askInteger(prompter, 'Concurrency', current.concurrency, 1, 32);
  next.mode = await askChoice(prompter, 'Mode', current.mode, ['auto', 'manual'] as const);
  next.pollIntervalSeconds = await askInteger(prompter, 'Poll interval (seconds)', current.pollIntervalSeconds, 10, 86_400);
  next.maxAutoAttempts = await askInteger(prompter, 'Max auto attempts per PR', current.maxAutoAttempts, 1, Number.MAX_SAFE_INTEGER);
  next.listLimit = await askInteger(prompter, 'List limit', current.listLimit, 1, 1000);
  next.branchPrefix = await ask(prompter, 'Branch prefix', current.branchPrefix, (value) => value, (raw) => {
    const result = configSchema.shape.branchPrefix.safeParse(raw);
    return result.success ? ok(result.data) : fail(result.error.issues[0]?.message ?? 'invalid branch prefix');
  });
  next.worktreeDir = await askOptionalText(prompter, 'Worktree directory', current.worktreeDir || undefined);
  next.keepWorktrees = await askBoolean(prompter, 'Keep worktrees after success', current.keepWorktrees);
  next.draftPullRequests = await askBoolean(prompter, 'Open issue PRs as drafts', current.draftPullRequests);

  const pr = current.filters.pullRequests;
  next.filters = {
    pullRequests: {
      labels: await askList(prompter, 'PR labels (all required)', pr.labels),
      anyLabels: await askList(prompter, 'PR labels (any of)', pr.anyLabels),
      excludeLabels: await askList(prompter, 'PR labels to exclude', pr.excludeLabels),
      authors: await askList(prompter, 'PR authors', pr.authors),
      excludeAuthors: await askList(prompter, 'PR authors to exclude', pr.excludeAuthors),
      reviewStates: await askList(prompter, 'PR review states', pr.reviewStates, REVIEW_STATES),
      checkStatuses: await askList(prompter, 'PR check statuses', pr.checkStatuses, CHECK_STATUSES),
      baseBranches: await askList(prompter, 'PR base branches', pr.baseBranches),
      includeDrafts: await askBoolean(prompter, 'Include draft PRs', pr.includeDrafts),
    },
    issues: {
      labels: await askList(prompter, 'Issue labels', current.filters.issues.labels),
      assignee: await askOptionalText(prompter, 'Issue assignee (e.g. @me)', current.filters.issues.assignee),
    },
  };

  return parseConfig(JSON.parse(JSON.stringify(next)));
}

export function renderConfigYaml(config: Config): string {
  return stringify(JSON.parse(JSON.stringify(config)));
}

/** The per-repository config file that `ovd` reads and `ovd config` writes for `repo`. */
export async function configFileFor(repo: string, userDirectory = join(homedir(), '.ovd')): Promise<string> {
  if (!isRepoSlug(repo)) throw new Error(`expected "owner/name", got "${repo}"`);
  for (const directory of await repoConfigDirectories(userDirectory, repo)) {
    const existing = CONFIG_FILE_NAMES.map((name) => join(directory, name)).find((path) => existsSync(path));
    if (existing) return existing;
  }
  const [owner = '', name = ''] = repo.split('/');
  return join(userDirectory, 'config', owner, name, CONFIG_FILE_NAMES[0] ?? 'ovd.config.yaml');
}

const alreadyExists = (path: string): Error =>
  new Error(`A config file already exists at ${path}. Run "ovd config edit" to change it.`);

/**
 * `create` fails if the file exists, so concurrent setups cannot overwrite each other. `replace`
 * writes a temporary file first, so a failed write leaves the previous contents in place.
 */
async function saveConfig(path: string, config: Config, mode: 'create' | 'replace'): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const content = renderConfigYaml(config);
  if (mode === 'create') {
    await writeFile(path, content, { encoding: 'utf8', flag: 'wx' });
    return;
  }
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    const { mode } = await stat(path);
    await writeFile(temporary, content, 'utf8');
    await chmod(temporary, mode & 0o777);
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

export async function setupConfig(path: string, prompter: Prompter, agentIds: readonly string[]): Promise<void> {
  if (existsSync(path)) throw alreadyExists(path);
  const config = await promptConfig(prompter, parseConfig({}), agentIds);
  try {
    await saveConfig(path, config, 'create');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw alreadyExists(path);
    throw error;
  }
}

export async function editConfig(path: string, prompter: Prompter, agentIds: readonly string[]): Promise<void> {
  if (!existsSync(path)) {
    throw new Error(`No config file at ${path}. Run "ovd config setup" to create one.`);
  }
  let raw: unknown;
  try {
    raw = parseYaml(await readFile(path, 'utf8'));
  } catch (error) {
    throw new Error(`Could not parse ${path}: ${(error as Error).message}`);
  }
  let current: Config;
  try {
    current = parseConfig(raw);
  } catch (error) {
    prompter.print(`The existing config is invalid, so defaults are shown instead:\n${(error as Error).message}`);
    current = parseConfig({});
  }
  await saveConfig(path, await promptConfig(prompter, current, agentIds), 'replace');
}
