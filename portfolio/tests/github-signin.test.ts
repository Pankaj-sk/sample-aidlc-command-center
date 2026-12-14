// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startServer } from "../src/server.ts";
import { RECHECK_MS } from "../src/github-signin.ts";
import type { Repository } from "../src/repositories.ts";
import { basic, fixture, temp } from "./helpers.ts";
import { atomicWrite, hash } from "../src/util.ts";

const WEB = "https://github.test", API = "https://api.github.test", ORG = "acme";
const apps: ReturnType<typeof startServer>[] = [];
afterEach(() => { for (const app of apps.splice(0)) app.stop(); });

interface FakeUser { token: string; login: string; id: number; name: string | null; org: "active" | "pending" | null; teams: { org: string; slug: string }[]; repos: Set<string> }
const user = (patch: Partial<FakeUser> = {}): FakeUser => ({
  token: "gho_test_only_user_token", login: "octo", id: 583231, name: "Octo Cat", org: "active",
  teams: [{ org: ORG, slug: "readers" }, { org: "elsewhere", slug: "leads" }], repos: new Set(), ...patch
});

// An in-process GitHub reached through the injected request function.
function fakeGithub(users: FakeUser[]) {
  const byToken = new Map(users.map(u => [u.token, u]));
  const state = { codes: new Map<string, string>(), calls: [] as { method: string; url: string; auth: string | null }[],
    tokenRequests: [] as { headers: Headers; body: URLSearchParams }[], down: false };
  const respond = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const fetch = async (url: string, init: RequestInit = {}): Promise<Response> => {
    const headers = new Headers(init.headers);
    state.calls.push({ method: init.method ?? "GET", url, auth: headers.get("Authorization") });
    if (state.down) throw new TypeError("network unavailable");
    if (url === WEB + "/login/oauth/access_token") {
      const body = new URLSearchParams(String(init.body));
      state.tokenRequests.push({ headers, body });
      const code = body.get("code") ?? "", token = state.codes.get(code);
      state.codes.delete(code);
      return token ? respond({ access_token: token, token_type: "bearer", scope: "read:org" }) : respond({ error: "bad_verification_code" });
    }
    const u = byToken.get((headers.get("Authorization") ?? "").replace(/^Bearer /, ""));
    if (!url.startsWith(API) || init.method !== "GET") return respond({ message: "Not Found" }, 404);
    if (!u) return respond({ message: "Bad credentials" }, 401);
    const path = url.slice(API.length);
    if (path === "/user") return respond({ login: u.login, id: u.id, name: u.name, avatar_url: "https://avatars.test/u/1" });
    if (path === `/user/memberships/orgs/${ORG}`) return u.org ? respond({ state: u.org, organization: { login: ORG } }) : respond({ message: "Not Found" }, 404);
    if (path.startsWith("/user/teams")) return respond(u.teams.map(t => ({ slug: t.slug, name: t.slug, organization: { login: t.org } })));
    const repo = /^\/repos\/([^/]+)\/([^/]+)$/.exec(path);
    if (repo) return u.repos.has(`${repo[1]}/${repo[2]}`.toLowerCase()) ? respond({ full_name: `${repo[1]}/${repo[2]}` }) : respond({ message: "Not Found" }, 404);
    return respond({ message: "Not Found" }, 404);
  };
  return { state, fetch, byToken };
}

const config = (secretFile: string, patch: Record<string, unknown> = {}) => ({
  clientId: "Iv1.test", clientSecretFile: secretFile, organization: ORG, sessionHours: 2, repositoryAccess: false,
  teams: [{ team: "leads", role: "admin", projects: ["*"] }, { team: "readers", role: "viewer", projects: ["p1"] }], defaultRole: "viewer", ...patch
});

