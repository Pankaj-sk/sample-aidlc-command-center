<p align="center"><img src="portfolio/ui/favicon.svg" alt="" width="64" height="64" /></p>
<h1 align="center">AI-DLC Command Center</h1>
<p align="center">AI-DLC Command Center is a local web dashboard for browsing AI-DLC state, audit logs, memory, and knowledge in Git workspaces.</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT--0-7047c8" alt="MIT-0 license" /></a>
  <a href="https://bun.com/docs/installation"><img src="https://img.shields.io/badge/Bun-1.4.0-24292f" alt="Bun 1.4.0" /></a>
  <a href="docs/README.md"><img src="https://img.shields.io/badge/Docs-Guides-246fba" alt="Documentation" /></a>
</p>

<p align="center">
  <a href="#quickstart">Quickstart</a> · <a href="engineering/docs/guide.md">Engineering</a> · <a href="portfolio/README.md">Portfolio</a> · <a href="docs/README.md">Docs</a>
</p>

<p align="center"><a href="https://aws-samples.github.io/sample-aidlc-command-center/overview-video/"><img src="docs/images/command-center-tour.png" alt="Watch the Command Center overview" width="100%" /></a><br />
<a href="https://aws-samples.github.io/sample-aidlc-command-center/overview-video/"><strong>Watch the 60-second overview</strong></a></p>

<table>
  <tr>
    <td width="50%" valign="top">
      <p><strong>Engineering view:</strong> inspect a workspace's current stage, audit history, decisions, and open questions.</p>
      <a href="engineering/docs/guide.md"><img src="docs/images/engineering-preview.png" alt="Engineering view" width="100%" /></a>
    </td>
    <td width="50%" valign="top">
      <p><strong>Portfolio view:</strong> follow committed delivery and learnings across repositories.</p>
      <a href="portfolio/README.md"><img src="docs/images/portfolio-preview.png" alt="Portfolio view" width="100%" /></a>
    </td>
  </tr>
</table>

Both views use React and build automatically at launch. Command Center does not call AI models; displayed model names come from workflow records. The local-workspace setup makes no AWS service calls.

## Quickstart

You need **Git**, **[Bun 1.4.0](https://bun.com/docs/installation)** on your `PATH`, and a local Git workspace containing AI-DLC files.

### 1. Clone and install

```sh
git clone https://github.com/aws-samples/sample-aidlc-command-center.git
cd sample-aidlc-command-center
bun --version
```

Check that Bun reports `1.4.0`. From the clone's root, run the installer for your platform:

**macOS, Linux, or WSL**

```sh
sh install.sh --no-install-bun
```

**Windows PowerShell**

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -NoInstallBun
```

The installer sets up both views and adds the `command-center` launcher. The commands below run directly from the clone.

### 2. Connect a workspace and start both views

From the clone's root, run these commands with your workspace's full path. In PowerShell, use a path such as `C:\projects\my-project`.

```sh
bun run aidlc-dashboard connect --repository "/absolute/path/to/workspace"
bun start --pin "/absolute/path/to/workspace"
```

`connect` imports committed records into Portfolio and tracks the repository's current branch; use `--branch <branch>` to select another. `--pin` adds the workspace to Engineering. Repeat `connect` for each repository and `--pin` for each workspace.

Portfolio opens in your browser. Use **Engineering / Portfolio** in the header to switch views, or open the URLs printed in the terminal. Use the complete Engineering URL, including its access token.

Keep the terminal running. Press **Ctrl+C** to stop both views.

### 3. Run one view when needed

After stopping the app, choose one command from the clone's root:

| View | Command |
| --- | --- |
| Engineering | `bun run start:engineering --pin "/absolute/path/to/workspace"` |
| Portfolio | `bun run start:portfolio` |
| Both | `bun start` |

## Working with your data

Engineering reads local files, including uncommitted changes. Portfolio reads committed records from each connected repository's tracked branch. Commit new workflow records to make them available at the next repository sync.

Adding a workspace to Engineering does not connect it to Portfolio; use both setup commands above.

See the [Engineering guide](engineering/docs/guide.md) and [Portfolio guide](portfolio/README.md) for details.

## Security

Both views bind to `127.0.0.1` by default; Engineering is restricted to localhost.

> [!WARNING]
> Read this before you run Portfolio with `--host 0.0.0.0`. That makes it reachable from every network your machine is on, and it serves workflow records from every connected repository to anyone who holds a valid token. Portfolio refuses to start that way unless you pass `--auth-file`, `--sso-config`, or `--github-sign-in` and an HTTPS `--public-origin`, but it does not terminate TLS itself. Access is controlled by the tokens in your `users.json` and, if configured, by the group mappings in your [single sign-on](portfolio/docs/single-sign-on.md) file, or by GitHub organization and team membership with [sign in with GitHub](portfolio/docs/github-sign-in.md). Prefer keeping it on `127.0.0.1` behind a TLS reverse proxy on the same host. Follow the [deployment guide](docs/deployment.md) and read the [threat model](THREAT_MODEL.md) first.

The local-workspace quickstart requires no repository-provider credentials. Command Center does not request or store AWS or model credentials. Keep the complete Engineering access URL private.

Report vulnerabilities as described in [SECURITY.md](SECURITY.md).

## Documentation

- [Install and launch options](docs/linked-views.md)
- [Terminology](docs/terminology.md)
- [All documentation](docs/README.md)

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

## License

Licensed under MIT-0. See [LICENSE](LICENSE).
