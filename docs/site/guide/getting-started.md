# Getting started

## Distribution and prerequisites

The public preview is available from the [GitHub source repository](https://github.com/liam61-hub/shenlan). There is no public npm package yet. Install Git and Node.js 22+ with npm. Model tasks also require your own provider API key.

## Install from a clean checkout

Run these commands in a terminal on macOS/Linux or Windows PowerShell:

```bash
git clone https://github.com/liam61-hub/shenlan.git
cd shenlan
npm ci
npm run build
npm link --workspace @shenlan/cli
shenlan --version
shenlan --help
```

`npm link` creates a global command linked to this checkout. Keep the checkout and its `node_modules` directory. The bare command can then run from any project directory.

If `shenlan` is not found, run `npm prefix -g`. Add `<prefix>/bin` to PATH on macOS/Linux, or `<prefix>` on Windows, then reopen the terminal. If linking reports a permissions error, configure a user-writable npm prefix and add its executable directory to PATH. You can also invoke `node /absolute/path/to/shenlan/packages/cli/dist/index.js` from your target project without a link.

## Upgrade the source installation

Return to the checkout used above. Commit or stash any local work, then run each command only after the previous one succeeds:

```bash
git pull --ff-only
npm ci
npm run build
npm link --workspace @shenlan/cli
shenlan --version
shenlan --help
```

Resolve a failed pull before rebuilding. `/update` checks for npm updates from inside a session.

## Upgrade a private npm installation

For Shenlan installed globally through an authorized private npm registry, run `shenlan update` to install a newer release and verify the installed version. The command uses npm's global settings and authentication. Older releases can upgrade with `npm install -g @shenlan/cli@latest` once the private registry is configured.

## First run

1. Change into the local project you want to work on and run `shenlan`.
2. Use the onboarding prompt or `shenlan --setup` to select a provider and enter your own API key. Connectivity checks and model tasks send requests to that provider and may incur fees.
3. Enter a task; use `/help` for available commands. `Shift+Tab` switches permission modes; the default mode asks before editing files or executing commands.
4. For a read-only task, use `shenlan run --readonly "Read README.md and summarize the project"`. To execute a plan saved with `/plan save`, use `shenlan run --plan .shenlan/plans/<file>.md`.
5. Workspace maintenance commands: run `shenlan cleanup` to remove edit snapshots, expired trash entries (30-day retention by default), and temp refs, or `shenlan trash [list|restore <id>|empty]` to manage deleted files.

Version/help checks do not require an API key. A successful source build verifies installation; live model compatibility is a separate check.
