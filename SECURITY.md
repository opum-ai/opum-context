# Security Policy

## Reporting a vulnerability

Please report security vulnerabilities privately — do **not** open a public issue.

- Preferred: GitHub's [private vulnerability reporting](https://docs.github.com/en/code-security/security-advisories/guidance-on-reporting-and-writing-information-about-vulnerabilities/privately-reporting-a-security-vulnerability)
  ("Report a vulnerability" under the repository's **Security** tab).
- Or email **jeremy.newhouse@salientdata.ai**.

We will acknowledge your report and work with you on a fix and coordinated disclosure.

## Secrets & tokens

- Opum Context reads the Confluence token **only** from the environment, never from its configuration file:
  `OPUM_CONTEXT_CONFLUENCE_TOKEN`, with the legacy `LORE_CONFLUENCE_TOKEN` honoured until at
  least 2027-04-01. When both are set the new name wins; using only the legacy name prints a
  one-line notice on stderr, never stdout. Publishing to Confluence is not available yet. Do not
  commit tokens or place them in `.opum/context/config.toml` (`.lore/config.toml` in an older
  repository).
- `.opum/context/config.toml` (`.lore/config.toml` in an older repository) is meant to be
  committed and must contain **no secrets** — only non-sensitive configuration.

## Scope & supported versions

Security fixes go into the latest release. For task tracking, Opum Context starts the program of
the tracker you select: `opum-tasks` (or `quest`, the command of the older package), `backlog`
(Backlog.md) or `jira` (jira-cli). Keep the one you use up to date as well. Opum Context does
not use an Opum Tasks of a different version than its own, or a Backlog.md older than
1.49.0.
