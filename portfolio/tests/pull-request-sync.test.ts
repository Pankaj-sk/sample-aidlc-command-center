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
  expect(calls.length).toBe(2);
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
