# AI-DLC Command Center — Portfolio view

[Command Center](../README.md) › Portfolio · [Documentation](#documentation) · Other view: [Engineering](../engineering/README.md)

Portfolio follows AI-DLC work that has been committed to Git, across teams and
repositories: delivery status, blockers and decisions, token usage, and
learnings. Initiatives group selected intents across workspaces. It reads the
audits and supporting records your repositories publish on their tracked
branch, and it makes no AI calls.

Portfolio and [Engineering](../engineering/README.md) share one Command Center
installation at the [repository root](../README.md). You can launch Portfolio
only, Engineering only, or both with the linked header.

![Portfolio home with delivery status, phase charts, and reporting coverage.](docs/images/overview.png)

## Try the demo

From the **repository root**, install once and open the Portfolio demo, then
follow the [tour](docs/demo.md):

```sh
bun install --frozen-lockfile --registry=https://registry.npmjs.org
bun run demo:portfolio
```

The demo has seven audited intents in local Git repositories, two initiatives,
and an example reporting gap. Use `bun run demo` to open both views.

## Run it

From the repository root:

```sh
bun run start:portfolio
```

Open **Workspaces → All workspaces → Connect your organization** and select the
repositories that publish AI-DLC audits. Connections and initiatives are saved
in `.data/` at the repository root. See [provider setup](docs/provider-connections.md)
and the [launch options](../docs/linked-views.md).

To host Portfolio for a team, follow the [deployment guide](../docs/deployment.md#2-team-hosted-portfolio).
People sign in with per-user access tokens (`--auth-file`), your organization's
identity provider through OpenID Connect (`--sso-config`, see
[single sign-on](docs/single-sign-on.md)), GitHub organization and team membership
(`--github-sign-in`, see [sign in with GitHub](docs/github-sign-in.md)), or a mix.

### Configuration

| What | Where | Default |
| --- | --- | --- |
| Data directory: database, Git caches, provider connections, encryption key | `--data <directory>` | `.data/` in the working directory (the repository root for `bun run start:portfolio`) |
| Listen address and port | `--host`, `--port` | `127.0.0.1:4380` |
| Access tokens for a shared dashboard | `--auth-file <users.json>` ([format](../docs/deployment.md#22-create-the-access-file)) | none: local mode, no sign-in |
| Single sign-on providers and group mappings | `--sso-config <sso.json>` ([format](docs/single-sign-on.md#2-write-the-configuration), [example](docs/sso.example.json)) | none |
| Sign in with GitHub, team roles, and repository access | `--github-sign-in <github.json>` ([setup and format](docs/github-sign-in.md)) | none |
| Public HTTPS origin behind your proxy | `--public-origin <https-origin>` | none; required with a non-loopback `--host` |
| Repository connections and provider OAuth apps | **Connect your organization** in the browser ([setup](docs/provider-connections.md)) | none |
| Background Git sync | `--no-watch` to turn off | on, every 60 seconds per repository |

Run `bun src/cli.ts --help` for every command and flag.

## Layout

Paths in the Portfolio docs (`src/…`, `ui/…`, `tests/…`, `scripts/…`, `qa/…`)
are relative to this folder.

```text
src/       Bun server and CLI: Git readers, audit parsing, provider adapters, APIs, storage
ui/        Browser interface: React and Vite, built to ui/dist and served by the server
tests/     bun test suites using real temporary Git repositories
scripts/   demo seeders, schema writer, benchmark, browser verification scripts
schema/    aidlc-evidence/v1 JSON Schema
vendor/    upstream AI-DLC audit-field parser (MIT-0) and notice
qa/        recorded verification results
docs/      tour (with images/), architecture, data guides, single sign-on, operations and API reference
```

Portfolio reuses Engineering's memory parsers (`engineering/server/parse/`) to
read committed learnings. It does not need a running Engineering server.

## Develop

After the single root install, run from the repository root:

```sh
bun run check:portfolio
bun run test:portfolio
bun run dev                 # build the UI, then the Portfolio server with file watching, data in .data/
```

Or from `portfolio/`: `bun run typecheck`, `bun test`, `bun run build:ui`. The server
serves the last `build:ui` output; `serve` and `dev` build first, and `bun start` from
the root builds into a launcher cache. Browser checks run from
`portfolio/` against a seeded demo; see the
[operations reference](docs/technical-reference.md#verification-and-original-evidence-reporting).

Test fixtures are synthetic. Never commit real project data.

## Documentation

| Guide | What it covers |
| --- | --- |
| [Tour](docs/demo.md) | Every Portfolio page of the demo, with screenshots |
| [Repository connections](docs/provider-connections.md) | Provider setup, permissions, and choosing repositories |
| [Delivery progress](docs/delivery-progress.md) · [Attention evidence](docs/attention.md) | Phase scope, units, reviews, blockers, and their evidence files |
| [Token usage](docs/token-usage.md) · [Learnings](docs/learnings.md) | Recorded counters and saved rules, practices, and agent notes |
| [Workspaces and native spaces](docs/spaces.md) · [Navigation](docs/navigation-preview.md) | Workspaces, initiatives, and moving between them |
| [Single sign-on](docs/single-sign-on.md) | OpenID Connect sign-in, group-to-role mappings, and IdP setup |
| [Architecture](docs/architecture.md) · [Operations and API](docs/technical-reference.md) | Components, storage, CLI, endpoints, and verification |
| [Source compatibility](docs/compatibility.md) · [Acceptance checks](docs/acceptance.md) | Tested scope and remaining integration work |
| [Portable audit reporting](docs/audit-reference.md) · [Contract](docs/contract.md) · [Examples](docs/examples.md) · [Committed-audit design](docs/repository-progress.md) | Earlier design and retained import/export capabilities |

Shared: [Install and launch](../docs/linked-views.md) · [Deployment](../docs/deployment.md) · [Terminology](../docs/terminology.md) · [All documentation](../docs/README.md)
