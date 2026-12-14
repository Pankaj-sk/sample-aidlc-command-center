# Sign in with GitHub

Teammates sign in with their GitHub account and see only the projects they are entitled to. Access comes from GitHub itself: membership of your organization, the teams a person belongs to, and (optionally) which connected repositories they can read. There is no `users.json` to maintain for them.

Use `--github-sign-in <file>` on `serve`. It works alongside `--auth-file` and `--sso-config`. Keep at least one `admin` token in `--auth-file` as a break-glass account in case GitHub is unavailable.

Command Center only reads from GitHub. The one request that is not a `GET` is the one-time exchange of the sign-in code for the user's token.

## 1. Create the GitHub application

A GitHub App (preferred) or an OAuth App both work.

**GitHub App** (Organization settings, Developer settings, GitHub Apps, New GitHub App):

- Callback URL: `https://<public-origin>/api/github-signin/callback`
- Uncheck "Expire user authorization tokens" only if you want tokens that do not expire; the default is fine, because a rejected token ends that person's session.
- Uncheck Webhook unless you also use the webhook feature.
- Organization permissions: **Members: Read-only**. This lets Command Center read a user's organization membership and teams.
- Repository permissions (only when `repositoryAccess` is on): **Metadata: Read-only** (always included). A user token can read only repositories where the app is installed and the user has access, so install the app on the repositories you connect.
- Generate a client secret and note the **Client ID**.

**OAuth App** (Organization settings, Developer settings, OAuth Apps, New OAuth App):

- Authorization callback URL: `https://<public-origin>/api/github-signin/callback`
- Command Center requests the `read:org` scope. If the organization restricts third-party application access, an owner must approve the app first.
- Generate a client secret and note the **Client ID**.

## 2. Store the client secret

Write the client secret on its own to a file that only the service account can read:

```sh
install -m 600 /dev/null /etc/aidlc-portfolio/github-client-secret
printf '%s' '<client secret>' > /etc/aidlc-portfolio/github-client-secret
```

On Linux and macOS the server refuses a secret file readable by other users. Windows has no POSIX file modes, so the check is skipped there; restrict the file with its ACL instead.

## 3. Write the configuration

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

| Field | Meaning |
|---|---|
| `clientId` | The application's client ID. |
| `clientSecretFile` | Path to the file holding the client secret. |
| `organization` | The GitHub organization whose members may sign in. Everyone else is refused. |
| `sessionHours` | Session length, 1 to 24. Default 8. |
| `repositoryAccess` | When `true`, a person also sees every connected GitHub repository's project that they can read on GitHub. Default `false`. |
| `teams` | Rules that map a team slug in `organization` to a `role` (`viewer`, `reviewer`, `admin`) and a list of `projects` (`"*"` means all). Teams in other organizations are ignored. |
| `defaultRole` | Role for an active member who matches no team rule. Default `viewer`. |

How access is computed, on every request:

- **Role**: the highest role among the matching team rules, otherwise `defaultRole`.
- **Projects**: the union of the matching rules' projects, plus (with `repositoryAccess`) the project of each connected GitHub repository the person can read. A person who matches no rule and can read no connected repository signs in but sees nothing.
- Only active members of `organization` can sign in. A pending invitation is not enough.

The file is read again on every request, so edits to roles and projects apply to people who are already signed in. Errors in the file make requests fail with a configuration error until it is fixed.

## 4. Start the server

```sh
bun portfolio/src/cli.ts serve --host 127.0.0.1 --public-origin https://portfolio.example.com \
  --github-sign-in /etc/aidlc-portfolio/github.json --auth-file /etc/aidlc-portfolio/users.json
```

As with single sign-on, a non-loopback `--host` needs an HTTPS `--public-origin`, and the origin is used to build the callback URL. A GitHub sign-in file with a missing or unreadable secret stops startup.

The sign-in card shows **Sign in with GitHub** when the option is set. The routes are `GET /api/github-signin/start` and `GET /api/github-signin/callback`.

## Freshness and sign-out

- Membership, teams, and repository access are checked again when they are more than 10 minutes old. A person removed from the organization, a team, or a repository loses that access at the next check.
- A person who is no longer an active member, or whose GitHub token GitHub no longer accepts, is signed out.
- If GitHub cannot be reached at a re-check, requests are denied until it can, and the session is kept.
- The user's GitHub token is held in memory inside the session only. It is never written to disk, logged, or returned by any endpoint, and a restart signs everyone out.
- `GET /api/session` reports `mode: "github"` with the person's `login` and `avatarUrl`.

## Troubleshooting

| Message | Likely cause |
|---|---|
| Your GitHub account is not an active member of the organization | The person is not in `organization`, or has not accepted the invitation. For an OAuth App, the organization may also be blocking the app until an owner approves it. |
| GitHub did not allow reading your team memberships | The app lacks Members read (GitHub App) or the `read:org` scope (OAuth App). |
| This sign-in expired, was already used, or was started in another browser | The sign-in took longer than 10 minutes, was repeated, or the callback opened in a different browser than the one that started it. |
| A connected repository's project is missing | The person cannot read it with their own token, or a GitHub App is not installed on it. |
