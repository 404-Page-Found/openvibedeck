import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { parseConfig, type Config } from './schema.js';

export const CONFIG_FILE_NAMES = ['ovd.config.yaml', 'ovd.config.yml'];

export interface LoadedConfig {
  config: Config;
  /** Path of the file that was read, or undefined when defaults were used. */
  path?: string;
}

/** Loads `explicitPath`, or the first config file found in `directory`, or defaults. */
export async function loadConfig(directory: string, explicitPath?: string): Promise<LoadedConfig> {
  const path = explicitPath
    ? resolve(directory, explicitPath)
    : CONFIG_FILE_NAMES.map((name) => join(directory, name)).find((candidate) => existsSync(candidate));
  if (path === undefined) return { config: parseConfig({}) };
  if (!existsSync(path)) throw new Error(`Config file not found: ${path}`);
  let raw: unknown;
  try {
    raw = parseYaml(await readFile(path, 'utf8'));
  } catch (error) {
    throw new Error(`Could not parse ${path}: ${(error as Error).message}`);
  }
  return { config: parseConfig(raw), path };
}

export function resolveWorktreeRoot(config: Config, repo: string, home = homedir()): string {
  const slug = repo.replace('/', '-');
  if (!config.worktreeDir) return join(home, '.ovd', 'worktrees', slug);
  const expanded = config.worktreeDir.replace(/^~(?=$|[\\/])/, home);
  return join(isAbsolute(expanded) ? expanded : resolve(expanded), slug);
}
