import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig, resolveWorktreeRoot } from '../src/config/load.js';
import { parseConfig } from '../src/config/schema.js';

describe('config', () => {
  let directory: string;
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'ovd-config-'));
  });
  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it('falls back to defaults when there is no config file', async () => {
    const { config, path } = await loadConfig(directory, undefined, [], join(directory, 'user'));
    expect(path).toBeUndefined();
    expect(config).toMatchObject({
      defaultAgent: 'claude-code',
      concurrency: 2,
      mode: 'manual',
      branchPrefix: 'ovd/',
      agents: {},
    });
    expect(config.filters.pullRequests).toMatchObject({ labels: [], includeDrafts: false });
  });

  it('resolves a relative worktreeDir against the config file, not the working directory', async () => {
    writeFileSync(join(directory, 'ovd.config.yaml'), 'worktreeDir: work/trees\n');
    const { config } = await loadConfig(directory);
    expect(config.worktreeDir).toBe(join(directory, 'work', 'trees'));
  });

  it('keeps an empty worktreeDir unset so the default root is used', async () => {
    writeFileSync(join(directory, 'ovd.config.yaml'), "worktreeDir: ''\n");
    const { config } = await loadConfig(directory);
    expect(config.worktreeDir).toBe('');
    expect(resolveWorktreeRoot(config, 'acme/app', directory)).toBe(join(directory, '.ovd', 'worktrees', 'acme', 'app'));
  });

  it('rejects an empty value for a typed agent setting', () => {
    expect(() => parseConfig({ agents: { 'claude-code': { permissionMode: '' } } })).toThrow(/permissionMode/);
  });

  it('reads filters, concurrency and per-agent settings from YAML', async () => {
    writeFileSync(
      join(directory, 'ovd.config.yaml'),
      [
        'repo: acme/app',
        'mode: auto',
        'concurrency: 4',
        'defaultAgent: codex',
        'filters:',
        '  pullRequests:',
        '    labels: [agent]',
        '    reviewStates: [changes_requested]',
        '    checkStatuses: [failing]',
        'agents:',
        '  codex:',
        '    model: gpt-5',
        '    sandbox: workspace-write',
        '    extraArgs: ["--json"]',
      ].join('\n'),
    );
    const { config, path } = await loadConfig(directory);
    expect(path).toBe(join(directory, 'ovd.config.yaml'));
    expect(config).toMatchObject({ repo: 'acme/app', mode: 'auto', concurrency: 4, defaultAgent: 'codex' });
    expect(config.filters.pullRequests.reviewStates).toEqual(['changes_requested']);
    expect(config.agents.codex).toEqual({ model: 'gpt-5', sandbox: 'workspace-write', extraArgs: ['--json'] });
  });

  it('rejects unknown keys and invalid values with a readable message', () => {
    expect(() => parseConfig({ concurency: 3 })).toThrow(/Invalid configuration/);
    expect(() => parseConfig({ concurrency: 0 })).toThrow(/concurrency/);
    expect(() => parseConfig({ mode: 'sometimes' })).toThrow(/mode/);
    expect(() => parseConfig({ repo: 'not-a-repo' })).toThrow(/owner\/name/);
    expect(() => parseConfig({ filters: { pullRequests: { reviewStates: ['maybe'] } } })).toThrow(/reviewStates/);
  });

  it('validates agent sections against what each agent accepts', () => {
    expect(() => parseConfig({ agents: { 'claude-code': { permisionMode: 'acceptEdits' } } })).toThrow(/permisionMode/);
    expect(() => parseConfig({ agents: { claude: {} } })).toThrow(/unknown agent/);
    expect(() => parseConfig({ agents: { copilot: { allowAllTools: 'false' } } })).toThrow(/allowAllTools/);
    expect(() => parseConfig({ agents: { cline: { autoApprove: 'false' } } })).toThrow(/autoApprove/);
    expect(() => parseConfig({ agents: { copilot: { allowTools: 'shell(git)' } } })).toThrow(/allowTools/);
    expect(parseConfig({ agents: { copilot: { allowAllTools: false, allowTools: ['shell(git)'] } } }).agents.copilot).toEqual({
      allowAllTools: false,
      allowTools: ['shell(git)'],
    });
  });

  it('accepts only usable branch prefixes and poll intervals', () => {
    for (const branchPrefix of ['', '-x/', '/x', 'a..b/', 'a//b', 'a b/']) {
      expect(() => parseConfig({ branchPrefix })).toThrow(/branchPrefix/);
    }
    expect(parseConfig({ branchPrefix: 'bots/ovd-' }).branchPrefix).toBe('bots/ovd-');
    expect(() => parseConfig({ pollIntervalSeconds: 3_000_000 })).toThrow(/pollIntervalSeconds/);
  });

  it('finds the config file in a fallback directory, preferring the given one', async () => {
    const nested = join(directory, 'packages', 'app');
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(directory, 'ovd.config.yaml'), 'concurrency: 5\n');
    expect((await loadConfig(nested, undefined, [directory])).config.concurrency).toBe(5);

    writeFileSync(join(nested, 'ovd.config.yml'), 'concurrency: 7\n');
    expect((await loadConfig(nested, undefined, [directory])).config.concurrency).toBe(7);
  });

  it('reads the per-repository config from the user directory, ahead of legacy project files', async () => {
    const userDirectory = join(directory, 'user');
    const repoConfigDirectory = join(userDirectory, 'config', 'acme', 'app');
    const project = join(directory, 'project');
    mkdirSync(repoConfigDirectory, { recursive: true });
    mkdirSync(project);
    writeFileSync(join(repoConfigDirectory, 'ovd.config.yaml'), 'worktreeDir: work/trees\nconcurrency: 6\n');
    writeFileSync(join(project, 'ovd.config.yaml'), 'concurrency: 4\n');

    const { config, path } = await loadConfig(project, undefined, [], userDirectory, 'acme/app');
    expect(path).toBe(join(repoConfigDirectory, 'ovd.config.yaml'));
    expect(config.concurrency).toBe(6);
    expect(config.worktreeDir).toBe(join(repoConfigDirectory, 'work', 'trees'));

    expect((await loadConfig(project, undefined, [], userDirectory, 'acme/other')).config.concurrency).toBe(4);
    expect((await loadConfig(project, 'ovd.config.yaml', [], userDirectory, 'acme/app')).config.concurrency).toBe(4);
  });

  it('does not let a repository name escape the user config directory', async () => {
    const userDirectory = join(directory, 'user');
    mkdirSync(join(directory, 'escape'), { recursive: true });
    mkdirSync(join(userDirectory, 'app'), { recursive: true });
    writeFileSync(join(directory, 'escape', 'ovd.config.yaml'), 'concurrency: 9\n');
    writeFileSync(join(userDirectory, 'app', 'ovd.config.yaml'), 'concurrency: 9\n');
    for (const repo of ['../../escape', '..\\..\\escape', 'acme/..', '../app', './app']) {
      expect((await loadConfig(directory, undefined, [], userDirectory, repo)).config.concurrency).toBe(2);
    }
  });

  it('matches the repository directory regardless of letter case', async () => {
    const userDirectory = join(directory, 'user');
    mkdirSync(join(userDirectory, 'config', 'Acme', 'App'), { recursive: true });
    writeFileSync(join(userDirectory, 'config', 'Acme', 'App', 'ovd.config.yaml'), 'concurrency: 6\n');
    for (const repo of ['acme/app', 'ACME/APP', 'Acme/App']) {
      expect((await loadConfig(directory, undefined, [], userDirectory, repo)).config.concurrency).toBe(6);
    }
  });

  it('uses the user config directory only when no project config exists', async () => {
    const userDirectory = join(directory, 'user');
    const project = join(directory, 'project');
    mkdirSync(userDirectory);
    mkdirSync(project);
    writeFileSync(join(userDirectory, 'ovd.config.yaml'), 'concurrency: 3\n');
    expect((await loadConfig(project, undefined, [], userDirectory)).config.concurrency).toBe(3);

    writeFileSync(join(project, 'ovd.config.yaml'), 'concurrency: 4\n');
    expect((await loadConfig(project, undefined, [], userDirectory)).config.concurrency).toBe(4);
  });

  it('fails clearly for a missing explicit file', async () => {
    await expect(loadConfig(directory, 'nope.yaml')).rejects.toThrow(/Config file not found/);
  });

  it('places worktrees under the home directory unless configured', () => {
    expect(resolveWorktreeRoot(parseConfig({}), 'acme/app', join('home', 'me'))).toBe(
      join('home', 'me', '.ovd', 'worktrees', 'acme', 'app'),
    );
    expect(resolveWorktreeRoot(parseConfig({ worktreeDir: '~/trees' }), 'acme/app', directory)).toBe(
      join(directory, 'trees', 'acme', 'app'),
    );
    expect(resolveWorktreeRoot(parseConfig({}), 'a-b/c', 'home')).not.toBe(
      resolveWorktreeRoot(parseConfig({}), 'a/b-c', 'home'),
    );
  });
});
