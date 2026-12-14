# Deployment

[Command Center](../README.md) › [Documentation](README.md) › Deployment · [Install and launch](linked-views.md)

Command Center has two views with different deployment models:

| View | Where it runs | Who uses it | Network |
| --- | --- | --- | --- |
| **Engineering** (`engineering/`) | The machine that runs AI-DLC | One person | Loopback only, per-run access token |
| **Portfolio** (`portfolio/`) | A laptop, or a shared team host | One person, or a team with individual tokens | Loopback by default; shared only behind HTTPS |

Both views install from the repository root with one `bun install`. The commands below run from the repository root unless a step says otherwise.

## Prerequisites

- Git
- [Bun 1.3.14 or later](https://bun.com/docs/installation) (`bun --version`); the installer adds it when missing
- For Portfolio: network access from the host to the Git provider that holds your AI-DLC repositories

For one person, use the installer from [Install and launch](linked-views.md#install-once):

```sh
curl -fsSL https://raw.githubusercontent.com/aws-samples/sample-aidlc-command-center/main/install.sh | sh
```

For a shared host, or to manage the clone yourself:

```sh
git clone https://github.com/aws-samples/sample-aidlc-command-center.git
cd sample-aidlc-command-center
bun install --frozen-lockfile --registry=https://registry.npmjs.org
```

## 1. Local deployment (one person)

This is the normal setup. Run one of the [three launch options](linked-views.md):

```sh
bun start                    # both views, linked header
bun run start:engineering    # Engineering only
bun run start:portfolio      # Portfolio only
```

With the installer, `command-center`, `command-center --view engineering`, and `command-center --view portfolio` are the same three options. Everything binds to `127.0.0.1`. Engineering uses port 4381 and Portfolio port 4380; if a default port is busy, an available one is chosen. Keep the terminal open; **Ctrl+C** stops the servers.

Where data lives:

| Data | Location |
| --- | --- |
| Engineering settings (folders, pins, hidden projects) | `~/.aidlc/dashboard.json`, or `--config <file>` |
| Portfolio connections, initiatives, synced checkpoints | `.data/` at the repository root, or `--data <directory>` |
| Portfolio provider credentials (encrypted) and their key | `.data/provider-connections/` and `.data/provider-secrets.key` |
| Engineering UI build cache | `<data>/.launcher/engineering-ui/` |
| Demo data | `.data-demo/` |

`.data*/` is gitignored. The repository layout change that created `portfolio/` did not move any of these locations, so an existing `.data/` keeps working.

### Remote development machine

Engineering never listens on another interface. If AI-DLC runs on a remote machine (for example a cloud development instance), start Command Center there and forward the ports over SSH:

```sh
ssh -L 4381:127.0.0.1:4381 -L 4380:127.0.0.1:4380 <remote-host>
# on the remote host
bun start --no-open
```

Then open the printed URLs locally. Engineering's URL includes its `?t=…` access token; open it in full once. Engineering then keeps the token in an HttpOnly, `SameSite=Strict` cookie and redirects to the plain URL, which keeps working in that browser until the token changes. Writes made with the cookie alone must also carry an `x-cc-request: 1` header, which the interface sends and other sites cannot.

## 2. Team-hosted Portfolio

Use this when a team wants one shared Portfolio. Engineering is not part of a shared deployment: it stays on each person's machine, and the shared Portfolio does not show the Engineering switch.

### 2.1 Prepare the host

1. Pick a host your team can reach over HTTPS and a dedicated, unprivileged OS user to run the service.
2. Clone and install as shown in [Prerequisites](#prerequisites).
3. Choose a data directory outside the clone, for example `/srv/aidlc-portfolio/data`, owned by the service user with mode `700`.

### 2.2 Create the access file

Each person gets their own random token. Only the SHA-256 of each token is stored on the host.

```sh
# Generate a token and give it to the user through a secure channel
openssl rand -hex 32
# Store only its hash
printf '%s' '<token>' | shasum -a 256 | cut -d' ' -f1
```

Write the access file somewhere only the service user can read (`chmod 600`), outside the clone and outside the data directory:

```json
{
  "users": [
    { "id": "lead-one", "name": "Engineering lead", "role": "admin", "projects": ["*"], "tokenSha256": "<sha256>" },
    { "id": "reviewer-one", "name": "Reviewer", "role": "reviewer", "projects": ["payments-platform"], "tokenSha256": "<sha256>" }
  ]
}
```

To sign people in with your organization's identity provider instead of, or as well as, tokens, follow [single sign-on](../portfolio/docs/single-sign-on.md) and add `--sso-config` in the next step. Keep at least one `admin` token as a break-glass account if the IdP is unavailable.

To let people sign in with GitHub and take their access from your GitHub organization and teams, follow [sign in with GitHub](../portfolio/docs/github-sign-in.md) and add `--github-sign-in` in the next step.

Roles are `viewer`, `reviewer`, and `admin`. `projects: ["*"]` grants every workspace. Connecting repositories, global collection, and rebuild need a workspace administrator. The file is re-read on every request, so removing a user or rotating a token takes effect immediately. See [access and deployment](../portfolio/docs/audit-reference.md#access-and-deployment) for the full model.

### 2.3 Run the server

Keep Portfolio on loopback and put a TLS reverse proxy in front of it:

```sh
bun run serve:portfolio \
  --data /srv/aidlc-portfolio/data \
  --auth-file /etc/aidlc-portfolio/users.json \
  --public-origin https://portfolio.example.com \
  --port 4380
# optional: --sso-config /etc/aidlc-portfolio/sso.json
# optional: --github-sign-in /etc/aidlc-portfolio/github.json
```

The server enforces these rules on startup:

- `--public-origin` must be an `https://` origin.
- Binding to anything other than `127.0.0.1`, `localhost`, or `::1` with `--host` is refused unless `--public-origin` and at least one of `--auth-file`, `--sso-config`, or `--github-sign-in` are set. Prefer loopback plus a proxy on the same host.
- Requests whose `Host` header is not loopback or the public origin's host are rejected, so the proxy must forward the original host.
- With `--sso-config`, an invalid single sign-on file or a client secret file readable by other users stops startup.
- With `--github-sign-in`, an invalid configuration file or an unreadable client secret file stops startup. The permission check applies on Linux and macOS only.

Example nginx server block (certificate management is up to your environment):

```nginx
server {
  listen 443 ssl;
  server_name portfolio.example.com;
  ssl_certificate     /etc/ssl/certs/portfolio.pem;
  ssl_certificate_key /etc/ssl/private/portfolio.key;

  location / {
    proxy_pass http://127.0.0.1:4380;
    proxy_set_header Host $host;
    proxy_http_version 1.1;
    proxy_read_timeout 120s;
  }
}
```

Users sign in with their token or, with `--sso-config`, through your identity provider (either way an HttpOnly, SameSite=Strict, Secure session cookie). API clients send `Authorization: Bearer <token>`. Register `https://<public-origin>/api/sso/callback` as the redirect URI with your IdP. With `--github-sign-in`, register `https://<public-origin>/api/github-signin/callback` as the callback URL of your GitHub App or OAuth App.

### 2.4 Keep it running

Run the server under a process supervisor. Example systemd unit at `/etc/systemd/system/aidlc-portfolio.service`:

```ini
[Unit]
Description=AI-DLC Command Center Portfolio
After=network-online.target

[Service]
User=aidlc
WorkingDirectory=/opt/aidlc-command-center
ExecStart=/usr/local/bin/bun portfolio/src/cli.ts serve --data /srv/aidlc-portfolio/data --auth-file /etc/aidlc-portfolio/users.json --public-origin https://portfolio.example.com --port 4380
Restart=on-failure
NoNewPrivileges=true
ProtectSystem=full
ReadWritePaths=/srv/aidlc-portfolio/data

[Install]
WantedBy=multi-user.target
```

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now aidlc-portfolio
```

Adjust the Bun path (`which bun`) and directories to your host.

### 2.5 Connect repositories

Sign in as an `admin`, open **Workspaces → All workspaces → Connect your organization**, and select the repositories that publish AI-DLC audits. Portfolio syncs every minute by default. Provider permissions are in [provider setup](../portfolio/docs/provider-connections.md). The CLI equivalents are in the [operations reference](../portfolio/docs/technical-reference.md#command-line); pass the same `--data` directory as the server.

## Upgrade

With the installer, run `command-center update`. For a clone you manage:

```sh
git pull
bun install --frozen-lockfile --registry=https://registry.npmjs.org
```

Then restart: Ctrl+C and relaunch locally, or `sudo systemctl restart aidlc-portfolio` on a shared host. Engineering's UI rebuilds automatically on the next launch when its sources change.

## Roll back

Check out the previous release commit or tag, reinstall, and restart:

```sh
git checkout <previous-tag-or-commit>
bun install --frozen-lockfile --registry=https://registry.npmjs.org
```

Data directories are not modified by checking out code. Take a backup before upgrading a shared host so you can also restore data if a newer version changed it.

## Back up and restore

- Back up the whole Portfolio data directory together, including `provider-secrets.key`. Without that key, saved provider credentials cannot be decrypted and connections must be re-created.
- For a running instance, use SQLite's backup facility for the database, or stop the service before copying the database and its WAL files.
- Back up the access file separately; it holds only token hashes.
- Engineering's only state is its settings file (`~/.aidlc/dashboard.json`). It never writes inside your projects.
- Source audits stay in your Git repositories; after a restore, Portfolio reads them again on its next sync.

## Verify a deployment

```sh
# Local: launcher ready record with both URLs
bun start --no-open --json

# Shared: the session endpoint answers through the proxy
curl -s https://portfolio.example.com/api/session
```

Before upgrading, run the checks from the repository root:

```sh
bun run check:all
bun run test:all
```
