# OpenVibeDeck

`ovd` is a keyboard-driven terminal UI that turns GitHub issues into pull requests and
drives open pull requests through review, using the coding agent CLI of your choice.

- **Issue to PR** – pick an issue; an agent works on it in an isolated git worktree and
  branch, and `ovd` pushes the branch and opens a pull request.
- **PR driving** – a queue of PRs the agent works on: it addresses unresolved review
  threads and failing checks, and `ovd` pushes the result to the PR branch.
- **Auto and manual modes** – queue every PR matching your filters automatically, or
  browse the filtered list and add PRs yourself.
- **Bounded concurrency** – a FIFO queue runs at most *N* issues/PRs at once.
- **Pluggable agents** – Claude Code, Codex CLI, GitHub Copilot CLI, Cline, OpenCode, Pi
  and mini-SWE-agent, behind one small interface.

## Requirements

- Node.js 22.13 or newer
- git
- [GitHub CLI](https://cli.github.com) (`gh`)
- At least one supported agent CLI, installed and authenticated

## Install

Install the latest release from npm (checks for Node.js, git and `gh` first):

```sh
curl -fsSL https://github.com/404-Page-Found/openvibedeck/releases/latest/download/install.sh | sh
```

```powershell
irm https://github.com/404-Page-Found/openvibedeck/releases/latest/download/install.ps1 | iex
```

Or with npm directly: `npm install -g openvibedeck` (pin with `npm install -g openvibedeck@<version>`). `OVD_VERSION` only applies to the installer scripts; to pin them, run `export OVD_VERSION=<version>` before piping, since a prefix on `curl` does not reach `sh`.

To work from source:

```sh
git clone https://github.com/404-Page-Found/openvibedeck.git
cd openvibedeck
npm install        # also builds dist/
npm link           # puts `ovd` on your PATH
```

## Authentication

`ovd` talks to GitHub only through `gh`. Either log in once with `gh auth login`, or
export a token as `GH_TOKEN` or `GITHUB_TOKEN` (which `gh` picks up). `ovd` never reads,
stores or logs the token. The config file has no token setting, but `agents.<id>.env` can
hold arbitrary variables, so keep tokens out of a committed config. Agent CLIs use their
own existing logins.

## Usage

Run `ovd` inside a clone of the repository you want to work on (it needs the clone to
create worktrees). Issue branches and pull requests from the target repository are fetched
from and pushed to the clone's `origin`, so `ovd` refuses to start when the target repository
is not the one `origin` points to. Pull requests from forks are fetched from and pushed to a
`ovd-fork-<owner>--<repo>` remote that `ovd` maintains in the clone, using the same transport
(SSH or HTTPS) as `origin`:

```sh
cd path/to/your/repo
ovd doctor     # checks config, GitHub auth and which agent CLIs are installed
ovd            # starts the TUI
```

Options: `--config <path>`, `--repo <owner/name>`, `--agent <id>`, `--mode auto|manual`,
`--concurrency <n>`; see `ovd --help`.

### Keys

| Key | Action |
| --- | --- |
| `1` `2` `3`, `Tab` | Switch between Issues, Pull requests and Queue |
| `↑` `↓`, `j` `k`, `g` `G` | Move the selection |
| `Enter` | Issues: start the agent on the issue (one that already succeeded is rerun with `r` in the Queue). Pull requests: add the PR to the driving queue |
| `o` | Issues / Pull requests: open the selected item in the browser |
| `v` | Pull requests: toggle between filtered and all open PRs |
| `c` / `r` / `x` | Queue: cancel / retry / remove the selected task |
| `PgUp` `PgDn` | Queue: scroll the agent log |
| `m` | Toggle auto / manual mode |
| `a` | Change the agent used for new tasks |
| `+` `-` | Raise / lower the concurrency limit |
| `f` | Refresh from GitHub |
| `q`, `Ctrl+C` | Cancel running agents and quit |

The header shows the mode, the agent, and running/waiting counts. The Pull requests view
shows each PR's review state, check status, unresolved review thread count, merge conflicts and queue status. The Queue view lists tasks
with their state, and streams the selected task's agent log.

### What happens to an issue

1. `ovd` fetches the default branch and creates a worktree on a new branch
   `ovd/issue-<n>` (under `~/.ovd/worktrees/<owner>/<repo>/`).
2. The task (issue title, body, rules) is written to `.ovd-task.md` in the worktree and
   the agent is told to read it. The file is listed in the clone's `.git/info/exclude`
   so the agent cannot commit it, and is deleted when the agent exits. A repository
   that tracks a file of that name cannot be processed.
3. When the agent exits successfully, `ovd` commits anything left uncommitted, pushes
   the branch and opens a PR that closes the issue. If the agent changed nothing, the
   task fails.
4. The worktree is removed on success. On failure or cancel it is kept, and a retry
   continues from it. `ovd` only ever deletes worktrees through git, except a linked worktree
   that git left half-removed (its `.git` file is gone and it is not locked). A directory in
   the way that is not a worktree of the clone makes the task fail instead of being removed.

### What happens to a PR

The PR's head branch is checked out in a fresh worktree, and the agent gets the failing
checks, unresolved review threads, reviews and conversation. Afterwards `ovd` commits and
pushes to the PR branch; "no changes were needed" counts as success. PRs from forks can be
driven when the fork's owner allows edits from maintainers ("Allow edits from maintainers");
`ovd` then pushes to the fork's head branch, otherwise the job fails before the agent runs.

The agent lists the IDs of the review threads it fixed in `.ovd-resolved.txt` (one per
line, deleted and excluded from commits like `.ovd-task.md`). After a successful push,
`ovd` resolves those threads that are still open on the PR. Threads the agent declined or
did not list stay open, and the agent explains them in its final reply.

### Modes

- **Manual** (default): the Pull requests view lists the PRs matching
  `filters.pullRequests`; press `Enter` to add one to the queue.
- **Auto**: after each refresh, every matching PR is queued, except PRs from forks (they are
  never auto-driven). A PR is driven once, then again only when a review submitted after the last run started
  appears or its checks are failing, up to `maxAutoAttempts` times per session. A
  cancelled run counts as an attempt, so cancelling a PR does not queue it straight
  back. This memory is not persisted, so restarting `ovd` drives matching PRs again.

## Configuration

Project settings are stored outside the repository by default, so they cannot be committed by accident.
The easiest way to create the file is the interactive setup, run inside the clone (or with `--repo`):

```sh
ovd config setup    # create the config for the target repository, asking for each common setting
ovd config edit     # change an existing config; press Enter to keep a value, "-" to clear one
```

Both write `~/.ovd/config/<owner>/<repo>/ovd.config.yaml` (`<owner>/<repo>` is the target repository:
`--repo`, or the `origin` remote of the clone). `setup` refuses to overwrite an existing file. `edit`
rewrites the file, so comments in it are not kept; agent-specific settings are kept as they are and
can be changed by editing the file. Alternatively, copy
[`ovd.config.example.yaml`](ovd.config.example.yaml) to that path by hand. `.yml` also works.
Pass `--config` to use another file with either command. Relative `worktreeDir` values are resolved against the directory of the config file used.
The lookup order is `--config`, then the per-repository file, then a legacy `ovd.config.yaml` in
the current directory or the repository root (still read for compatibility, but deprecated), then
`~/.ovd/ovd.config.yaml` as a user-wide config. Every key is optional. Unknown keys and
wrongly typed values are rejected everywhere, including under `agents.<id>`, where each
agent accepts only the common keys and its own extra settings listed below.

```yaml
defaultAgent: claude-code
concurrency: 3
mode: auto
filters:
  pullRequests:
    labels: [agent]                 # must have all
    excludeAuthors: ["dependabot[bot]"]
    reviewStates: [changes_requested]
    checkStatuses: [failing]
  issues:
    labels: [good first issue]
agents:
  claude-code:
    model: sonnet
    permissionMode: bypassPermissions
```

PR filter criteria are combined with AND; an empty list means no restriction. Available
criteria: `labels`, `anyLabels`, `excludeLabels`, `authors`, `excludeAuthors`,
`reviewStates` (`approved`, `changes_requested`, `review_required`, `none`),
`checkStatuses` (`passing`, `failing`, `pending`, `none`), `baseBranches`,
`includeDrafts`.

Each refresh loads the newest `listLimit` open PRs. So that matches further back are not
missed in busy repositories, `labels`, a single `authors` entry and a single
`baseBranches` entry are also sent to GitHub, which returns up to `listLimit` matching
PRs. The other criteria are applied only to the PRs that were loaded.

### Agents

Every agent accepts `command` (executable name or path), `model`, `extraArgs` (inserted
into the command line before the prompt) and `env` (extra environment variables; do not
put secrets in a committed file).

| Id | Command run | Extra settings |
| --- | --- | --- |
| `claude-code` | `claude -p <prompt> --output-format stream-json --verbose --permission-mode acceptEdits` | `permissionMode`, `allowedTools` |
| `codex` | `codex exec --sandbox workspace-write <prompt>` | `sandbox` |
| `copilot` | `copilot -p <prompt> --allow-all-tools --no-color` | `allowAllTools`, `allowTools` |
| `cline` | `cline --auto-approve true <prompt>` | `autoApprove`, `provider` |
| `opencode` | `opencode run --auto <prompt>` | `autoApprove`, `agent` |
| `pi` | `pi -p <prompt>` | `provider` |
| `mini-swe-agent` | `mini --task <prompt> --yolo --exit-immediately --output <file>` | `config` |

On Windows, `mini` runs in a pseudo-console (through the optional `node-pty` dependency),
because mini 3.x refuses to start when its output is a pipe. If `node-pty` failed to
install, `mini` fails with a "node-pty could not be loaded" error until `npm install` succeeds.

Claude Code defaults to `acceptEdits`, which lets it edit files but not run shell
commands, so it cannot run tests unless you set `permissionMode: bypassPermissions` or
list `allowedTools`. The other agents run with tool auto-approval because their
non-interactive modes cannot ask.

Codex's default `workspace-write` sandbox has no network access, so it cannot fetch CI
logs with `gh` or install dependencies while driving a PR. To allow that, set
`extraArgs: ["-c", "sandbox_workspace_write.network_access=true"]` or a wider `sandbox`.

`mini` exits with code 0 even when it stops at its cost, step or time limit, so `ovd`
reads the exit status from the trajectory file it asks `mini` to write and fails the
task unless the agent submitted its work.

> **Security.** Agents run unattended with your local permissions, and issue and review
> text is untrusted input that could try to steer them. Limit what gets queued with
> filters (for example a label only maintainers can apply), prefer sandboxed agent
> settings, and review PRs before merging.

## Writing a new agent adapter

An adapter is one object that describes how to invoke a CLI non-interactively. Spawning,
output streaming, cancellation and success/failure reporting are shared.

1. Create `src/agents/my-agent.ts`:

   ```ts
   import { settingsOf, type AgentAdapter } from './types.js';

   export const myAgent: AgentAdapter = {
     id: 'my-agent',              // used in the config file and --agent
     displayName: 'My Agent',
     settingTypes: { yes: 'boolean' },   // extra keys accepted under agents.my-agent
     buildCommand({ prompt, cwd, settings }) {
       return {
         command: settingsOf.command(settings, 'my-agent'),
         args: ['run', '--yes', ...settingsOf.model(settings, '--model'), ...settingsOf.extraArgs(settings), prompt],
         cwd,
       };
     },
     // Optional: formatLine(line) to prettify structured output (see claude-code.ts),
     // isSuccess({ code }) when exit code 0 is not the right success test (only the exit
     // code is available, output is streamed rather than buffered), and verify(context)
     // to fail a run that exited cleanly without finishing (see mini-swe-agent.ts).
   };
   ```

   `prompt` is always a single short line that points the agent at `.ovd-task.md`, so
   there is nothing to escape. `buildCommand` must be pure. The CLI must not wait for
   input, and must run in `cwd`.

2. Add it to the list at the bottom of `src/agents/registry.ts`.
3. Add a command-construction test to `test/agents.test.ts`.

Settings under `agents.my-agent` in the config reach the adapter as `settings`. Keys other
than the common ones must be declared in `settingTypes` (`string`, `boolean` or
`string[]`), otherwise the config is rejected.

## Architecture

```
src/
  cli.tsx               argument parsing, wiring, `ovd doctor`
  config/               zod schema and YAML loading
  util/exec.ts          ProcessRunner: the single place processes are spawned
  agents/               AgentAdapter interface, runAgent(), registry, one file per agent
  github/               gh-backed GitHub client and data model
  git/git.ts            worktree, commit and push operations
  core/queue.ts         concurrency-limited task queue with cancel and retry
  core/filters.ts       PR filter matching
  core/drive-policy.ts  when auto mode re-drives a PR
  core/prompts.ts       task file contents
  core/jobs.ts          issue-to-PR and PR-driving workflows
  core/deck.ts          application state: lists, queue, mode, polling
  tui/                  Ink components
test/                   vitest suites
```

The TUI is built with [Ink](https://github.com/vadimdemedes/ink): it is actively
maintained, has first-class TypeScript types, lays out with flexbox, and its React model
keeps rendering separate from the state in `core/`, which is plain TypeScript and tested
without a terminal. blessed and its forks offer more widgets but are largely unmaintained
and loosely typed.

Every external command goes through an injectable `ProcessRunner`, so tests replace
process execution with a fake.

## Development

```sh
npm run dev         # run from source
npm test            # unit tests (the git tests use the real git binary in a temp dir)
npm run typecheck
npm run build
```

## Limitations

- One repository per `ovd` instance, and the remote must be named `origin`.
- PRs from forks are driven manually only, and only when maintainers may push to them.
- Queue state and auto-mode history are in memory only.

## License

[MIT](LICENSE)
