# Security & Local Data

## Data Boundaries

Sessions, configuration, memories, and audit logs are stored locally on your machine by default. Shenlan has no user account system or cloud session backend. Prompts and context sent to your chosen model provider remain governed by that provider's terms.

## Permission Controls

- In default mode, read and search actions are allowed automatically while file writes and shell commands require confirmation.
- **Plan Mode** enforces read-only exploration and takes precedence over other modes.
- High-risk destructive actions are blocked by an independent safety net regardless of permission mode.
- File edits create recoverable undo snapshots, and deletions move files to a recoverable trash area first (`shenlan trash [list|restore <id>|empty]`, with automatic expiration after 30 days by default and manual cleanup via `shenlan cleanup`).

## Keys & Usage

API keys can be stored in `0600` local config files or supplied through environment variables. `shenlan connections` reads keys from named environment variables, and `/security` installs a pre-commit hook to block accidental credential commits. `/cost` reports API-returned token counts without estimating billing.

Before public releases, tarballs are independently audited to prevent sensitive files or credentials from leaking into distribution packages.
