import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
    const { config, path } = await loadConfig(directory);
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

  it('fails clearly for a missing explicit file', async () => {
    await expect(loadConfig(directory, 'nope.yaml')).rejects.toThrow(/Config file not found/);
  });

  it('places worktrees under the home directory unless configured', () => {
    expect(resolveWorktreeRoot(parseConfig({}), 'acme/app', join('home', 'me'))).toBe(
      join('home', 'me', '.ovd', 'worktrees', 'acme-app'),
    );
    expect(resolveWorktreeRoot(parseConfig({ worktreeDir: '~/trees' }), 'acme/app', directory)).toBe(
      join(directory, 'trees', 'acme-app'),
    );
  });
});
