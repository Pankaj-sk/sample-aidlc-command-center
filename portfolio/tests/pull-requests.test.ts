// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
import { expect, test } from "bun:test";
import { AppError } from "../src/util.ts";
import { ProviderAdapters, aidlcChanges, connectionInput, normalizePullRequest, MAX_PULL_REQUESTS } from "../src/provider-adapters.ts";

const token = "test-only-not-a-real-provider-token";
const response = (body: any) => ({ body, headers: new Headers() });
const sha = (n: number) => n.toString(16).padStart(40, "0");
const pr = (n: number, extra: any = {}) => ({
  number: n, title: `Change ${n}`, html_url: `https://github.com/acme/checkout/pull/${n}`, draft: false,
  user: { login: "pankaj-sk" }, head: { ref: `feat/${n}`, sha: sha(n) }, base: { ref: "main" },
  updated_at: "2026-12-14T10:00:00Z", ...extra
});
const github = () => connectionInput({ provider: "github", namespace: "acme", token, email: "builder@example.invalid" });

test("aidlcChanges finds intents and stages from changed paths", () => {
  expect(aidlcChanges([
    "aidlc/spaces/default/intents/261202-agentic-domains/inception/requirements-analysis/requirements.md",
    "aidlc/spaces/default/intents/261202-agentic-domains/audit/a.md",
    "services/app/aidlc/spaces/team/intents/billing/ideation/intent-capture/intent-statement.md",
    "aidlc/spaces/default/intents/intents.json",
    "aidlc/spaces/default/intents/.aidlc-engine/x.json",
    "src/index.ts"
  ])).toEqual({ touchesAidlc: true, intents: ["261202-agentic-domains", "billing"], stages: ["intent-capture", "requirements-analysis"] });
  expect(aidlcChanges(["src/index.ts", "README.md"])).toEqual({ touchesAidlc: false, intents: [], stages: [] });
});

test("normalizePullRequest keeps only well-formed GitHub pull requests", () => {
  expect(normalizePullRequest(pr(7))).toMatchObject({ number: 7, author: "pankaj-sk", headRef: "feat/7", baseRef: "main", draft: false });
  expect(normalizePullRequest(pr(7, { number: 0 }))).toBeNull();
  expect(normalizePullRequest(pr(7, { html_url: "javascript:alert(1)" }))).toBeNull();
  expect(normalizePullRequest(pr(7, { head: { ref: "x", sha: "not-a-sha" } }))).toBeNull();
  expect(normalizePullRequest(pr(7, { user: { login: "bad login!" } }))!.author).toBeNull();
  expect(normalizePullRequest(pr(7, { title: "x".repeat(500) }))!.title.length).toBe(300);
});

test("pullRequests lists open pull requests with their AI-DLC changes, read-only", async () => {
  const { connection, secret } = github();
  const calls: Array<{ url: URL; method?: string }> = [];
  const adapter = new ProviderAdapters(async url => {
    const u = new URL(url); calls.push({ url: u });
    if (u.pathname.endsWith("/pulls")) return response([pr(3), pr(4, { draft: true }), { number: "junk" }]);
    if (u.pathname.endsWith("/3/files")) return response([{ filename: "aidlc/spaces/default/intents/alpha/construction/code-generation/plan.md" }]);
    return response([{ filename: "src/index.ts" }]);
  });
  const list = await adapter.pullRequests(connection, secret, "checkout");
  expect(list.map(p => [p.number, p.touchesAidlc, p.intents, p.stages, p.draft])).toEqual([
    [3, true, ["alpha"], ["code-generation"], false],
    [4, false, [], [], true]
  ]);
  const listCall = calls[0]!.url;
  expect(listCall.pathname).toBe("/repos/acme/checkout/pulls");
  expect(listCall.searchParams.get("state")).toBe("open");
  expect(listCall.searchParams.get("per_page")).toBe(String(MAX_PULL_REQUESTS));
});

test("a missing Pull requests permission surfaces as an error the caller can report", async () => {
  const { connection, secret } = github();
  const adapter = new ProviderAdapters(async () => { throw new AppError("provider_forbidden", "Resource not accessible by integration", 403); });
  await expect(adapter.pullRequests(connection, secret, "checkout")).rejects.toThrow("not accessible");
});

test("non-GitHub providers return no pull requests and make no calls", async () => {
  const { connection, secret } = connectionInput({ provider: "gitlab", namespace: "acme", token, email: "builder@example.invalid" });
  let called = false;
  const adapter = new ProviderAdapters(async () => { called = true; return response([]); });
  expect(await adapter.pullRequests(connection, secret, "41")).toEqual([]);
  expect(called).toBe(false);
});

test("the limit is clamped to the cap", async () => {
  const { connection, secret } = github();
  let perPage = "";
  const adapter = new ProviderAdapters(async url => {
    const u = new URL(url);
    if (u.pathname.endsWith("/pulls")) { perPage = u.searchParams.get("per_page")!; return response([]); }
    return response([]);
  });
  await adapter.pullRequests(connection, secret, "checkout", 500);
  expect(perPage).toBe(String(MAX_PULL_REQUESTS));
});
