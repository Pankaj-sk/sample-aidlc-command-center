// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
// Sign in with GitHub: authorization code flow with a state that is single use
// and bound to the browser that started the sign-in. Access comes from GitHub:
// active organization membership, team membership, and (optionally) which
// connected repositories the user can read. Every GitHub call is a GET made
// with the user's own token, except the one-time token exchange.
import { timingSafeEqual } from "node:crypto";
import { loadGithubSignInConfig, mapTeams, type GithubSignInConfig } from "./github-signin-config.ts";
import { randomToken } from "./oidc.ts";
import type { Repository } from "./repositories.ts";
import { PendingStates, type GithubSession } from "./sessions.ts";
import type { Principal } from "./store.ts";
import { AppError, fail, label } from "./util.ts";

export const GITHUB_SIGNIN_START_PATH = "/api/github-signin/start";
export const GITHUB_SIGNIN_CALLBACK_PATH = "/api/github-signin/callback";
export const GITHUB_SIGNIN_COOKIE = "aidlc_github";
/** Membership, teams, and repository access older than this are checked again. */
export const RECHECK_MS = 10 * 60 * 1000;
const PENDING_MS = 10 * 60 * 1000, MAX_BYTES = 1 << 20, REPO_BATCH = 8, TEAM_PAGES = 5;

export type GithubFetch = (url: string, init: RequestInit) => Promise<Response>;
export interface GithubClientOptions { request?: GithubFetch; webBase?: string; apiBase?: string; now?: () => number }
export interface GithubRepo { projectId: string; owner: string; name: string }
export type Resolution = { principal: Principal | null; ended: boolean };

const SEGMENT = /^(?!\.{1,2}$)[A-Za-z0-9_.-]{1,100}$/;
const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const unavailable = (): never => fail("github_unavailable", "GitHub is unavailable. Try again shortly.", 502);
const tokenRejected = (): never => fail("github_token", "GitHub no longer accepts this sign-in. Sign in again.", 401);
// Only these two outcomes end a session; anything else is treated as a temporary failure.
const ENDS_SESSION = new Set(["github_not_member", "github_token"]);

/** The GitHub owner and name behind a connected repository, or null when it is not on github.com. */
export function githubRepo(repository: Repository): GithubRepo | null {
  let owner: string | undefined, name: string | undefined;
  if (repository.github) ({ organization: owner, name } = repository.github);
  else if (repository.provider?.provider === "github" && repository.provider.host === "https://github.com") ({ namespace: owner, key: name } = repository.provider);
  else {
    try {
      const url = new URL(repository.location);
      if (url.hostname === "github.com") [owner, name] = url.pathname.replace(/^\/+/, "").replace(/\.git$/, "").split("/");
    } catch {}
  }
  return owner && name && SEGMENT.test(owner) && SEGMENT.test(name) ? { projectId: repository.projectId, owner, name } : null;
}

export class GithubSignIn {
  private pending = new PendingStates();
  private inflight = new WeakMap<GithubSession, Promise<"ok" | "ended" | "unavailable">>();
  private request: GithubFetch;
  private webBase: string;
  private apiBase: string;
  private now: () => number;
  constructor(private configPath: string, private repositories: () => GithubRepo[] = () => [], options: GithubClientOptions = {}) {
    this.request = options.request ?? ((url, init) => fetch(url, init));
    this.webBase = (options.webBase ?? "https://github.com").replace(/\/$/, "");
    this.apiBase = (options.apiBase ?? "https://api.github.com").replace(/\/$/, "");
    this.now = options.now ?? Date.now;
    loadGithubSignInConfig(configPath);
  }
  private config(): GithubSignInConfig { return loadGithubSignInConfig(this.configPath); }

  /** What the sign-in card needs: a label only. */
  info(): { label: string } { return { label: "Sign in with GitHub" }; }
  sessionSeconds(): number { return this.config().sessionHours * 3600; }

