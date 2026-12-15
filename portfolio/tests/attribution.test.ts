// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
import { afterEach, expect, test } from "bun:test";
import { RepositoryService } from "../src/repositories.ts";
import { AUDIT_READER_VERSION } from "../src/committed-audits.ts";
import { LOCAL_ADMIN, type Principal } from "../src/store.ts";
import { ProviderAdapters, connectionInput, type ProviderRepositoryRef } from "../src/provider-adapters.ts";
import { ProviderVault } from "../src/provider-vault.ts";
import { noreplyLogin, parseBlame, resolveLogins, type AuditAttribution, type LoginCache } from "../src/attribution.ts";
import { linkTarget, providerBranchUrl, providerCommitUrl, providerCompareUrl, providerFileUrl, providerIssueUrl,
  providerPullRequestUrl, providerRepositoryUrl, providerTreeUrl } from "../src/provider-git.ts";
import { AppError } from "../src/util.ts";
import { gitFixture } from "./git-helpers.ts";
import { auditText, temp, type FixtureEvent } from "./helpers.ts";

const services: RepositoryService[] = [];
afterEach(() => { for (const service of services.splice(0)) service.stop(); });
const path = "aidlc/spaces/default/intents/260929-checkout/audit/session.md";
const alice = { name: "Alice Author", email: "1234+alice-dev@users.noreply.github.com" };
const bob = { name: "Bob Builder", email: "bob@example.invalid" };
const first: FixtureEvent[] = [
  { type: "WORKFLOW_STARTED", second: 0, fields: { Scope: "service-build" } },
  { type: "PHASE_STARTED", second: 1, fields: { Phase: "construction", "Stage count": "7" } },
  { type: "SESSION_STARTED", second: 2, fields: { Session: "first" } },
  { type: "STAGE_STARTED", second: 3, fields: { Stage: "code-generation", Session: "first" } },
  { type: "STAGE_AWAITING_APPROVAL", second: 5, fields: { Stage: "code-generation" } }
];
const second: FixtureEvent[] = [
  { type: "GATE_APPROVED", second: 20, fields: { Stage: "code-generation" } },
  { type: "STAGE_COMPLETED", second: 21, fields: { Stage: "code-generation" } }
];
async function setup(register: Record<string, unknown> = {}) {
  const f = await gitFixture();
  const one = await f.commit("Alice publishes the audit", { [path]: auditText(first) }, "2026-09-30T12:00:00Z", alice);
  const two = await f.commit("Bob approves", { [path]: auditText([...first, ...second]) }, "2026-10-01T12:00:00Z", bob);
  const service = new RepositoryService(f.data); services.push(service);
  const record = await service.register({ location: f.repository, projectId: "payments", ...register }, LOCAL_ADMIN);
  const synced = await service.sync(record.repository.id);
  const intentId = synced.audit!.sources[0].id;
  return { ...f, one, two, service, id: record.repository.id, intentId };
}
const viewer = (...projects: string[]): Principal => ({ name: "Viewer", role: "viewer", projects });
const github = { github: { organization: "acme", name: "checkout" } };

test("git blame attributes each audit row to the author and commit that added its line", async () => {
  const f = await setup();
  const intent = f.service.store.intent(f.intentId, LOCAL_ADMIN);
  expect(f.service.store.get(f.id).audit?.version).toBe(AUDIT_READER_VERSION);
  const by = (type: string) => intent.evidence.find(e => e.type === type)! as any;
  for (const type of ["WORKFLOW_STARTED", "STAGE_STARTED", "STAGE_AWAITING_APPROVAL"]) {
    const actor = by(type).actor;
    expect(actor.name).toBe("Alice Author"); expect(actor.commit).toBe(f.one); expect(actor.time).toBe("2026-09-30T12:00:00.000Z");
  }
  for (const type of ["GATE_APPROVED", "STAGE_COMPLETED"]) {
    const actor = by(type).actor;
    expect(actor.name).toBe("Bob Builder"); expect(actor.commit).toBe(f.two); expect(actor.time).toBe("2026-10-01T12:00:00.000Z");
    expect(actor.login).toBeUndefined();
  }
  // The same attribution reaches the stage and gate records, and the decision-bearing events.
  const stage = (intent.run.stages as any[]).find(s => s.stage === "code-generation");
  expect(stage.actor.name).toBe("Bob Builder");
  expect((intent.run.gates as any[]).find(g => g.stage === "code-generation").actor.commit).toBe(f.two);
  expect((intent.deliveryDetail.milestones as any[]).find(m => m.kind === "approval").actor.name).toBe("Bob Builder");
}, 30_000);

