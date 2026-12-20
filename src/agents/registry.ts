import type { AgentAdapter } from './types.js';
import { claudeCode } from './claude-code.js';
import { cline } from './cline.js';
import { codex } from './codex.js';
import { copilot } from './copilot.js';
import { miniSweAgent } from './mini-swe-agent.js';
import { opencode } from './opencode.js';
import { pi } from './pi.js';

const adapters = new Map<string, AgentAdapter>();

/** Registers an adapter so it can be selected by id in the config and the TUI. */
export function registerAgent(adapter: AgentAdapter): void {
  adapters.set(adapter.id, adapter);
}

export function getAgent(id: string): AgentAdapter | undefined {
  return adapters.get(id);
}

export function listAgents(): AgentAdapter[] {
  return [...adapters.values()];
}

for (const adapter of [claudeCode, codex, copilot, cline, opencode, pi, miniSweAgent]) {
  registerAgent(adapter);
}
