// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
import { afterEach, expect, test } from "bun:test";
import { AppError } from "../src/util.ts";
import { ProviderAdapters, connectionInput, type ProviderRepositoryRef } from "../src/provider-adapters.ts";
import { ProviderVault } from "../src/provider-vault.ts";
import { RepositoryService, type PullRequestState } from "../src/repositories.ts";
import { temp } from "./helpers.ts";

const services: RepositoryService[] = [];
afterEach(() => { for (const s of services.splice(0)) s.stop(); });
const sha = (n: number) => n.toString(16).padStart(40, "0");
const pr = (n: number) => ({ number: n, title: `Change ${n}`, html_url: `https://github.com/acme/checkout/pull/${n}`, draft: false,
  user: { login: "pankaj-sk" }, head: { ref: `feat/${n}`, sha: sha(n) }, base: { ref: "main" }, updated_at: "2026-12-14T10:00:00Z" });

// A service wired to a fake GitHub, with the pull request table replaced by memory so no repository row is needed.
function wired(request: (url: string) => any) {
  const data = temp(), calls: string[] = [];
  const { connection, secret } = connectionInput({ provider: "github", namespace: "acme", token: "test-only-not-a-real-provider-token" });
  const saved = new ProviderVault(data).save(connection, secret);
  const ref: ProviderRepositoryRef = { connectionId: saved.id, provider: "github", host: connection.host, namespace: "acme", key: "checkout",
    cloneUrl: "https://github.com/acme/checkout.git", webUrl: "https://github.com/acme/checkout" };
  const service = new RepositoryService(data, new ProviderAdapters(async url => { calls.push(url); return request(url); }));
  services.push(service);
  const kept = new Map<string, PullRequestState>();
  (service.store as any).pullRequestState = (id: string) => kept.get(id) ?? null;
  (service.store as any).savePullRequests = (id: string, value: PullRequestState) => { kept.set(id, value); };
  return { service, calls, kept, repository: { id: "r1", provider: ref } as any };
}
const ok = (body: any) => ({ body, headers: new Headers() });

test("a sync reads open pull requests and keeps them apart from the audit view", async () => {
  const { service, kept, repository, calls } = wired(url => url.includes("/files")
    ? ok([{ filename: "aidlc/spaces/default/intents/alpha/inception/requirements-analysis/requirements.md" }]) : ok([pr(9)]));
  await service.refreshPullRequests(repository);
  const state = kept.get("r1")!;
  expect(state.state).toBe("ok");
  expect(state.pullRequests[0]).toMatchObject({ number: 9, intents: ["alpha"], stages: ["requirements-analysis"], touchesAidlc: true });
  // the pull request list, its changed files, then check runs and commit statuses for its head
  expect(calls.length).toBe(4);
});

test("a missing Pull requests permission is recorded as permission_needed and never throws", async () => {
  const { service, kept, repository } = wired(() => { throw new AppError("provider_access_denied", "Access was denied.", 403); });
  await service.refreshPullRequests(repository);
  expect(kept.get("r1")!.state).toBe("permission_needed");
  expect(kept.get("r1")!.message).toContain("Pull requests: read");
  expect(kept.get("r1")!.pullRequests).toEqual([]);
});

test("a rate limit keeps the previously read pull requests", async () => {
  let fail = false;
  const { service, kept, repository } = wired(url => {
    if (fail) throw new AppError("provider_rate_limit", "limited", 429);
    return url.includes("/files") ? ok([]) : ok([pr(5)]);
  });
  await service.refreshPullRequests(repository);
  fail = true;
  await service.refreshPullRequests(repository, true);
  const state = kept.get("r1")!;
  expect(state.state).toBe("error");
  expect(state.pullRequests.map(p => p.number)).toEqual([5]);
});

