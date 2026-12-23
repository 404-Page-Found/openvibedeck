#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { render } from 'ink';
import { getAgent, listAgents } from './agents/registry.js';
import { loadConfig, resolveWorktreeRoot } from './config/load.js';
import { configFileFor, createTerminalPrompter, editConfig, setupConfig } from './config/interactive.js';
import { parseConfig, type Config } from './config/schema.js';
import { Deck } from './core/deck.js';
import { JobRunner } from './core/jobs.js';
import { Git } from './git/git.js';
import { GitHub } from './github/github.js';
import { App } from './tui/App.js';
import { spawnRunner } from './util/exec.js';

const HELP = `OpenVibeDeck - turn GitHub issues into pull requests and drive PRs through review.

Usage:
  ovd [options]          Start the TUI (run inside a clone of the target repository)
  ovd doctor [options]   Check configuration, authentication and agent CLIs
  ovd config setup       Interactively create the configuration for the target repository
  ovd config edit        Interactively edit the existing configuration (values are kept unless changed)

Options:
  -c, --config <path>    Config file (default: ~/.ovd/config/<owner>/<repo>/ovd.config.{yaml,yml}, or ~/.ovd/ovd.config.{yaml,yml};
                         a deprecated ovd.config.{yaml,yml} in the current directory or repository root is also read)
  -r, --repo <owner/name>  Target repository; must be the one this clone's origin points to
  -a, --agent <id>       Default agent (${listAgents()
    .map((agent) => agent.id)
    .join(', ')})
  -m, --mode <mode>      PR driving mode: auto or manual
  -n, --concurrency <n>  Maximum number of issues/PRs processed in parallel
  -h, --help             Show this help
  -v, --version          Show the version
`;

function version(): string {
  const manifest = JSON.parse(
    readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  ) as { version: string };
  return manifest.version;
}

const SHUTDOWN_TIMEOUT_MS = 8000;

const sameRepo = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/**
 * Jobs fetch from and push to the clone's `origin`, so the GitHub repository
 * they target must be that same repository. Returns the problem, if any.
 */
async function originMismatch(git: Git, github: GitHub, repo: string): Promise<string | undefined> {
  const origin = await git.remoteRepo().catch(() => undefined);
  if (origin === undefined) {
    return 'could not read a GitHub repository from the "origin" remote of this clone';
  }
  if (sameRepo(origin, repo)) return undefined;
  // The remote URL may still use a name from before a rename or transfer.
  const canonical = await github.repoInfo(origin).then(
    (info) => info.repo,
    () => undefined,
  );
  if (canonical !== undefined && sameRepo(canonical, repo)) return undefined;
  return `the target repository ${repo} is not the one this clone's origin points to (${origin}); run ovd inside a clone of ${repo}`;
}

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      config: { type: 'string', short: 'c' },
      repo: { type: 'string', short: 'r' },
      agent: { type: 'string', short: 'a' },
      mode: { type: 'string', short: 'm' },
      concurrency: { type: 'string', short: 'n' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
    },
  });
  if (values.help) {
    process.stdout.write(HELP);
    return 0;
  }
  if (values.version) {
    process.stdout.write(`${version()}\n`);
    return 0;
  }
  const command = positionals[0] ?? 'tui';
  if (command !== 'tui' && command !== 'doctor' && command !== 'config') {
    throw new Error(`Unknown command "${command}". Run "ovd --help".`);
  }

  const cwd = process.cwd();
  const repoRoot = await Git.findRoot(spawnRunner, cwd).catch(() => undefined);
  const originRepo =
    repoRoot === undefined
      ? undefined
      : await new Git(spawnRunner, repoRoot).remoteRepo().catch(() => undefined);
  // Checked before the config is loaded, so an invalid config can still be repaired with `ovd config edit`.
  if (command === 'config') {
    return configCommand(positionals[1], values.config, values.repo ?? originRepo, cwd);
  }
  const loaded = await loadConfig(
    cwd,
    values.config,
    repoRoot === undefined ? [] : [repoRoot],
    undefined,
    values.repo ?? originRepo,
  );
  // Re-validate so command-line overrides get the same checks as the file.
  const config: Config = parseConfig({
    ...loaded.config,
    ...(values.repo ? { repo: values.repo } : {}),
    ...(values.agent ? { defaultAgent: values.agent } : {}),
    ...(values.mode ? { mode: values.mode } : {}),
    ...(values.concurrency ? { concurrency: Number(values.concurrency) } : {}),
  });

  const github = new GitHub(spawnRunner, cwd);

  if (command === 'doctor') return doctor(config, loaded.path, github, cwd, repoRoot);

  if (!getAgent(config.defaultAgent)) {
    throw new Error(
      `Unknown default agent "${config.defaultAgent}". Available: ${listAgents()
        .map((agent) => agent.id)
        .join(', ')}`,
    );
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error('The ovd TUI needs an interactive terminal. Use "ovd doctor" for a non-interactive check.');
  }

  if (repoRoot === undefined) {
    throw new Error('ovd must be started inside a git clone of the target repository.');
  }
  const auth = await github.checkAuth();
  if (!auth.ok) {
    throw new Error(`Not authenticated with GitHub. Run "gh auth login" or set GH_TOKEN.\n${auth.detail}`);
  }
  const { repo, defaultBranch } = await github.repoInfo(config.repo);
  const git = new Git(spawnRunner, repoRoot);
  const mismatch = await originMismatch(git, github, repo);
  if (mismatch !== undefined) throw new Error(`Cannot start: ${mismatch}.`);

  const jobs = new JobRunner({
    config,
    repo,
    defaultBranch,
    worktreeRoot: resolveWorktreeRoot(config, repo),
    github,
    git,
    getAgent,
    runner: spawnRunner,
  });
  const deck = new Deck({
    config,
    repo,
    github,
    runJob: jobs.run,
    agentIds: listAgents().map((agent) => agent.id),
  });

  deck.start();
  const app = render(<App deck={deck} />, { exitOnCtrlC: false, alternateScreen: true });

  // Agents run in their own process groups, so they would outlive ovd when the
  // terminal closes or ovd is terminated; cancel them before exiting.
  const shutdown = (): void => {
    deck.stop();
    deck.queue.cancelAll();
    const timeout = new Promise<void>((resolve) => setTimeout(resolve, SHUTDOWN_TIMEOUT_MS));
    void Promise.race([deck.queue.idle(), timeout]).then(() => {
      app.unmount();
      process.exit(1);
    });
  };
  const signals = ['SIGHUP', 'SIGTERM'] as const;
  for (const name of signals) process.once(name, shutdown);

  await app.waitUntilExit();
  for (const name of signals) process.off(name, shutdown);
  deck.stop();
  return 0;
}

