# GitHub integration (fork design)

Status: in progress on the `Pankaj-sk/sample-aidlc-command-center` fork. This document is the contract for seven enhancements that make GitHub the place where a team's product, its AI-DLC records, and its access live.

## Principles

1. **Read-only towards GitHub.** Command Center never writes to a repository, issue, pull request, or check. Every call is a `GET`, except the OAuth token exchange and installation-token minting that already exist.
2. **Degrade, never break.** Each enhancement checks that its permission was granted. A `403` or `404` caused by a missing permission records a "permission needed" notice for that repository and leaves every other feature working. The committed default-branch view stays the source of truth for delivery metrics.
3. **Least privilege.** A feature asks only for the permission it uses. Tokens are minted per call and narrowed to one repository where GitHub allows it (as `provider-auth.ts` already does for git fetch).
4. **Project scoping is preserved.** Every new read is filtered by the existing `canRead(principal, projectId)` rule. New data is keyed by repository, and a repository maps to exactly one `projectId`.
5. **Follow existing patterns.** New GitHub REST calls go through the provider request path (`ProviderRequest` injection, `apiBase`, `authHeaders`) so tests use fakes. Git work goes through `git-reader.ts`. Synced data is published inside `RepositoryService.runOne` in the same transaction style as audits.
6. **GitHub only for now.** Other providers keep working unchanged. New capabilities are optional on the adapter, and absent for non-GitHub connections.

## GitHub App permissions

| Permission | Level | Used by |
|---|---|---|
| Contents | Read | existing (git fetch), 3 |
| Metadata | Read | existing |
| Pull requests | Read | 2, 7 |
| Checks | Read | 5 |
| Commit statuses | Read | 5 |
| Issues | Read | 7 |
| Members (organization) | Read | 1 |
| Webhook events | push, pull_request, check_run, check_suite, status, issues, membership, team, installation_repositories | 6 |

Installation tokens for repository reads request only the permissions the call needs.

## 1. Sign in with GitHub, access from GitHub

Goal: a teammate signs in with their GitHub account and sees only the projects they are entitled to, with no `users.json` upkeep.

- New option `--github-sign-in <file>` alongside `--auth-file` and `--sso-config`. Config file (re-read on every request, like the SSO file):
  ```json
  {
    "clientId": "Iv1.xxxx",
    "clientSecretFile": "/etc/aidlc-portfolio/github-client-secret",
    "organization": "my-org",
    "sessionHours": 8,
    "repositoryAccess": true,
    "teams": [
      { "team": "platform-leads", "role": "admin", "projects": ["*"] },
      { "team": "reviewers", "role": "reviewer", "projects": [] }
    ],
    "defaultRole": "viewer"
  }
  ```
- Flow: authorization code with a single-use `state` bound to a browser cookie (reuse `PendingStates`). Works with a GitHub App's user-to-server OAuth (preferred) or an OAuth App with `read:org` scope.
- On callback, using the user's token: `GET /user`, `GET /user/memberships/orgs/{org}` (must be `active`), `GET /user/teams` filtered to the organization.
- Principal mapping, computed per request from the cached session facts and the current config:
  - Role: the highest role from matching team rules, else `defaultRole`. Not an active org member: refused.
  - Projects: union of team-rule projects, plus, when `repositoryAccess` is true, every connected repository the user can read on GitHub (checked with the user's token, `GET /repos/{owner}/{repo}`, cached).
- Freshness: membership, teams, and repository access are re-checked when older than 10 minutes. A user removed from the org, a team, or a repository loses access at the next check. The user token is held in memory only, inside the session, and never written to disk or logs.
- Admin break-glass: an `--auth-file` admin token keeps working.
- Session record kind `github`. The session endpoint reports `mode: "github"` and the user's login and avatar.

## 2. Branches and pull requests

Goal: show AI-DLC work that is still on a branch or in an open pull request.

- Per repository setting `trackPullRequests` (default on for GitHub connections, cap 20 open PRs, newest updated first).
- Sync lists open PRs (`GET /repos/{o}/{r}/pulls?state=open&sort=updated`), fetches `refs/pull/<n>/head` into the existing bare cache, and reads committed audits there with the same reader and limits.
- Stored as separate "pull request views" (new table), never merged into default-branch delivery metrics.
- UI: an intent shows "In review" PRs that touch it (stage on the PR versus on the default branch, the waiting gate, PR title, author, draft state, link). Intents that exist only on a PR appear under "In review" for their project.

## 3. Who did what

Goal: attribute AI-DLC activity to people.

- For each audit file, `git blame --line-porcelain` at the synced commit maps every audit row to the commit that added it, and so to its author name, email, and time.
- GitHub login resolution: noreply emails (`<id>+<login>@users.noreply.github.com`) resolve locally. Others resolve through `GET /repos/{o}/{r}/commits/{sha}` (`author.login`), cached by email.
- Exposed on stage, gate approval, and decision rows. Never used for access decisions.

## 4. Links into GitHub

Goal: every record links to its source.

- Extend `providerEvidenceUrl` with commit, compare, tree, pull request, and issue URL builders.
- Link: each stage and decision to the audit line (existing blob link), each artifact to its file, each checkpoint to its commit, each PR view to the PR, and the repository header to the repository and branch.

## 5. CI status

Goal: show GitHub Actions and other checks next to the stages they belong to.

- For the tracked head and each tracked PR head: `GET /repos/{o}/{r}/commits/{sha}/check-runs` and `GET .../status`.
- Summarized as passing, failing, running, or none, with the failing check names and links.
- Shown on the intent card, next to Build and Test and CI Pipeline stages, and on PR views.

## 6. Instant updates (webhooks)

Goal: replace the 60-second poll delay with near-instant sync.

- New route `POST /api/github/webhook`. Signature check with `X-Hub-Signature-256` (HMAC SHA-256, constant-time compare) using a secret read from `--github-webhook-secret-file`. Unsigned or wrong-signature requests are rejected before parsing.
- Replay protection: `X-GitHub-Delivery` ids are kept for 24 hours and duplicates ignored. Body size capped.
- Events map to "sync this repository now" (debounced per repository) or, for `membership`, `team`, and `installation_repositories`, to invalidating cached access.
- Polling stays as the fallback.

## 7. Issues

Goal: link each intent to the GitHub issues that carry its product context.

- Link rule (any match): an issue with label `aidlc:<intent-slug>`, or an issue or PR whose title or body contains `aidlc:<intent-slug>`, or an issue referenced (`#123`) in the intent's committed `project-description.json` or `intents.json` entry.
- Read with `GET /repos/{o}/{r}/issues?labels=...` and search-free listing of open and recently closed issues (cap 100 per repository).
- Shown on the intent page: issue number, title, state, assignees, labels, link.

## Testing

- Unit and server tests use the existing fake `ProviderRequest` and real local git repositories (`tests/git-helpers.ts`).
- Every enhancement adds tests for: the happy path, a missing permission (403), and project scoping (a principal without the project sees nothing new).
- Baseline on Windows before this work: 276 pass, 20 fail. All 20 come from Windows limits on symlinks and POSIX file modes in existing tests, and are not regressions. Enhancements must not add failures.
