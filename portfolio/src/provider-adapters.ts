// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { AuthenticationMode, ProviderConnection, ProviderId, ProviderSecret } from "./provider-vault.ts";
import { AppError, fail } from "./util.ts";

export const PROVIDERS = [
  { id: "github", name: "GitHub", scopeName: "Organization", placeholder: "your-organization", host: "https://github.com", selfHosted: true,
    authMethods: ["oauth", "github-app", "token", "github-cli"],
    permissions: "Repository contents: read. Select the repositories or organization the token may access.",
    docs: "https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens" },
  { id: "gitlab", name: "GitLab", scopeName: "Group", placeholder: "your-group or parent/subgroup", host: "https://gitlab.com", selfHosted: true,
    authMethods: ["oauth", "token"],
    permissions: "Use read_api and read_repository access. Projects in subgroups are included.",
    docs: "https://docs.gitlab.com/user/profile/personal_access_tokens/" },
  { id: "bitbucket", name: "Bitbucket", scopeName: "Workspace", placeholder: "your-workspace", host: "https://bitbucket.org", selfHosted: false,
    authMethods: ["oauth", "token"],
    permissions: "Use an API token with read:repository:bitbucket access and your Atlassian account email.",
    docs: "https://support.atlassian.com/bitbucket-cloud/docs/using-api-tokens/" },
  { id: "azure-devops", name: "Azure DevOps", scopeName: "Organization", placeholder: "your-organization", host: "https://dev.azure.com", selfHosted: false,
    authMethods: ["oauth", "token"],
    permissions: "Use a personal access token with Code: Read access. Accessible projects in the organization are included.",
    docs: "https://learn.microsoft.com/en-us/azure/devops/organizations/accounts/use-personal-access-tokens-to-authenticate?view=azure-devops" }
] as const;
export type ConnectionInput = Omit<ProviderConnection, "id" | "createdAt" | "updatedAt" | "status">;
export interface ProviderRepository {
  key: string; name: string; fullName: string; description: string; private: boolean;
  archived: boolean; disabled: boolean; defaultBranch: string | null; cloneUrl: string; webUrl: string;
}
export interface RepositoryPage { repositories: ProviderRepository[]; nextCursor: string | null }
export interface ProviderRepositoryRef {
  connectionId: string; provider: ProviderId; host: string; namespace: string; key: string; cloneUrl: string; webUrl: string;
}
export interface ProviderResponse { body: any; headers: Headers }
export type ProviderRequest = (url: string, headers: Record<string, string>) => Promise<ProviderResponse>;
export type CliRequest = (host: string, path: string) => Promise<any>;
const execute = promisify(execFile);
const segment = encodeURIComponent;
const PAGE_SIZE = 50;