  private async call(url: string, init: RequestInit = {}): Promise<{ status: number; body: any; headers: Headers }> {
    let response: Response;
    try { response = await this.request(url, { ...init, redirect: "error", signal: AbortSignal.timeout(10_000) }); }
    catch { return unavailable(); }
    if (Number(response.headers.get("Content-Length") ?? 0) > MAX_BYTES) unavailable();
    const reader = response.body?.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    if (reader) try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_BYTES) { await reader.cancel().catch(() => {}); return unavailable(); }
        chunks.push(value);
      }
    } catch { return unavailable(); }
    let body: any = null;
    try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch {}
    return { status: response.status, body, headers: response.headers };
  }
  private get(token: string, path: string) {
    return this.call(this.apiBase + path, { method: "GET", headers: {
      Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "aidlc-command-center" } });
  }
  private limited = (r: { status: number; headers: Headers }) => r.status === 429 || (r.status === 403 && r.headers.get("x-ratelimit-remaining") === "0");

  /** Returns the GitHub authorization URL and the browser binding to set as a cookie. */
  start(redirectUri: string): { location: string; binding: string } {
    const config = this.config();
    const state = randomToken(), binding = randomToken();
    const url = new URL(this.webBase + "/login/oauth/authorize");
    for (const [key, value] of Object.entries({ client_id: config.clientId, redirect_uri: redirectUri, scope: "read:org", state, allow_signup: "false" })) url.searchParams.set(key, value);
    this.pending.put(state, { provider: "github", verifier: "", nonce: "", binding, expires: Date.now() + PENDING_MS });
    return { location: url.href, binding };
  }

  /** Completes the callback and returns the session to create. Any failure throws before a session exists. */
  async complete(url: URL, binding: string | undefined, redirectUri: string): Promise<GithubSession> {
    const state = url.searchParams.get("state");
    const pending = this.pending.take(state && state.length <= 128 ? state : null);
    if (!pending || !binding || !same(binding, pending.binding)) fail("github_state", "This sign-in expired, was already used, or was started in another browser. Sign in again.", 400);
    if (url.searchParams.get("error")) fail("github_denied", "Sign-in was cancelled or GitHub denied access.", 401);
    const code = url.searchParams.get("code");
    if (!code || code.length > 4096) fail("github_state", "GitHub did not return a sign-in code. Sign in again.", 400);
    const config = this.config();
    const exchange = await this.call(this.webBase + "/login/oauth/access_token", { method: "POST", headers: {
      "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json", "User-Agent": "aidlc-command-center" },
    body: new URLSearchParams({ client_id: config.clientId, client_secret: config.clientSecret, code: code!, redirect_uri: redirectUri }).toString() });
    if (exchange.status >= 500) unavailable();
    const token = exchange.body?.access_token;
    if (exchange.status !== 200 || typeof token !== "string" || !token || token.length > 4096) fail("github_exchange", "GitHub did not accept the sign-in.", 401);
    const user = await this.get(token, "/user");
    if (user.status === 401) tokenRejected();
    const login = user.body?.login;
    if (user.status !== 200 || typeof login !== "string" || !SEGMENT.test(login) || !Number.isSafeInteger(user.body?.id)) unavailable();
    const facts = await this.facts(token, config);
    const avatar = user.body.avatar_url;
    return {
      kind: "github", login, id: user.body.id, name: label(String(user.body.name || login), 120),
      avatarUrl: typeof avatar === "string" && avatar.length <= 512 && avatar.startsWith("https://") ? avatar : "",
      teams: facts.teams, token, organization: config.organization, checkedAt: this.now(), repoProjects: facts.repoProjects,
      expires: Date.now() + config.sessionHours * 3_600_000
    };
  }

  // Active membership, the user's teams in the organization, and (when enabled) the projects of readable repositories.
  private async facts(token: string, config: GithubSignInConfig): Promise<{ teams: string[]; repoProjects: string[] | null }> {
    const org = config.organization;
    const membership = await this.get(token, `/user/memberships/orgs/${encodeURIComponent(org)}`);
    if (membership.status === 401) tokenRejected();
    if (this.limited(membership) || membership.status >= 500) unavailable();
    if (membership.status !== 200 || membership.body?.state !== "active") {
      fail("github_not_member", `Your GitHub account is not an active member of the ${org} organization. Accept the invitation or ask an organization owner, then sign in again.`, 403);
    }
    const teams = new Set<string>();
    for (let page = 1; page <= TEAM_PAGES; page++) {
      const response = await this.get(token, `/user/teams?per_page=100&page=${page}`);
      if (response.status === 401) tokenRejected();
      if (response.status === 403 || response.status === 404) {
        if (this.limited(response)) unavailable();
        fail("github_forbidden", "GitHub did not allow reading your team memberships. Ask an administrator to grant the sign-in application organization member access.", 403);
      }
      if (response.status !== 200 || !Array.isArray(response.body)) unavailable();
      for (const team of response.body) {
        if (typeof team?.slug === "string" && String(team.organization?.login).toLowerCase() === org.toLowerCase()) teams.add(team.slug.toLowerCase());
      }
      if (response.body.length < 100) break;
    }
    return { teams: [...teams], repoProjects: config.repositoryAccess ? await this.readableProjects(token) : null };
  }
  private async readableProjects(token: string): Promise<string[]> {
    const seen = new Set<string>(), repos = this.repositories().filter(r => {
      const key = `${r.owner}/${r.name}`.toLowerCase();
      return seen.has(key) ? false : (seen.add(key), true);
    });
    const projects = new Set<string>();
    for (let i = 0; i < repos.length; i += REPO_BATCH) {
      await Promise.all(repos.slice(i, i + REPO_BATCH).map(async repo => {
        const response = await this.get(token, `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`);
        if (response.status === 401) tokenRejected();
        if (response.status === 200) projects.add(repo.projectId);
        else if (this.limited(response) || response.status >= 500 || (response.status !== 403 && response.status !== 404)) unavailable();
      }));
    }
    return [...projects];
  }

  private refresh(record: GithubSession, config: GithubSignInConfig): Promise<"ok" | "ended" | "unavailable"> {
    const running = this.inflight.get(record);
    if (running) return running;
    const job = (async () => {
      try {
        const facts = await this.facts(record.token, { ...config });
        Object.assign(record, { teams: facts.teams, repoProjects: facts.repoProjects, organization: config.organization, checkedAt: this.now() });
        return "ok" as const;
      } catch (error) {
        return error instanceof AppError && ENDS_SESSION.has(error.code) ? "ended" as const : "unavailable" as const;
      }
    })().finally(() => this.inflight.delete(record));
    this.inflight.set(record, job);
    return job;
  }

  /**
   * Computes the principal with the current configuration and the session's facts, refreshing the facts
   * from GitHub when they are older than ten minutes. A removed member or a rejected token ends the
   * session; a GitHub outage denies the request without ending it.
   */
  async resolve(record: GithubSession): Promise<Resolution> {
    const config = this.config();
    const stale = this.now() - record.checkedAt > RECHECK_MS || record.organization !== config.organization || (config.repositoryAccess && record.repoProjects === null);
    if (stale) {
      const outcome = await this.refresh(record, config);
      if (outcome !== "ok") return { principal: null, ended: outcome === "ended" };
    }
    const mapped = mapTeams(record.teams, config);
    const projects = [...new Set([...mapped.projects, ...(config.repositoryAccess ? record.repoProjects ?? [] : [])])];
    return { principal: { name: record.name, role: mapped.role, projects: projects.includes("*") ? ["*"] : projects }, ended: false };
  }
}
