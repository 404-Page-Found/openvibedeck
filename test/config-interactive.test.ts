import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { loadConfig } from '../src/config/load.js';
import { type Prompter, editConfig, promptConfig, setupConfig } from '../src/config/interactive.js';
import { parseConfig } from '../src/config/schema.js';

const AGENTS = ['claude-code', 'copilot'];

function scriptedPrompter(answers: string[]): Prompter & { printed: string[] } {
  const printed: string[] = [];
  return {
    printed,
    ask: async () => answers.shift() ?? '',
    print: (line) => printed.push(line),
    close: () => {},
  };
}

describe('interactive config', () => {
  let directory: string;
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'ovd-interactive-'));
  });
  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it('keeps every current value when all answers are empty', async () => {
    const current = parseConfig({ concurrency: 4, filters: { pullRequests: { labels: ['agent'] } } });
    const result = await promptConfig(scriptedPrompter([]), current, AGENTS);
    expect(result).toEqual(current);
  });

  it('reprompts after an invalid answer', async () => {
    const prompter = scriptedPrompter(['copilot', '', 'abc', '5']);
    const result = await promptConfig(prompter, parseConfig({}), AGENTS);
    expect(result.defaultAgent).toBe('copilot');
    expect(result.concurrency).toBe(5);
    expect(prompter.printed.some((line) => line.includes('whole number'))).toBe(true);
  });

  it('writes a file that loads back to the same configuration', async () => {
    // Answers in prompt order: agent, model, concurrency, mode, poll, attempts, list limit, branch prefix,
    // worktree dir, keep worktrees, drafts, PR labels, any labels, exclude labels, authors, exclude authors,
    // review states, check statuses, base branches, include drafts, issue labels, assignee.
    const answers = [
      'copilot', 'gpt-x', '3', 'auto', '120', '2', '50', 'bot/', '-', 'yes', 'no',
      'agent, triage', '', '', 'alice', '', 'changes_requested', 'failing', 'main', 'yes', 'good first issue', '@me',
    ];
    const path = join(directory, 'config', 'acme', 'app', 'ovd.config.yaml');
    await setupConfig(path, scriptedPrompter(answers), AGENTS);

    const { config } = await loadConfig(directory, path);
    expect(config).toMatchObject({
      defaultAgent: 'copilot',
      concurrency: 3,
      mode: 'auto',
      pollIntervalSeconds: 120,
      maxAutoAttempts: 2,
      listLimit: 50,
      branchPrefix: 'bot/',
      keepWorktrees: true,
      draftPullRequests: false,
      agents: { copilot: { model: 'gpt-x' } },
      filters: {
        pullRequests: {
          labels: ['agent', 'triage'],
          authors: ['alice'],
          reviewStates: ['changes_requested'],
          checkStatuses: ['failing'],
          baseBranches: ['main'],
          includeDrafts: true,
        },
        issues: { labels: ['good first issue'], assignee: '@me' },
      },
    });
    expect(parseYaml(readFileSync(path, 'utf8'))).toMatchObject({ defaultAgent: 'copilot' });
  });

  it('asks again when the kept default agent is not a known agent', async () => {
    const prompter = scriptedPrompter(['']);
    const result = await promptConfig(prompter, parseConfig({ defaultAgent: 'gone' }), AGENTS);
    expect(result.defaultAgent).toBe('claude-code');
    expect(prompter.printed.some((line) => line.includes('not a valid choice'))).toBe(true);
  });

  it('edits an existing file, keeping retained values and clearing "-" answers', async () => {
    const path = join(directory, 'ovd.config.yaml');
    writeFileSync(path, 'defaultAgent: copilot\nconcurrency: 4\nfilters:\n  issues:\n    assignee: "@me"\n');
    // 21 empty answers keep everything; the 22nd (issue assignee) clears it.
    await editConfig(path, scriptedPrompter([...Array(21).fill(''), '-']), AGENTS);
    const { config } = await loadConfig(directory, path);
    expect(config).toMatchObject({ defaultAgent: 'copilot', concurrency: 4 });
    expect(config.filters.issues.assignee).toBeUndefined();
  });

  it('starts from defaults when the existing config is invalid', async () => {
    const path = join(directory, 'ovd.config.yaml');
    writeFileSync(path, 'concurrency: 0\n');
    const prompter = scriptedPrompter([]);
    await editConfig(path, prompter, AGENTS);
    expect(prompter.printed.some((line) => line.includes('invalid'))).toBe(true);
    const { config } = await loadConfig(directory, path);
    expect(config.concurrency).toBe(2);
  });

  it.skipIf(process.platform === 'win32')('keeps the permissions of an existing config when editing it', async () => {
    const path = join(directory, 'ovd.config.yaml');
    writeFileSync(path, 'concurrency: 2\n');
    chmodSync(path, 0o600);
    await editConfig(path, scriptedPrompter([]), AGENTS);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it('refuses to overwrite an existing config in setup', async () => {
    const path = join(directory, 'ovd.config.yaml');
    writeFileSync(path, 'concurrency: 2\n');
    await expect(setupConfig(path, scriptedPrompter([]), AGENTS)).rejects.toThrow('ovd config edit');
    expect(readFileSync(path, 'utf8')).toBe('concurrency: 2\n');
  });
});
