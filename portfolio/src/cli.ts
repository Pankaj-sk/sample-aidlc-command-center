#!/usr/bin/env bun
// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
import { resolve, join } from "node:path";
import { mkdirSync } from "node:fs";
import { parseArgs } from "node:util";
import { capture, discover, exportSource, loadConfig, registerSource, saveConfig, watchTick } from "./exporter.ts";
import { validateSnapshot } from "./contract.ts";
import { startServer } from "./server.ts";
import { LOCAL_ADMIN, Store } from "./store.ts";
import { AppError, atomicWrite, csv, hash, readJSON, stableRead } from "./util.ts";
import { MAX_PACKAGE_BYTES } from "./model.ts";
import { RepositoryService } from "./repositories.ts";

const { positionals, values: flags } = parseArgs({
  args: process.argv.slice(2), allowPositionals: true, options: {
    data: { type: "string", default: ".data" }, input: { type: "string" }, project: { type: "string" },
    "project-name": { type: "string" }, intent: { type: "string" }, title: { type: "string" },
    output: { type: "string" }, version: { type: "string" }, source: { type: "string" },
    interval: { type: "string" }, plan: { type: "string" }, preview: { type: "boolean" }, port: { type: "string" },
    host: { type: "string" }, "auth-file": { type: "string" }, "sso-config": { type: "string" }, "github-sign-in": { type: "string" }, "public-origin": { type: "string" },
    "no-watch": { type: "boolean" }, "no-milestones": { type: "boolean" }, format: { type: "string" },
    status: { type: "string" }, help: { type: "boolean" }, "work-item": { type: "string" },
    repository: { type: "string" }, branch: { type: "string" }, name: { type: "string" },
    "history-limit": { type: "string" }, "legacy-capture": { type: "boolean" },
    "engineering-url": { type: "string" }
  }
});
const data = resolve(flags.data!), command = positionals[0] ?? "serve";
const print = (x: unknown) => console.log(JSON.stringify(x, null, 2));
const help = `AIDLC Dashboard

bun run src/cli.ts <command> [options]

serve      Start the repository progress dashboard (127.0.0.1:4380)
connect    Read a Git repository: --repository <path|url> [--branch <branch>] [--name <name>]
sync       Synchronize connected repositories: [--source <repository-id>]
repositories  List repositories and synchronization health

Legacy audit commands:
register   Add a source: --input <audit.md|intent-dir> --project <stable-id> --intent <stable-id>
discover   Find native intent directories: --input <repository-root>
export     Produce checksummed packages: [--source <id>] [--preview]
watch      Run configured milestone/periodic captures without a dashboard
collect    Collect a directory: --input <directory>
validate   Validate JSON + checksum: --input <package.json>
query      Query accepted workflows: [--project <id>] [--status <state>] [--format csv]
rebuild    Rebuild derived records transactionally from retained packages
status     Show source and collection health

Common: --data <directory> (default .data)
Register: --project-name <label> --title <label> --output <outbox> --version <source-version>
          --plan <aidlc-plan-v1.json> --interval <seconds> --no-milestones --work-item <label>
Serve: --port 4380 --host 127.0.0.1 --no-watch
       --engineering-url <local-url> (optional local Engineering companion)
Git: --history-limit 500 --interval 60 --project <access-project-id>
Shared: --auth-file <users.json> and/or --sso-config <sso.json> (OpenID Connect sign-in)
        and/or --github-sign-in <github.json> (Sign in with GitHub, access from GitHub)
        --public-origin <https-origin>

The Portfolio dashboard reads AIDLC audits from committed Git snapshots. Background Git
sync runs while serve is running. Use --legacy-capture to also run audit workers.
`;
try {
  if (flags.help) console.log(help);
  else if (command === "serve") {
    const app = startServer({ data, port: flags.port ? Number(flags.port) : 4380, host: flags.host,
      authFile: flags["auth-file"], ssoConfig: flags["sso-config"], githubSignIn: flags["github-sign-in"], publicOrigin: flags["public-origin"], background: !flags["no-watch"],
      legacyCapture: flags["legacy-capture"], engineeringUrl: flags["engineering-url"] });
    console.log(`AIDLC Dashboard is running at ${app.server.url}\nData: ${data}\nRepository sync: ${flags["no-watch"] ? "manual" : "configured interval (60 seconds by default)"}`);
    for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => { app.stop(); process.exit(0); });
  } else if (["connect", "sync", "repositories"].includes(command)) {
    const service = new RepositoryService(data);
    try {
      if (command === "connect") {
        const record = await service.register({ location: flags.repository ?? flags.input, branch: flags.branch, name: flags.name,
          projectId: flags.project, intervalSeconds: flags.interval ? Number(flags.interval) : undefined,
          historyLimit: flags["history-limit"] ? Number(flags["history-limit"]) : undefined }, LOCAL_ADMIN);
        const result = await service.sync(record.repository.id);
        print(service.store.summary(result, LOCAL_ADMIN));
        if (result.status.state === "error") process.exitCode = 1;
      } else if (command === "sync") {
        const records = service.store.all().filter(r => !flags.source || r.repository.id === flags.source);
        if (!records.length) throw new AppError("no_repositories", "Connect a repository first.");
        for (const r of records) {
          const result = await service.sync(r.repository.id); print(service.store.summary(result, LOCAL_ADMIN));
          if (result.status.state === "error") process.exitCode = 1;
        }
      } else print(service.store.list(LOCAL_ADMIN));
    } finally { service.stop(); }
  } else if (command === "register") {
    print(registerSource(data, { input: flags.input ?? "", projectId: flags.project ?? "", intentId: flags.intent ?? "",
      projectName: flags["project-name"], title: flags.title, output: flags.output, version: flags.version,
      milestone: !flags["no-milestones"], intervalSeconds: flags.interval ? Number(flags.interval) : null,
      plan: flags.plan, workItem: flags["work-item"] }));
  } else if (command === "discover") print(discover(flags.input ?? "."));
  else if (command === "export") {
    const sources = loadConfig(data).sources.filter(s => !flags.source || s.id === flags.source);
    if (!sources.length) throw new AppError("no_sources", "Register a source first.");
    for (const s of sources) print(flags.preview ? capture(s) : exportSource(data, s));
  } else if (command === "watch") {
    const milestones = new Map<string, string>();
    print(watchTick(data, milestones));
    setInterval(() => { const result = watchTick(data, milestones); if (result.length) print(result); }, 5000);
  } else if (command === "validate") {
    const input = flags.input ?? "", bytes = stableRead(input, MAX_PACKAGE_BYTES);
    const expected = stableRead(input + ".sha256", 256).toString("utf8").trim();
    if (hash(bytes) !== expected) throw new AppError("checksum_mismatch", "Checksum does not match the package.");
    const s = validateSnapshot(JSON.parse(bytes.toString("utf8")));
    print({ valid: true, schema: s.schema, project: s.project.id, intent: s.intent.id, events: s.events.length, sha256: expected });
  } else {
    const store = new Store(data);
    try {
      if (command === "collect") {
        if (!flags.input) throw new AppError("input_required", "Use --input <collection-directory>.");
        print(store.collect(resolve(flags.input)));
        const config = loadConfig(data);
        if (!config.inboxes.includes(resolve(flags.input))) { config.inboxes.push(resolve(flags.input)); saveConfig(data, config); }
      } else if (command === "query") {
        const rows = store.allSummaries({ project: flags.project, status: flags.status }, LOCAL_ADMIN);
        if (flags.format === "csv") console.log(csv(rows)); else print({ publication: store.publication(), units: "milliseconds", rows });
      } else if (command === "rebuild") print(store.rebuild());
      else if (command === "status") print({ ...store.health(LOCAL_ADMIN), configuration: loadConfig(data) });
      else { console.error(help); process.exitCode = 1; }
    } finally { store.close(); }
  }
} catch (e) {
  console.error(e instanceof AppError ? `${e.code}: ${e.message}` : e instanceof Error ? `${e.name}: ${e.message}` : "Command failed.");
  process.exitCode = 1;
}