export function normalizeHost(id: unknown, input: unknown) {
  const provider = PROVIDERS.find(p => p.id === id);
  if (!provider) fail("invalid_provider", "Choose GitHub, GitLab, Bitbucket, or Azure DevOps.");
  let host = String(input || provider.host).trim();
  if (!host.startsWith("https://")) host = "https://" + host;
  let url: URL;
  try { url = new URL(host); } catch { fail("invalid_host", "Enter a valid HTTPS provider address."); }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash ||
      !["", "/"].includes(url.pathname) || /[\u0000-\u0020]/.test(host)) {
    fail("invalid_host", "Use an HTTPS provider host without a path, credentials, query, or fragment.");
  }
  host = url.origin;
  if (!provider.selfHosted && host !== provider.host) fail("invalid_host", `${provider.name} organization browsing uses ${provider.host}. Use a Git URL for other installations.`);
  return host;
}
export function connectionInput(input: any): { connection: ConnectionInput; secret: ProviderSecret | null } {
  const host = normalizeHost(input?.provider, input?.host);
  const provider = PROVIDERS.find(p => p.id === input.provider)!;
  const namespace: string = typeof input.namespace === "string" ? input.namespace.trim() : "";
  const parts = namespace.split("/");
  if (!namespace || namespace.length > 200 || parts.some(p => !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(p) || p === "." || p === "..") ||
      provider.id !== "gitlab" && parts.length !== 1) fail("invalid_namespace", `Enter the ${provider.scopeName.toLowerCase()} name, without a URL.`);
  const authentication: AuthenticationMode = input.authentication === undefined ? "token" : input.authentication;
  if (!(provider.authMethods as readonly string[]).includes(authentication)) {
    fail("invalid_authentication", authentication === "github-cli" ? "GitHub CLI authentication is only available for GitHub." :
      authentication === "github-app" ? "GitHub App installation is only available for GitHub." : "Choose a supported sign-in method for this provider.");
  }
  let secret: ProviderSecret | null = null;
  if (authentication === "token") {
    if (typeof input.token !== "string" || !input.token.trim() || input.token.length > 8192 || /[\u0000-\u0020\u007f]/.test(input.token)) fail("token_required", "Enter a valid access token without spaces or line breaks.");
    secret = { token: input.token };
    if (provider.id === "bitbucket") {
      if (typeof input.email !== "string" || !/^[^\s:@]+@[^\s:@]+\.[^\s:@]+$/.test(input.email) || input.email.length > 254) fail("email_required", "Enter the Atlassian account email associated with this API token.");
      secret.email = input.email;
    }
  }
  return { connection: { provider: provider.id, host, namespace, authentication }, secret };
}
export const providerRequest: ProviderRequest = async (url, headers) => {
  let response: Response;
  try {
    response = await fetch(url, { headers: { Accept: "application/json", ...headers }, redirect: "error", signal: AbortSignal.timeout(30_000) });
  } catch { fail("provider_unavailable", "The provider could not be reached at this address. Check the host and try again.", 503); }
  if (response.status === 403 && response.headers.get("x-github-sso")?.startsWith("required")) {
    fail("provider_sso_required", "Your organization enforces SAML single sign-on. Authorize this credential for the organization's SSO, or sign in with OAuth, then try again.", 403);
  }
  if (response.status === 401) fail("provider_token_rejected", "Access was denied. Check the token's read permissions, organization access, and any SSO authorization.", 403);
  if (response.status === 403) fail("provider_access_denied", "Access was denied. Check the token's read permissions, organization access, and any SSO authorization.", 403);
  if (response.status === 404) fail("provider_not_found", "This organization or repository was not found, or the connection cannot access it.", 404);
  if (response.status === 429) fail("provider_rate_limit", "The provider is limiting requests. Wait a little before trying again.", 429);
  if (!response.ok) fail("provider_unavailable", "The provider could not complete this request. Try again later.", 503);
  const reader = response.body?.getReader();
  if (!reader) fail("provider_response", "The provider returned an empty response.", 503);
  const chunks: Uint8Array[] = []; let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 8 * 1024 * 1024) { await reader.cancel(); fail("provider_response_limit", "The provider response is too large. Connect a narrower group or use a repository URL.", 503); }
      chunks.push(value);
    }
    return { body: JSON.parse(Buffer.concat(chunks).toString("utf8")), headers: response.headers };
  } catch (error) {
    if (error instanceof AppError) throw error;
    fail("provider_response", "The provider returned an unreadable response.", 503);
  }
};
const cliRequest: CliRequest = async (host, path) => {
  try {
    const { stdout } = await execute("gh", ["api", "--hostname", new URL(host).host, "--method", "GET", "-H", "Accept: application/vnd.github+json", path], {
      encoding: "utf8", timeout: 30_000, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, GH_PROMPT_DISABLED: "1" }
    });
    return JSON.parse(stdout);
  } catch (error: any) {
    if (error.code === "ENOENT") fail("github_cli_missing", "GitHub CLI is unavailable on this dashboard. Use an access token or install and sign in with gh.", 503);
    fail("provider_access_denied", "GitHub CLI could not access this organization. Sign in for this host and authorize organization access, or use an access token.", 403);
  }
};
function apiBase(c: ConnectionInput) {
  if (c.provider === "github") return c.host === "https://github.com" ? "https://api.github.com" : c.host + "/api/v3";
  if (c.provider === "gitlab") return c.host + "/api/v4";
  if (c.provider === "bitbucket") return "https://api.bitbucket.org/2.0";
  return c.host + "/" + segment(c.namespace) + "/_apis/git";
}
function authHeaders(c: ConnectionInput, secret: ProviderSecret | null): Record<string, string> {
  if (!secret?.token) return {};
  // OAuth access tokens and GitHub App installation tokens are bearer tokens on every provider API.
  if (c.authentication === "oauth" || c.authentication === "github-app") return { Authorization: "Bearer " + secret.token };
  if (c.provider === "gitlab") return { "PRIVATE-TOKEN": secret.token };
  if (c.provider === "bitbucket") return { Authorization: "Basic " + Buffer.from(`${secret.email}:${secret.token}`).toString("base64") };
  if (c.provider === "azure-devops") return { Authorization: "Basic " + Buffer.from(`:${secret.token}`).toString("base64") };
  return { Authorization: "Bearer " + secret.token };
}
const pageNumber = (cursor?: string | null) => {
  if (!cursor) return 1;
  if (!/^[1-9]\d{0,4}$/.test(cursor)) fail("invalid_cursor", "Reload the repository list and try again.");
  return Number(cursor);
};
function sameNamespace(c: ConnectionInput, actual: string, descendants = false) {
  const expected = c.namespace.toLowerCase(), value = actual.toLowerCase();
  if (value !== expected && !(descendants && value.startsWith(expected + "/"))) fail("organization_mismatch", "This repository no longer belongs to the selected organization.");
}
function repositoryKey(value: unknown) {
  if (typeof value !== "string" || !value || value.length > 200 || /[\u0000-\u0020/\\?#]/.test(value) || value === "." || value === "..") fail("invalid_repository", "Invalid repository selection.");
  return value;
}
function safeName(value: unknown) {
  if (typeof value !== "string" || !value || value.length > 200 || /[\u0000-\u001f/\\?#]/.test(value) || value === "." || value === "..") fail("provider_response", "The provider returned an invalid repository name.", 503);
  return value;
}
function normalizeRepository(c: ConnectionInput, r: any): ProviderRepository {
  if (!r || typeof r !== "object") fail("provider_response", "The provider returned incomplete repository metadata.", 503);
  if (c.provider === "github") {
    const owner = safeName(r.owner?.login), name = safeName(r.name); sameNamespace(c, owner);
    if (r.owner?.type && r.owner.type !== "Organization") fail("organization_mismatch", "Choose a repository owned by the selected organization.");
    const webUrl = `${c.host}/${segment(owner)}/${segment(name)}`;
    return { key: name, name, fullName: `${owner}/${name}`, description: String(r.description || ""), private: !!r.private,
      archived: !!r.archived, disabled: !!r.disabled, defaultBranch: r.default_branch || null, cloneUrl: webUrl + ".git", webUrl };
  }
  if (c.provider === "gitlab") {
    const path = String(r.path_with_namespace || ""), parts = path.split("/");
    if (parts.length < 2 || parts.some(p => !/^[a-zA-Z0-9_.-]+$/.test(p) || p === "." || p === "..")) fail("provider_response", "GitLab returned an invalid project path.", 503);
    sameNamespace(c, parts.slice(0, -1).join("/"), true);
    const key = String(r.id); if (!/^\d+$/.test(key)) fail("provider_response", "GitLab returned an invalid project ID.", 503);
    const webUrl = c.host + "/" + parts.map(segment).join("/");
    return { key, name: safeName(r.name || parts.at(-1)), fullName: path, description: String(r.description || ""), private: r.visibility !== "public",
      archived: !!r.archived, disabled: r.repository_access_level === "disabled", defaultBranch: r.default_branch || null, cloneUrl: webUrl + ".git", webUrl };
  }
  if (c.provider === "bitbucket") {
    const workspace = safeName(r.workspace?.slug || String(r.full_name || "").split("/")[0]); sameNamespace(c, workspace);
    const slug = safeName(r.slug), webUrl = `${c.host}/${segment(workspace)}/${segment(slug)}`;
    return { key: slug, name: safeName(r.name || slug), fullName: `${workspace}/${slug}`, description: String(r.description || ""), private: !!r.is_private,
      archived: !!r.is_archived, disabled: r.scm !== undefined && r.scm !== "git", defaultBranch: r.mainbranch?.name || null, cloneUrl: webUrl + ".git", webUrl };
  }
  const key = String(r.id);
  if (!/^[a-f0-9-]{36}$/i.test(key)) fail("provider_response", "Azure DevOps returned an invalid repository ID.", 503);
  const project = safeName(r.project?.name), name = safeName(r.name);
  // Construct the URL from validated metadata; Azure's remoteUrl may contain a username.
  const webUrl = `${c.host}/${segment(c.namespace)}/${segment(project)}/_git/${segment(name)}`;
  if (r.remoteUrl) {
    let remote: URL;
    try { remote = new URL(r.remoteUrl); } catch { fail("provider_response", "Azure DevOps returned an invalid repository URL.", 503); }
    if (remote.origin !== c.host || !remote.pathname.toLowerCase().startsWith("/" + segment(c.namespace).toLowerCase() + "/")) fail("organization_mismatch", "Azure DevOps returned a repository outside this organization.");
  }
  return { key, name, fullName: `${project}/${name}`, description: String(r.project?.description || ""), private: r.project?.visibility !== "public",
    archived: false, disabled: !!r.isDisabled, defaultBranch: r.defaultBranch?.replace(/^refs\/heads\//, "") || null, cloneUrl: webUrl, webUrl };
}
export const MAX_PULL_REQUESTS = 20;
export interface CiFailure { name: string; url: string | null }
/** The combined result of GitHub check runs and commit statuses for one commit. */
export interface CiSummary { state: "passing" | "failing" | "running" | "none"; total: number; failing: CiFailure[] }
const FAILED = new Set(["failure", "timed_out", "action_required", "startup_failure"]);
const PASSED = new Set(["success", "neutral", "skipped"]);
const httpsOrNull = (v: unknown) => typeof v === "string" && v.startsWith("https://") ? v : null;
/** Combines `check-runs` and the legacy combined `status` response. Failing outranks running, which outranks passing. */
export function summarizeCi(checkRuns: any, combinedStatus: any): CiSummary {
  const runs: any[] = Array.isArray(checkRuns?.check_runs) ? checkRuns.check_runs : [];
  const statuses: any[] = Array.isArray(combinedStatus?.statuses) ? combinedStatus.statuses : [];
  const failing: CiFailure[] = [];
  let running = false, total = 0;
  for (const run of runs) {
    total++;
    if (run?.status !== "completed") { running = true; continue; }
    if (FAILED.has(String(run?.conclusion))) failing.push({ name: String(run?.name ?? "check").slice(0, 120), url: httpsOrNull(run?.html_url) });
    else if (!PASSED.has(String(run?.conclusion)) && run?.conclusion !== "cancelled" && run?.conclusion !== "stale") running = true;
  }
  for (const s of statuses) {
    total++;
    if (s?.state === "failure" || s?.state === "error") failing.push({ name: String(s?.context ?? "status").slice(0, 120), url: httpsOrNull(s?.target_url) });
    else if (s?.state === "pending") running = true;
  }
  const state = total === 0 ? "none" : failing.length ? "failing" : running ? "running" : "passing";
  return { state, total, failing: failing.slice(0, 10) };
}
export interface PullRequest {
  number: number; title: string; url: string; draft: boolean; author: string | null;
  headRef: string; baseRef: string; headSha: string; updatedAt: string | null;
  touchesAidlc: boolean; intents: string[]; stages: string[]; ci?: CiSummary | null;
}
/** Validates one item of GitHub's pull request list. Returns null for anything unusable. */
export function normalizePullRequest(r: any): Omit<PullRequest, "touchesAidlc" | "intents" | "stages"> | null {
  const number = Number(r?.number), url = r?.html_url, headSha = r?.head?.sha;
  if (!Number.isInteger(number) || number <= 0) return null;
  if (typeof url !== "string" || !url.startsWith("https://")) return null;
  if (typeof headSha !== "string" || !/^[a-f0-9]{40}$/.test(headSha)) return null;
  const text = (v: unknown, max: number) => typeof v === "string" ? v.slice(0, max) : "";
  const author = authorLogin({ author: r?.user })?.login ?? null;
  return { number, title: text(r?.title, 300) || `#${number}`, url, draft: r?.draft === true, author,
    headRef: text(r?.head?.ref, 255), baseRef: text(r?.base?.ref, 255), headSha,
    updatedAt: typeof r?.updated_at === "string" ? r.updated_at : null };
}
/** Which AI-DLC intents and stages a set of changed file paths touches. */
export function aidlcChanges(paths: string[]): { touchesAidlc: boolean; intents: string[]; stages: string[] } {
  const intents = new Set<string>(), stages = new Set<string>();
  let touches = false;
  for (const path of paths) {
    const m = /^(?:.*\/)?aidlc\/spaces\/[^/]+\/intents\/([^/]+)\/(.*)$/.exec(path);
    if (/(^|\/)aidlc\//.test(path)) touches = true;
    if (!m || m[1]!.startsWith(".") || m[1] === "intents.json") continue;
    intents.add(m[1]!);
    const parts = m[2]!.split("/");
    if (parts.length >= 3 && ["ideation", "inception", "construction", "operation"].includes(parts[0]!)) stages.add(parts[1]!);
  }
  return { touchesAidlc: touches, intents: [...intents].sort(), stages: [...stages].sort() };
}
/** Validates the `author` object of a GitHub commit response. Anything else is not a usable login. */
export function authorLogin(body: any): { login: string; avatarUrl?: string } | null {
  const author = body?.author, login = author?.login, avatar = author?.avatar_url;
  if (typeof login !== "string" || !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,98}[A-Za-z0-9])?(?:\[bot\])?$/.test(login)) return null;
  return { login, ...(typeof avatar === "string" && avatar.length <= 512 && avatar.startsWith("https://") ? { avatarUrl: avatar } : {}) };
}
export class ProviderAdapters {
  constructor(private request: ProviderRequest = providerRequest, private cli: CliRequest = cliRequest) {}
  private async get(c: ConnectionInput, secret: ProviderSecret | null, path: string): Promise<ProviderResponse> {
    if (c.authentication === "github-cli") return { body: await this.cli(c.host, path), headers: new Headers() };
    return this.request(apiBase(c) + "/" + path, authHeaders(c, secret));
  }
  /** GitHub only: the account that authored a commit (`GET /repos/{o}/{r}/commits/{sha}`), or null when the author has no GitHub account. */
  async commitAuthor(c: ConnectionInput, secret: ProviderSecret | null, repository: string, sha: string): Promise<{ login: string; avatarUrl?: string } | null> {
    if (c.provider !== "github" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)) return null;
    const { body } = await this.get(c, secret, `repos/${segment(c.namespace)}/${segment(repositoryKey(repository))}/commits/${sha}`);
    return authorLogin(body);
  }
  /**
   * GitHub only: check runs and commit statuses for one commit, combined. Read-only; needs Checks: read and
   * Commit statuses: read. Returns null for other providers or a malformed commit id.
   */
  async ciStatus(c: ConnectionInput, secret: ProviderSecret | null, repository: string, sha: string): Promise<CiSummary | null> {
    if (c.provider !== "github" || !/^[a-f0-9]{40}$/.test(sha)) return null;
    const base = `repos/${segment(c.namespace)}/${segment(repositoryKey(repository))}/commits/${sha}`;
    const runs = await this.get(c, secret, `${base}/check-runs?per_page=100`);
    const status = await this.get(c, secret, `${base}/status?per_page=100`);
    return summarizeCi(runs.body, status.body);
  }
  /**
   * GitHub only: open pull requests (newest updated first, capped) with the AI-DLC intents each one changes.
   * Read-only; needs the Pull requests: read permission. Returns [] for other providers.
   */
  async pullRequests(c: ConnectionInput, secret: ProviderSecret | null, repository: string, limit = MAX_PULL_REQUESTS): Promise<PullRequest[]> {
    if (c.provider !== "github") return [];
    const base = `repos/${segment(c.namespace)}/${segment(repositoryKey(repository))}/pulls`;
    const cap = Math.max(1, Math.min(MAX_PULL_REQUESTS, limit));
    const { body } = await this.get(c, secret, `${base}?state=open&sort=updated&direction=desc&per_page=${cap}`);
    if (!Array.isArray(body)) fail("provider_response", "GitHub returned an invalid pull request list.", 503);
    const out: PullRequest[] = [];
    for (const raw of body.slice(0, cap)) {
      const pr = normalizePullRequest(raw);
      if (!pr) continue;
      const files = await this.get(c, secret, `${base}/${pr.number}/files?per_page=100`);
      const paths = Array.isArray(files.body) ? files.body.map((f: any) => String(f?.filename ?? "")) : [];
      out.push({ ...pr, ...aidlcChanges(paths) });
    }
    return out;
  }
  async repositories(c: ConnectionInput, secret: ProviderSecret | null, cursor?: string | null): Promise<RepositoryPage> {
    if (c.provider === "bitbucket") {
      const path = `repositories/${segment(c.namespace)}`;
      let url = `${apiBase(c)}/${path}?pagelen=${PAGE_SIZE}&sort=-updated_on`;
      if (cursor) {
        try {
          const next = new URL(Buffer.from(cursor, "base64url").toString("utf8"));
          const expected = new URL(url);
          if (cursor.length > 4096 || next.origin !== expected.origin || next.pathname !== expected.pathname || next.username || next.password || next.hash) throw new Error();
          url = next.href;
        } catch { fail("invalid_cursor", "Reload the repository list and try again."); }
      }
      const { body } = await this.request(url, authHeaders(c, secret));
      if (!Array.isArray(body.values)) fail("provider_response", "Bitbucket returned an invalid repository list.", 503);
      let nextCursor = null;
      if (body.next) {
        let next: URL;
        try { next = new URL(body.next); } catch { fail("provider_response", "Bitbucket returned an invalid pagination link.", 503); }
        const expected = new URL(url);
        if (next.origin !== expected.origin || next.pathname !== expected.pathname || next.username || next.password || next.hash) fail("provider_response", "Bitbucket returned an invalid pagination link.", 503);
        nextCursor = Buffer.from(next.href).toString("base64url");
      }
      return { repositories: body.values.map((r: any) => normalizeRepository(c, r)), nextCursor };
    }
    const page = pageNumber(cursor);
    if (c.provider === "github" && c.authentication === "github-app") {
      // Installation scope is the allowlist: list exactly the repositories granted to the App.
      const { body } = await this.get(c, secret, `installation/repositories?per_page=${PAGE_SIZE}&page=${page}`);
      if (!Array.isArray(body?.repositories)) fail("provider_response", "GitHub returned an invalid repository list.", 503);
      const rows = body.repositories.filter((r: any) => String(r?.owner?.login).toLowerCase() === c.namespace.toLowerCase());
      return { repositories: rows.map((r: any) => normalizeRepository(c, r)),
        nextCursor: page * PAGE_SIZE < Number(body.total_count) && body.repositories.length === PAGE_SIZE ? String(page + 1) : null };
    }
    const path = c.provider === "github" ? `orgs/${segment(c.namespace)}/repos?type=all&sort=pushed&direction=desc&per_page=${PAGE_SIZE}&page=${page}`
      : c.provider === "gitlab" ? `groups/${segment(c.namespace)}/projects?include_subgroups=true&with_shared=false&order_by=last_activity_at&sort=desc&per_page=${PAGE_SIZE}&page=${page}`
      : "repositories?api-version=7.1";
    const { body, headers } = await this.get(c, secret, path);
    let rows = c.provider === "azure-devops" ? body.value : body;
    if (!Array.isArray(rows)) fail("provider_response", "The provider returned an invalid repository list.", 503);
    let hasMore;
    if (c.provider === "azure-devops") {
      rows.sort((a: any, b: any) => `${a.project?.name}/${a.name}/${a.id}`.localeCompare(`${b.project?.name}/${b.name}/${b.id}`));
      hasMore = rows.length > page * PAGE_SIZE;
      rows = rows.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
    } else hasMore = headers.has("x-next-page") ? !!headers.get("x-next-page") : rows.length === PAGE_SIZE;
    return { repositories: rows.map((r: any) => normalizeRepository(c, r)), nextCursor: hasMore ? String(page + 1) : null };
  }
  async repository(c: ConnectionInput, secret: ProviderSecret | null, input: unknown): Promise<ProviderRepository> {
    const key = repositoryKey(input);
    if (c.provider === "gitlab" && !/^\d+$/.test(key)) fail("invalid_repository", "Choose a GitLab project from the list.");
    const path = c.provider === "github" ? `repos/${segment(c.namespace)}/${segment(key)}`
      : c.provider === "gitlab" ? `projects/${segment(key)}`
      : c.provider === "bitbucket" ? `repositories/${segment(c.namespace)}/${segment(key)}`
      : `repositories/${segment(key)}?api-version=7.1`;
    const { body } = await this.get(c, secret, path);
    const repository = normalizeRepository(c, body);
    if (repository.key.toLowerCase() !== key.toLowerCase()) fail("repository_mismatch", "The repository identity changed. Refresh the list before connecting.");
    if (repository.disabled || !repository.defaultBranch) fail("repository_inactive", "This repository is disabled or has no readable default branch.");
    return repository;
  }
}