async function configCommand(
  action: string | undefined,
  explicitPath: string | undefined,
  repo: string | undefined,
  cwd: string,
): Promise<number> {
  if (action !== 'setup' && action !== 'edit') throw new Error('Usage: ovd config setup|edit');
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error(`"ovd config ${action}" needs an interactive terminal.`);
  }
  const path = explicitPath
    ? resolve(cwd, explicitPath)
    : repo !== undefined
      ? await configFileFor(repo)
      : undefined;
  if (path === undefined) {
    throw new Error('Could not determine the target repository. Pass --repo <owner/name>, run inside a clone of it, or pass --config <path>.');
  }
  const agentIds = listAgents().map((agent) => agent.id);
  const prompter = createTerminalPrompter();
  try {
    if (action === 'setup') await setupConfig(path, prompter, agentIds);
    else await editConfig(path, prompter, agentIds);
  } finally {
    prompter.close();
  }
  process.stdout.write(`Saved ${path}\n`);
  return 0;
}

async function doctor(
  config: Config,
  configPath: string | undefined,
  github: GitHub,
  cwd: string,
  root: string | undefined,
): Promise<number> {
  const lines: string[] = [];
  let ok = true;
  const report = (good: boolean, label: string, detail: string): void => {
    lines.push(`${good ? '✔' : '✘'} ${label}: ${detail}`);
  };

  report(true, 'config', configPath ?? 'no config file found, using defaults');
  report(true, 'mode / concurrency', `${config.mode} / ${config.concurrency}`);

  report(root !== undefined, 'git clone', root ?? 'the current directory is not inside a git repository');
  ok &&= root !== undefined;

  const auth = await github.checkAuth();
  report(auth.ok, 'GitHub auth', auth.ok ? auth.detail : 'run "gh auth login" or set GH_TOKEN');
  ok &&= auth.ok;

  if (auth.ok) {
    try {
      const info = await github.repoInfo(config.repo);
      report(true, 'repository', `${info.repo} (default branch ${info.defaultBranch})`);
      if (root !== undefined) {
        const mismatch = await originMismatch(new Git(spawnRunner, root), github, info.repo);
        report(mismatch === undefined, 'origin remote', mismatch ?? `matches ${info.repo}`);
        ok &&= mismatch === undefined;
      }
    } catch (error) {
      report(false, 'repository', (error as Error).message.split('\n')[0] ?? 'unknown error');
      ok = false;
    }
  }

  lines.push('', 'Agents:');
  for (const agent of listAgents()) {
    const settings = config.agents[agent.id] ?? {};
    const built = agent.buildCommand({ prompt: '', cwd, settings });
    const executable = built.command;
    // Same environment as a real run, so an agent found through a configured PATH counts.
    const found = await spawnRunner({
      command: executable,
      args: ['--version'],
      env: { ...settings.env, ...built.env },
    }).then(
      () => true,
      () => false,
    );
    const isDefault = agent.id === config.defaultAgent;
    report(
      found,
      `${agent.id}${isDefault ? ' (default)' : ''}`,
      found ? `"${executable}" found` : `"${executable}" not found on PATH`,
    );
    if (isDefault && !found) ok = false;
  }
  if (!getAgent(config.defaultAgent)) {
    report(false, 'default agent', `"${config.defaultAgent}" is not a known agent`);
    ok = false;
  }

  process.stdout.write(`${lines.join('\n')}\n`);
  return ok ? 0 : 1;
}

// process.exit() can cut off output that is still buffered when stdout or
// stderr is a pipe, so exit from the write callback, once it has been flushed.
main().then(
  (code) => process.stdout.write('', () => process.exit(code)),
  (error: unknown) => {
    process.stderr.write(`ovd: ${error instanceof Error ? error.message : String(error)}\n`, () => process.exit(1));
  },
);