async function setup(users: FakeUser[] = [user()], options: { authFile?: boolean; patch?: Record<string, unknown> } = {}) {
  const data = temp(), github = fakeGithub(users), clock = { t: Date.now() };
  const secretFile = join(data, "github-secret"), githubSignIn = join(data, "github.json");
  writeFileSync(secretFile, "test-only-client-secret"); chmodSync(secretFile, 0o600);
  atomicWrite(githubSignIn, JSON.stringify(config(secretFile, options.patch)));
  const authFile = join(data, "users.json");
  if (options.authFile) atomicWrite(authFile, JSON.stringify({ users: [{ id: "admin", name: "Admin", role: "admin", projects: ["*"], tokenSha256: hash("test-admin-secret") }] }));
  const uiDir = temp(); writeFileSync(join(uiDir, "index.html"), "<!doctype html><title>AIDLC</title>");
  const app = startServer({ data, port: 0, background: false, uiDir, githubSignIn, ...(options.authFile ? { authFile } : {}),
    githubSignInClient: { request: github.fetch, webBase: WEB, apiBase: API, now: () => clock.t } });
  apps.push(app);
  for (const p of ["p1", "p2", "p3"]) app.store.ingest(fixture(basic, "intent-" + p, p));
  return { app, github, clock, url: app.server.url.toString(), githubSignIn, secretFile };
}
type Env = Awaited<ReturnType<typeof setup>>;