test("reads are throttled to once per five minutes unless forced", async () => {
  const { service, repository, calls } = wired(url => url.includes("/files") ? ok([]) : ok([pr(1)]));
  await service.refreshPullRequests(repository);
  const first = calls.length;
  await service.refreshPullRequests(repository);
  expect(calls.length).toBe(first);
  await service.refreshPullRequests(repository, true);
  expect(calls.length).toBe(first * 2);
});

test("repositories without a GitHub connection are skipped without any request", async () => {
  const { service, calls, kept } = wired(() => ok([]));
  await service.refreshPullRequests({ id: "r2", provider: { provider: "gitlab" } } as any);
  await service.refreshPullRequests({ id: "r3" } as any);
  expect(calls.length).toBe(0);
  expect(kept.size).toBe(0);
});

// CI status
import { summarizeCi } from "../src/provider-adapters.ts";
const run = (name: string, status: string, conclusion: string | null, url = "https://github.com/acme/checkout/runs/1") =>
  ({ name, status, conclusion, html_url: url });

test("summarizeCi: failing outranks running, which outranks passing, and no checks is none", () => {
  expect(summarizeCi({ check_runs: [] }, { statuses: [] })).toEqual({ state: "none", total: 0, failing: [] });
  expect(summarizeCi({ check_runs: [run("build", "completed", "success"), run("lint", "completed", "skipped")] }, {}).state).toBe("passing");
  expect(summarizeCi({ check_runs: [run("build", "completed", "success"), run("test", "in_progress", null)] }, {}).state).toBe("running");
  const failing = summarizeCi({ check_runs: [run("build", "completed", "success"), run("test", "completed", "failure"), run("e2e", "queued", null)] }, {});
  expect(failing.state).toBe("failing");
  expect(failing.failing).toEqual([{ name: "test", url: "https://github.com/acme/checkout/runs/1" }]);
});

test("summarizeCi: legacy commit statuses count, and unsafe links are dropped", () => {
  const s = summarizeCi({ check_runs: [] }, { statuses: [
    { context: "ci/old", state: "failure", target_url: "javascript:alert(1)" }, { context: "ci/slow", state: "pending" }, { context: "ci/ok", state: "success" }] });
  expect(s.state).toBe("failing");
  expect(s.total).toBe(3);
  expect(s.failing).toEqual([{ name: "ci/old", url: null }]);
  expect(summarizeCi({ check_runs: [run("a", "completed", "cancelled")] }, {}).state).toBe("passing");
});

test("a sync attaches CI to the default branch and every pull request", async () => {
  const { service, kept, repository } = wired(url => {
    if (url.includes("/check-runs")) return ok({ check_runs: [run("build", "completed", url.includes(sha(7)) ? "failure" : "success")] });
    if (url.includes("/status")) return ok({ statuses: [] });
    return url.includes("/files") ? ok([]) : ok([pr(7), pr(8)]);
  });
  await service.refreshPullRequests(repository, true, sha(99));
  const state = kept.get("r1")!;
  expect(state.headCi!.state).toBe("passing");
  expect(state.pullRequests.map(p => [p.number, p.ci!.state])).toEqual([[7, "failing"], [8, "passing"]]);
  expect(state.ciNote).toBe("");
});

test("a missing Checks permission is noted once, and the pull requests are still listed", async () => {
  let checkCalls = 0;
  const { service, kept, repository } = wired(url => {
    if (url.includes("/check-runs") || url.includes("/status")) { checkCalls++; throw new AppError("provider_access_denied", "denied", 403); }
    return url.includes("/files") ? ok([]) : ok([pr(1), pr(2), pr(3)]);
  });
  await service.refreshPullRequests(repository, true, sha(99));
  const state = kept.get("r1")!;
  expect(state.state).toBe("ok");
  expect(state.pullRequests.length).toBe(3);
  expect(state.pullRequests.every(p => p.ci === null)).toBe(true);
  expect(state.headCi).toBeNull();
  expect(state.ciNote).toContain("Checks: read");
  expect(checkCalls).toBe(1);
});
