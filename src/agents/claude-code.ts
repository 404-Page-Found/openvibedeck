import { settingsOf, type AgentAdapter } from './types.js';

interface ContentBlock {
  type?: string;
  text?: string;
  name?: string;
  input?: unknown;
}

function summarize(value: unknown, max = 120): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value) ?? '';
  const flat = text.replace(/\s+/g, ' ');
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** Renders one line of Claude Code's `stream-json` output as readable text. */
export function formatClaudeStreamLine(line: string): string | null {
  if (line.trim() === '') return null;
  let event: { type?: string; message?: { content?: ContentBlock[] }; result?: unknown; is_error?: boolean };
  try {
    event = JSON.parse(line) as typeof event;
  } catch {
    return line;
  }
  if (typeof event !== 'object' || event === null) return line;
  if (event.type === 'assistant') {
    const parts = (event.message?.content ?? []).flatMap((block) => {
      if (block.type === 'text' && block.text) return [block.text];
      if (block.type === 'tool_use') return [`→ ${block.name ?? 'tool'} ${summarize(block.input)}`];
      return [];
    });
    return parts.length > 0 ? parts.join('\n') : null;
  }
  if (event.type === 'result') {
    return `${event.is_error ? '✗' : '✓'} ${summarize(event.result ?? '', 2000)}`;
  }
  return null;
}

/**
 * Claude Code CLI in print mode.
 *
 * Settings: `permissionMode` (default `acceptEdits`), `allowedTools` (string[]).
 */
export const claudeCode: AgentAdapter = {
  id: 'claude-code',
  displayName: 'Claude Code',
  settingTypes: { permissionMode: 'string', allowedTools: 'string[]' },
  buildCommand({ prompt, cwd, settings }) {
    const allowedTools = settingsOf.strings(settings, 'allowedTools');
    return {
      command: settingsOf.command(settings, 'claude'),
      args: [
        ...settingsOf.extraArgs(settings),
        '-p',
        prompt,
        '--output-format',
        'stream-json',
        '--verbose',
        '--permission-mode',
        settingsOf.string(settings, 'permissionMode') ?? 'acceptEdits',
        ...settingsOf.model(settings, '--model'),
        ...(allowedTools.length > 0 ? ['--allowedTools', allowedTools.join(',')] : []),
      ],
      cwd,
    };
  },
  formatLine: formatClaudeStreamLine,
};