function connect(env: Env, projectId: string, owner: string, name: string) {
  const repository: Repository = { id: "repo-" + projectId + "-" + name, projectId, name, location: `${WEB}/${owner}/${name}.git`, kind: "remote", branch: "main",
    intervalSeconds: 60, historyLimit: 500, enabled: true, demo: false, createdAt: new Date().toISOString(), github: { organization: owner, name } };
  env.app.repositories.store.add(repository);
}
const cookie = (response: Response, name: string) => {
  for (const line of response.headers.getSetCookie()) if (line.startsWith(name + "=")) return line;
  return null;
};
const value = (line: string | null) => line?.split(";")[0] ?? "";
const errorOf = (response: Response) => new URLSearchParams((response.headers.get("Location") ?? "").replace(/^\/#/, "")).get("ssoError") ?? "";
const sessionOf = async (env: Env, session: string) => await (await fetch(env.url + "api/session", { headers: { Cookie: session } })).json() as any;
const runs = async (env: Env, session: string) => {
  const response = await fetch(env.url + "api/runs", { headers: { Cookie: session } });
  return { status: response.status, body: response.status === 200 ? await response.json() as any : null };
};
const projectsOf = async (env: Env, session: string) => ((await sessionOf(env, session)).principal?.projects ?? []) as string[];

// Drives the browser half of the flow: start, GitHub's redirect, and the callback.
async function signIn(env: Env, who = "gho_test_only_user_token") {
  const start = await fetch(env.url + "api/github-signin/start", { redirect: "manual" });
  const binding = cookie(start, "aidlc_github");
  const authorize = new URL(start.headers.get("Location") ?? "");
  const state = authorize.searchParams.get("state")!;
  env.github.state.codes.set("code-1", who);
  const callback = await fetch(env.url + `api/github-signin/callback?code=code-1&state=${encodeURIComponent(state)}`, {
    redirect: "manual", headers: { Cookie: value(binding) }
  });
  return { start, binding, authorize, state, callback, session: value(cookie(callback, "aidlc_session")) };
}
const apiCalls = (env: Env) => env.github.state.calls.filter(c => c.url.startsWith(API)).length;

describe("sign in with GitHub", () => {
  test("the session endpoint offers GitHub sign-in without exposing configuration", async () => {
    const env = await setup();
    const session = await (await fetch(env.url + "api/session")).json() as any;
    expect(session.authenticated).toBe(false);
    expect(session.mode).toBe("shared");
    expect(session.githubSignIn).toEqual({ label: "Sign in with GitHub" });
    expect(JSON.stringify(session)).not.toContain("test-only-client-secret");
    expect(JSON.stringify(session)).not.toContain("Iv1.test");
  });

  test("a member signs in and gets the role and projects of their team", async () => {
    const env = await setup();
    const { start, binding, authorize, callback, session } = await signIn(env);
    expect(start.status).toBe(303);
    expect(authorize.origin + authorize.pathname).toBe(WEB + "/login/oauth/authorize");
    expect(authorize.searchParams.get("client_id")).toBe("Iv1.test");
    expect(authorize.searchParams.get("scope")).toBe("read:org");
    expect(authorize.searchParams.get("redirect_uri")).toBe(env.url + "api/github-signin/callback");
    expect(binding).toContain("HttpOnly");
    expect(binding).toContain("SameSite=Lax");
    expect(callback.status).toBe(303);
    expect(callback.headers.get("Location")).toBe("/");
    expect(cookie(callback, "aidlc_session")).toContain("SameSite=Strict");
    expect(cookie(callback, "aidlc_session")).toContain("Max-Age=7200");
    expect(value(cookie(callback, "aidlc_github"))).toBe("aidlc_github=");
    const exchange = env.github.state.tokenRequests[0]!;
    expect(exchange.headers.get("Accept")).toBe("application/json");
    expect(exchange.body.get("client_secret")).toBe("test-only-client-secret");
    expect(exchange.body.get("redirect_uri")).toBe(env.url + "api/github-signin/callback");

    const me = await sessionOf(env, session);
    expect(me.mode).toBe("github");
    expect(me.principal).toEqual({ name: "Octo Cat", role: "viewer", projects: ["p1"] });
    expect(me.github).toEqual({ login: "octo", avatarUrl: "https://avatars.test/u/1" });
    const visible = await runs(env, session);
    expect(visible.status).toBe(200);
    expect(visible.body.summary.total).toBe(1);
    // Teams of another organization do not count: "elsewhere/leads" would otherwise grant admin.
    expect(me.principal.role).toBe("viewer");
  });

  test("the highest role among matching teams wins", async () => {
    const env = await setup([user({ teams: [{ org: ORG, slug: "readers" }, { org: ORG, slug: "Leads" }] })]);
    const { session } = await signIn(env);
    expect((await sessionOf(env, session)).principal).toEqual({ name: "Octo Cat", role: "admin", projects: ["*"] });
  });

  test("an organization outsider and a pending invitee are refused without a session", async () => {
    for (const org of [null, "pending"] as const) {
      const env = await setup([user({ org })]);
      const { callback } = await signIn(env);
      expect(errorOf(callback)).toContain("not an active member");
      expect(cookie(callback, "aidlc_session")).toBeNull();
    }
  });

  test("the state is single use", async () => {
    const env = await setup();
    const first = await signIn(env);
    expect(first.session).toStartWith("aidlc_session=");
    env.github.state.codes.set("code-1", "gho_test_only_user_token");
    const replay = await fetch(env.url + `api/github-signin/callback?code=code-1&state=${encodeURIComponent(first.state)}`, {
      redirect: "manual", headers: { Cookie: value(first.binding) }
    });
    expect(replay.headers.get("Location")).toStartWith("/#ssoError=");
    expect(cookie(replay, "aidlc_session")).toBeNull();
    expect(env.github.state.tokenRequests).toHaveLength(1);
  });

  test("the state is bound to the browser that started the sign-in", async () => {
    const env = await setup();
    const start = await fetch(env.url + "api/github-signin/start", { redirect: "manual" });
    const state = new URL(start.headers.get("Location")!).searchParams.get("state");
    env.github.state.codes.set("code-1", "gho_test_only_user_token");
    for (const headers of [{}, { Cookie: "aidlc_github=attacker-binding" }] as Record<string, string>[]) {
      const callback = await fetch(env.url + `api/github-signin/callback?code=code-1&state=${state}`, { redirect: "manual", headers });
      expect(callback.headers.get("Location")).toStartWith("/#ssoError=");
      expect(cookie(callback, "aidlc_session")).toBeNull();
    }
    // The failed attempt consumed the state, and the code was never exchanged.
    expect(env.github.state.tokenRequests).toHaveLength(0);
  });

  test("a denied or rejected sign-in creates no session", async () => {
    const env = await setup();
    const start = await fetch(env.url + "api/github-signin/start", { redirect: "manual" });
    const state = new URL(start.headers.get("Location")!).searchParams.get("state");
    const denied = await fetch(env.url + `api/github-signin/callback?error=access_denied&error_description=<script>&state=${state}`, {
      redirect: "manual", headers: { Cookie: value(cookie(start, "aidlc_github")) }
    });
    expect(errorOf(denied)).toContain("cancelled");
    expect(denied.headers.get("Location")).not.toContain("script");
    const again = await fetch(env.url + "api/github-signin/start", { redirect: "manual" });
    const unknown = await fetch(env.url + `api/github-signin/callback?code=never-issued&state=${new URL(again.headers.get("Location")!).searchParams.get("state")}`, {
      redirect: "manual", headers: { Cookie: value(cookie(again, "aidlc_github")) }
    });
    expect(errorOf(unknown)).toContain("did not accept");
    expect(cookie(unknown, "aidlc_session")).toBeNull();
    // A token GitHub then rejects is also refused.
    const revoked = await signIn(env, "gho_unknown");
    expect(errorOf(revoked.callback)).toContain("no longer accepts");
    expect(cookie(revoked.callback, "aidlc_session")).toBeNull();
    env.github.state.down = true;
    const down = await signIn(env);
    expect(errorOf(down.callback)).toContain("unavailable");
    expect(cookie(down.callback, "aidlc_session")).toBeNull();
  });

  test("team rule projects and readable repository projects are combined", async () => {
    const env = await setup([user({ repos: new Set(["acme/api"]) })], { patch: { repositoryAccess: true } });
    connect(env, "p2", "acme", "api");
    const { session } = await signIn(env);
    expect(await projectsOf(env, session)).toEqual(["p1", "p2"]);
    const visible = await runs(env, session);
    expect(visible.body.summary.total).toBe(2);
    expect(env.github.state.calls.some(c => c.url === API + "/repos/acme/api" && c.auth === "Bearer gho_test_only_user_token")).toBe(true);
  });

  test("a repository the user cannot read does not add its project", async () => {
    const env = await setup([user({ repos: new Set(["acme/api"]) })], { patch: { repositoryAccess: true } });
    connect(env, "p2", "acme", "api");
    connect(env, "p3", "acme", "secret");
    const { session } = await signIn(env);
    expect(await projectsOf(env, session)).toEqual(["p1", "p2"]);
    const visible = await runs(env, session);
    expect(visible.body.summary.total).toBe(2);
    expect(JSON.stringify(visible.body)).not.toContain("intent-p3");
  });

  test("repository access is ignored when it is switched off, and applies when switched on", async () => {
    const env = await setup([user({ repos: new Set(["acme/api"]) })]);
    connect(env, "p2", "acme", "api");
    const { session } = await signIn(env);
    expect(await projectsOf(env, session)).toEqual(["p1"]);
    expect(env.github.state.calls.some(c => c.url.includes("/repos/"))).toBe(false);
    atomicWrite(env.githubSignIn, JSON.stringify(config(env.secretFile, { repositoryAccess: true })));
    expect(await projectsOf(env, session)).toEqual(["p1", "p2"]);
  });

  test("facts are reused for ten minutes, then a removed member loses access", async () => {
    const env = await setup();
    const { session } = await signIn(env);
    const before = apiCalls(env);
    env.clock.t += RECHECK_MS - 1000;
    env.github.byToken.get("gho_test_only_user_token")!.org = null;
    expect((await runs(env, session)).status).toBe(200);
    expect(apiCalls(env)).toBe(before);
    env.clock.t += 2000;
    expect((await runs(env, session)).status).toBe(401);
    // The session ended, so a restored membership does not bring it back.
    env.github.byToken.get("gho_test_only_user_token")!.org = "active";
    expect((await runs(env, session)).status).toBe(401);
  });

  test("a removed team or repository takes effect at the next check", async () => {
    const u = user({ repos: new Set(["acme/api"]) });
    const env = await setup([u], { patch: { repositoryAccess: true } });
    connect(env, "p2", "acme", "api");
    const { session } = await signIn(env);
    expect(await projectsOf(env, session)).toEqual(["p1", "p2"]);
    u.repos.clear(); u.teams = [];
    expect(await projectsOf(env, session)).toEqual(["p1", "p2"]);
    env.clock.t += RECHECK_MS + 1000;
    expect(await projectsOf(env, session)).toEqual([]);
    expect((await runs(env, session)).body.summary.total).toBe(0);
  });

  test("a GitHub outage at re-check denies requests without ending the session", async () => {
    const env = await setup();
    const { session } = await signIn(env);
    env.clock.t += RECHECK_MS + 1000;
    env.github.state.down = true;
    expect((await runs(env, session)).status).toBe(401);
    env.github.state.down = false;
    expect((await runs(env, session)).status).toBe(200);
  });

  test("a rejected user token ends the session at the next check", async () => {
    const env = await setup();
    const { session } = await signIn(env);
    env.github.byToken.delete("gho_test_only_user_token");
    env.clock.t += RECHECK_MS + 1000;
    expect((await runs(env, session)).status).toBe(401);
  });

  test("the user token never appears in responses or cookies", async () => {
    const env = await setup([user({ repos: new Set(["acme/api"]) })], { patch: { repositoryAccess: true } });
    connect(env, "p2", "acme", "api");
    const { start, callback, session } = await signIn(env);
    const secret = "gho_test_only_user_token";
    const seen = [
      JSON.stringify(await sessionOf(env, session)), JSON.stringify((await runs(env, session)).body),
      JSON.stringify([...start.headers]), JSON.stringify([...callback.headers]), session
    ].join("\n");
    expect(seen).not.toContain(secret);
    expect(seen).not.toContain("test-only-client-secret");
    // GitHub did receive it as a bearer credential, which is the point of holding it.
    expect(env.github.state.calls.some(c => c.auth === "Bearer " + secret)).toBe(true);
  });

  test("every GitHub call except the token exchange is a GET", async () => {
    const env = await setup([user({ repos: new Set(["acme/api"]) })], { patch: { repositoryAccess: true } });
    connect(env, "p2", "acme", "api");
    const { session } = await signIn(env);
    env.clock.t += RECHECK_MS + 1000;
    await runs(env, session);
    const writes = env.github.state.calls.filter(c => c.method !== "GET");
    expect(writes.map(c => c.url)).toEqual([WEB + "/login/oauth/access_token"]);
  });

  test("the configuration is re-read, so edits apply to signed-in users", async () => {
    const env = await setup();
    const { session } = await signIn(env);
    expect((await sessionOf(env, session)).principal.role).toBe("viewer");
    atomicWrite(env.githubSignIn, JSON.stringify(config(env.secretFile, { teams: [{ team: "readers", role: "reviewer", projects: ["p1", "p2"] }] })));
    expect((await sessionOf(env, session)).principal).toEqual({ name: "Octo Cat", role: "reviewer", projects: ["p1", "p2"] });
    atomicWrite(env.githubSignIn, JSON.stringify(config(env.secretFile, { teams: [], defaultRole: "viewer" })));
    expect((await sessionOf(env, session)).principal).toEqual({ name: "Octo Cat", role: "viewer", projects: [] });
  });

  test("sign-out ends a GitHub session", async () => {
    const env = await setup();
    const { session } = await signIn(env);
    const csrf = (await sessionOf(env, session)).csrf;
    const out = await fetch(env.url + "api/session", { method: "DELETE", headers: { Cookie: session, "X-CSRF-Token": csrf } });
    expect(out.status).toBe(200);
    expect((await runs(env, session)).status).toBe(401);
  });

  test("access tokens keep working alongside GitHub sign-in", async () => {
    const env = await setup([user()], { authFile: true });
    expect((await fetch(env.url + "api/runs", { headers: { Authorization: "Bearer test-admin-secret" } })).status).toBe(200);
    expect((await fetch(env.url + "api/runs")).status).toBe(401);
    const session = await (await fetch(env.url + "api/session")).json() as any;
    expect(session.tokens).toBe(true);
  });

  test("an invalid configuration stops the server from starting", async () => {
    const data = temp(), githubSignIn = join(data, "github.json");
    atomicWrite(githubSignIn, JSON.stringify({ clientId: "x" }));
    expect(() => startServer({ data, port: 0, background: false, githubSignIn })).toThrow("GitHub sign-in configuration is invalid");
  });

  test("sign-in attempts are rate limited", async () => {
    const env = await setup();
    const responses: Response[] = [];
    for (let i = 0; i < 12; i++) responses.push(await fetch(env.url + "api/github-signin/start", { redirect: "manual" }));
    expect(responses.slice(0, 10).every(r => r.headers.get("Location")!.startsWith(WEB))).toBe(true);
    expect(errorOf(responses.at(-1)!)).toContain("Too many sign-in attempts");
  });

  test("the routes are absent when GitHub sign-in is not configured", async () => {
    const data = temp(), authFile = join(data, "users.json");
    atomicWrite(authFile, JSON.stringify({ users: [{ id: "admin", name: "Admin", role: "admin", projects: ["*"], tokenSha256: hash("test-admin-secret") }] }));
    const app = startServer({ data, port: 0, background: false, authFile }); apps.push(app);
    const response = await fetch(app.server.url + "api/github-signin/start", { redirect: "manual" });
    expect(response.status).toBe(401);
    expect(((await (await fetch(app.server.url + "api/session")).json()) as any).githubSignIn).toBeUndefined();
  });
});