test("a noreply address resolves to a GitHub login locally, with no provider request", async () => {
  expect(noreplyLogin("1234+alice-dev@users.noreply.github.com")).toEqual({ login: "alice-dev", avatarUrl: "https://avatars.githubusercontent.com/u/1234?v=4" });
  expect(noreplyLogin("Alice-Dev@users.noreply.github.com")).toEqual({ login: "Alice-Dev" });
  expect(noreplyLogin("49699333+dependabot[bot]@users.noreply.github.com")?.login).toBe("dependabot[bot]");
  for (const email of ["bob@example.invalid", "x@users.noreply.example.com", "a+b+c@users.noreply.github.com", "-bad@users.noreply.github.com", ""]) {
    expect(noreplyLogin(email)).toBeNull();
  }
  const f = await setup();
  const intent = f.service.store.intent(f.intentId, LOCAL_ADMIN) as any;
  const actor = intent.evidence.find((e: any) => e.type === "STAGE_STARTED").actor;
  expect(actor.login).toBe("alice-dev"); expect(actor.avatarUrl).toBe("https://avatars.githubusercontent.com/u/1234?v=4");
}, 30_000);

test("blame output parses to the final line and ignores uncommitted or unreadable entries", () => {
  const sha = "a".repeat(40), text = [
    `${sha} 1 1 2`, "author Zed", "author-mail <zed@example.invalid>", "author-time 1790000000", "author-tz +0000",
    "filename f.md", "\t# heading", `${sha} 2 2`, "author Zed", "author-mail <zed@example.invalid>", "author-time 1790000000", "\tsecond"
  ].join("\n") + "\n";
  const lines = parseBlame(text);
  expect([...lines.keys()]).toEqual([1, 2]);
  expect(lines.get(2)).toEqual({ sha, name: "Zed", email: "zed@example.invalid", time: new Date(1790000000 * 1000).toISOString() });
  expect(parseBlame("not blame output").size).toBe(0);
});

// A connection saved in the vault, and a service wired to a fake GitHub request.
function wired(request: (url: string, headers: Record<string, string>) => any) {
  const data = temp(), calls: Array<{ url: string; headers: Record<string, string> }> = [];
  const { connection, secret } = connectionInput({ provider: "github", namespace: "acme", token: "test-only-not-a-real-provider-token" });
  const saved = new ProviderVault(data).save(connection, secret);
  const ref: ProviderRepositoryRef = { connectionId: saved.id, provider: "github", host: connection.host, namespace: "acme", key: "checkout",
    cloneUrl: "https://github.com/acme/checkout.git", webUrl: "https://github.com/acme/checkout" };
  const service = new RepositoryService(data, new ProviderAdapters(async (url, headers) => { calls.push({ url, headers }); return request(url, headers); }));
  services.push(service);
  return { data, ref, service, calls, lookup: (service as any).loginLookup({ provider: ref }) as (sha: string) => Promise<any> };
}
const memoryCache = (): LoginCache & { rows: Map<string, any> } => {
  const rows = new Map<string, any>();
  return { rows, get: email => rows.get(email), set: (email, value) => { rows.set(email, value); } };
};
const attributionOf = (...authors: Array<[string, string]>): AuditAttribution => ({
  commits: Object.fromEntries(authors.map(([sha, email]) => [sha, { name: "N", email, time: "2026-10-01T00:00:00.000Z" }])),
  events: {}
});

test("a login unknown locally comes from the commits API once per email, with the repository's own connection", async () => {
  const w = wired(() => ({ body: { author: { login: "bob-the-builder", avatar_url: "https://avatars.githubusercontent.com/u/9?v=4" }, files: [] }, headers: new Headers() }));
  const cache = memoryCache(), a = "a".repeat(40), b = "b".repeat(40), c = "c".repeat(40);
  const attribution = attributionOf([a, "Bob@Example.invalid"], [b, "bob@example.invalid"], [c, "1+x@users.noreply.github.com"]);
  attribution.commits[c].login = "x";
  await resolveLogins([attribution], w.lookup, cache);
  expect(attribution.commits[a]).toMatchObject({ login: "bob-the-builder", avatarUrl: "https://avatars.githubusercontent.com/u/9?v=4" });
  expect(attribution.commits[b].login).toBe("bob-the-builder");
  expect(attribution.commits[c].login).toBe("x");
  // Both addresses are the same person: one request, for the first commit, authenticated and read-only.
  expect(w.calls).toHaveLength(1);
  expect(w.calls[0].url).toBe(`https://api.github.com/repos/acme/checkout/commits/${a}`);
  expect(w.calls[0].headers.Authorization).toBe("Bearer test-only-not-a-real-provider-token");
  expect(cache.rows.get("bob@example.invalid")).toEqual({ login: "bob-the-builder", avatarUrl: "https://avatars.githubusercontent.com/u/9?v=4" });
  // A later sync reads the cache, not GitHub.
  const later = attributionOf([a, "bob@example.invalid"]);
  await resolveLogins([later], w.lookup, cache);
  expect(later.commits[a].login).toBe("bob-the-builder"); expect(w.calls).toHaveLength(1);
});

