import { existsSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { parseConfig, type Config } from './schema.js';

export const CONFIG_FILE_NAMES = ['ovd.config.yaml', 'ovd.config.yml'];

export interface LoadedConfig {
  config: Config;
  /** Path of the file that was read, or undefined when defaults were used. */
  path?: string;
}

export const isRepoSlug = (repo: string): boolean => {
  const parts = repo.split('/');
  return parts.length === 2 && parts.every((part) => /^[\w.-]+$/.test(part) && part !== '.' && part !== '..');
};

/**
 * GitHub names are case-insensitive, so match existing directories ignoring case, preferring an
 * exact match.
 */
export async function repoConfigDirectories(userDirectory: string, repo: string): Promise<string[]> {
  const [owner = '', name = ''] = repo.split('/');
  const matching = async (parent: string, wanted: string): Promise<string[]> =>
    (
      await readdir(parent).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return [];
        throw error;
      })
    )
      .filter((entry) => entry.toLowerCase() === wanted.toLowerCase())
      .sort((a, b) => Number(b === wanted) - Number(a === wanted));
  const configRoot = join(userDirectory, 'config');
  const directories: string[] = [];
  for (const ownerDir of await matching(configRoot, owner)) {
    for (const nameDir of await matching(join(configRoot, ownerDir), name)) {
      directories.push(join(configRoot, ownerDir, nameDir));
    }
  }
  return directories;
}

/**
 * Loads `explicitPath` (relative to `directory`). Otherwise uses the first config file found in
 * `userDirectory`/config/<owner>/<repo> (when `repo` is given), then the legacy locations
 * `directory` and `fallbackDirectories` (such as the repository root), then `userDirectory`
 * itself (~/.ovd), or defaults.
 */
export async function loadConfig(
  directory: string,
  explicitPath?: string,
  fallbackDirectories: string[] = [],
  userDirectory = join(homedir(), '.ovd'),
  repo?: string,
): Promise<LoadedConfig> {
  const repoDirectories = repo !== undefined && isRepoSlug(repo) ? await repoConfigDirectories(userDirectory, repo) : [];
  const path = explicitPath
    ? resolve(directory, explicitPath)
    : [...repoDirectories, directory, ...fallbackDirectories, userDirectory]
        .flatMap((candidate) => CONFIG_FILE_NAMES.map((name) => join(candidate, name)))
        .find((candidate) => existsSync(candidate));
  if (path === undefined) return { config: parseConfig({}) };
  if (!existsSync(path)) throw new Error(`Config file not found: ${path}`);
  let raw: unknown;
  try {
    raw = parseYaml(await readFile(path, 'utf8'));
  } catch (error) {
    throw new Error(`Could not parse ${path}: ${(error as Error).message}`);
  }
  return { config: anchorWorktreeDir(parseConfig(raw), dirname(path)), path };
}

/** A relative `worktreeDir` is relative to the config file, not to where ovd is started. */
function anchorWorktreeDir(config: Config, configDir: string): Config {
  const dir = config.worktreeDir;
  if (!dir || /^~(?=$|[\\/])/.test(dir) || isAbsolute(dir)) return config;
  return { ...config, worktreeDir: resolve(configDir, dir) };
}

export function resolveWorktreeRoot(config: Config, repo: string, home = homedir()): string {
  // Owner and name stay separate directories: joining them with "-" would give
  // "a-b/c" and "a/b-c" the same worktree root.
  const [owner = '', name = ''] = repo.split('/');
  if (!config.worktreeDir) return join(home, '.ovd', 'worktrees', owner, name);
  const expanded = config.worktreeDir.replace(/^~(?=$|[\\/])/, home);
  return join(isAbsolute(expanded) ? expanded : resolve(expanded), owner, name);
}