test("the SQLite cache keeps resolved logins across store instances", async () => {
  const f = await setup();
  f.service.store.loginCache(f.id).set("bob@example.invalid", { login: "bob-the-builder", avatarUrl: "" });
  const again = new RepositoryService(f.data); services.push(again);
  expect(again.store.loginCache(f.id).get("bob@example.invalid")).toEqual({ login: "bob-the-builder" });
  expect(again.store.loginCache(f.id).get("nobody@example.invalid")).toBeUndefined();
});

test("a 403 or 404 from the commits API keeps name and email, raises no error, and stops further lookups", async () => {
  for (const status of [403, 404]) {
    const w = wired(() => { throw new AppError(status === 403 ? "provider_access_denied" : "provider_not_found", "Denied.", status); });
    const cache = memoryCache(), a = "a".repeat(40), b = "b".repeat(40);
    const attribution = attributionOf([a, "one@example.invalid"], [b, "two@example.invalid"]);
    await resolveLogins([attribution], w.lookup, cache);
    expect(attribution.commits[a].login).toBeUndefined(); expect(attribution.commits[a].name).toBe("N");
    expect(attribution.commits[a].email).toBe("one@example.invalid");
    expect(attribution.commits[b].login).toBeUndefined();
    expect(w.calls).toHaveLength(1); expect(cache.rows.size).toBe(0);
  }
  // A commit whose author has no GitHub account is simply unresolved.
  const none = wired(() => ({ body: { author: null }, headers: new Headers() })), attribution = attributionOf(["d".repeat(40), "ghost@example.invalid"]);
  await resolveLogins([attribution], none.lookup, memoryCache());
  expect(attribution.commits["d".repeat(40)].login).toBeUndefined();
});

test("a repository without a GitHub connection never asks the provider", async () => {
  const f = await setup(github);
  expect((f.service as any).loginLookup(f.service.store.get(f.id).repository)).toBeNull();
});

test("emails reach administrators only; names and logins reach everyone who can read the project", async () => {
  const f = await setup(), emails = ["bob@example.invalid", "1234+alice-dev@users.noreply.github.com"];
  const admin = JSON.stringify(f.service.store.intent(f.intentId, LOCAL_ADMIN));
  expect(admin).toContain("bob@example.invalid");
  const reader = f.service.store.intent(f.intentId, viewer("payments")), body = JSON.stringify(reader);
  for (const email of emails) expect(body).not.toContain(email);
  expect(body).toContain("Bob Builder"); expect(body).toContain("alice-dev");
  expect((reader.evidence.find(e => e.type === "GATE_APPROVED") as any).actor.email).toBeUndefined();
  const reviewer = JSON.stringify(f.service.store.intent(f.intentId, { name: "R", role: "reviewer", projects: ["payments"] }));
  for (const email of emails) expect(reviewer).not.toContain(email);
}, 30_000);

test("a principal without the project sees no attribution and no links", async () => {
  const f = await setup(github);
  const outsider = viewer("other");
  expect(() => f.service.store.intent(f.intentId, outsider)).toThrow("not found");
  expect(f.service.store.list(outsider).repositories).toEqual([]);
  expect(() => f.service.store.authorize(f.id, outsider)).toThrow();
  expect(JSON.stringify(f.service.store.overview(outsider))).not.toContain("Bob Builder");
  expect(JSON.stringify(f.service.store.overview(outsider))).not.toContain("github.com/acme");
  const insider = f.service.store.intent(f.intentId, viewer("payments")) as any;
  expect(insider.evidence.find((e: any) => e.type === "GATE_APPROVED").actor.name).toBe("Bob Builder");
});

test("records link to their source on GitHub", async () => {
  const f = await setup(github), intent = f.service.store.intent(f.intentId, viewer("payments")) as any;
  const web = "https://github.com/acme/checkout";
  expect(intent.links).toEqual({ repository: web, branch: web + "/tree/main", commit: `${web}/commit/${f.two}` });
  expect(intent.repository.links).toEqual({ repository: web, branch: web + "/tree/main" });
  const approved = intent.evidence.find((e: any) => e.type === "GATE_APPROVED");
  expect(approved.links.line).toBe(`${web}/blob/${f.two}/${path}#L${approved.ref.line}`);
  expect(approved.links.commit).toBe(`${web}/commit/${f.two}`);
  const gate = intent.run.gates.find((g: any) => g.stage === "code-generation");
  expect(gate.links.line).toContain(`${web}/blob/${f.two}/${path}#L`);
  expect(intent.publication.links.commit).toBe(`${web}/commit/${intent.publication.sha}`);
  expect(intent.files[0].links.file).toBe(`${web}/blob/${f.two}/${path}`);
});

test("a repository with no provider reference has attribution but no links", async () => {
  const f = await setup(), intent = f.service.store.intent(f.intentId, LOCAL_ADMIN) as any;
  expect(intent.links.repository).toBeUndefined(); expect(intent.repository.links).toBeNull();
  expect(intent.evidence[0].links).toBeUndefined();
  expect(intent.evidence[0].actor.name).toBe("Alice Author");
});

test("an enterprise GitHub connection links to its own host", async () => {
  const f = await setup(), record = f.service.store.get(f.id);
  const web = "https://git.company.example/acme/checkout";
  f.service.store.attachProvider(f.id, { connectionId: "connection-" + "0".repeat(36), provider: "github", host: "https://git.company.example",
    namespace: "acme", key: "checkout", cloneUrl: web + ".git", webUrl: web });
  const intent = f.service.store.intent(f.intentId, LOCAL_ADMIN) as any;
  expect(intent.links.branch).toBe(web + "/tree/main");
  expect(intent.evidence[0].links.line).toBe(`${web}/blob/${f.two}/${path}#L${intent.evidence[0].ref.line}`);
  expect(record.repository.branch).toBe("main");
});

test("URL builders cover github.com and a GitHub Enterprise host", () => {
  for (const web of ["https://github.com/acme/checkout", "https://ghe.company.example/acme/checkout"]) {
    const ref = linkTarget({ provider: { connectionId: "c", provider: "github", host: new URL(web).origin, namespace: "acme", key: "checkout", cloneUrl: web + ".git", webUrl: web } })!;
    expect(providerRepositoryUrl(ref)).toBe(web);
    expect(providerBranchUrl(ref, "release/1.2 beta")).toBe(`${web}/tree/release/1.2%20beta`);
    expect(providerCommitUrl(ref, "abc123")).toBe(`${web}/commit/abc123`);
    expect(providerCompareUrl(ref, "abc123", "def456")).toBe(`${web}/compare/abc123...def456`);
    expect(providerTreeUrl(ref, "abc123", "aidlc/spaces/my space")).toBe(`${web}/tree/abc123/aidlc/spaces/my%20space`);
    expect(providerTreeUrl(ref, "abc123")).toBe(`${web}/tree/abc123`);
    expect(providerFileUrl(ref, "abc123", "a b/c.md")).toBe(`${web}/blob/abc123/a%20b/c.md`);
    expect(providerFileUrl(ref, "abc123", "a b/c.md", 12)).toBe(`${web}/blob/abc123/a%20b/c.md#L12`);
    expect(providerPullRequestUrl(ref, 42)).toBe(`${web}/pull/42`);
    expect(providerIssueUrl(ref, 7)).toBe(`${web}/issues/7`);
    expect(providerPullRequestUrl(ref, 0)).toBeUndefined(); expect(providerIssueUrl(ref, 1.5)).toBeUndefined();
  }
  expect(linkTarget({ github: { organization: "a b", name: "c" } })?.webUrl).toBe("https://github.com/a%20b/c");
  expect(linkTarget({})).toBeNull();
});

test("other providers get equivalents where they exist and undefined where they do not", () => {
  const gitlab = { provider: "gitlab", webUrl: "https://gitlab.example/acme/platform/checkout" } as const;
  expect(providerCommitUrl(gitlab, "abc")).toBe(gitlab.webUrl + "/-/commit/abc");
  expect(providerPullRequestUrl(gitlab, 3)).toBe(gitlab.webUrl + "/-/merge_requests/3");
  expect(providerCompareUrl(gitlab, "a", "b")).toBe(gitlab.webUrl + "/-/compare/a...b");
  const bitbucket = { provider: "bitbucket", webUrl: "https://bitbucket.org/acme/checkout" } as const;
  expect(providerTreeUrl(bitbucket, "abc", "x/y.md")).toBe(bitbucket.webUrl + "/src/abc/x/y.md");
  expect(providerPullRequestUrl(bitbucket, 3)).toBe(bitbucket.webUrl + "/pull-requests/3");
  const azure = { provider: "azure-devops", webUrl: "https://dev.azure.com/acme/Store/_git/checkout" } as const;
  expect(providerPullRequestUrl(azure, 3)).toBe(azure.webUrl + "/pullrequest/3");
  expect(providerCommitUrl(azure, "abc")).toBe(azure.webUrl + "/commit/abc");
  expect(providerIssueUrl(azure, 3)).toBeUndefined();
});
