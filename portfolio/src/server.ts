// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { capture, discover, exportSource, loadConfig, registerSource, saveConfig, watchTick } from "./exporter.ts";
import { validateSnapshot } from "./contract.ts";
import { LOCAL_ADMIN, Store, canRead, type Filters, type Principal } from "./store.ts";
import { AppError, csv, fail, hash, iso, now } from "./util.ts";
import { MAX_PACKAGE_BYTES } from "./model.ts";
import { RepositoryService } from "./repositories.ts";
import { repositoryRequest } from "./repository-api.ts";
import { GitHubOrganizations, githubApi } from "./github.ts";
import { OAUTH_CALLBACK_PATH, ProviderConnections, providerApi, providerOAuthCallback } from "./provider-api.ts";
import type { AuthTransport } from "./provider-auth.ts";
import type { ProviderAdapters } from "./provider-adapters.ts";
import { Sessions } from "./sessions.ts";
import type { OidcFetch } from "./oidc.ts";
import { SSO_BINDING_COOKIE, SSO_CALLBACK_PATH, SSO_START_PATH, SsoSignIn } from "./sso-api.ts";
import { GITHUB_SIGNIN_CALLBACK_PATH, GITHUB_SIGNIN_COOKIE, GITHUB_SIGNIN_START_PATH, GithubSignIn, githubRepo, type GithubClientOptions } from "./github-signin.ts";

interface User extends Principal { id: string; tokenSha256: string }
export interface ServerOptions { data: string; port?: number; host?: string; authFile?: string; publicOrigin?: string; ssoConfig?: string; ssoFetch?: OidcFetch; githubSignIn?: string; githubSignInClient?: GithubClientOptions; background?: boolean; legacyCapture?: boolean; providerAdapters?: ProviderAdapters; providerAuthTransport?: AuthTransport; engineeringUrl?: string; uiDir?: string }
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), {
  status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers }
});
const LOOPBACK = ["127.0.0.1", "localhost", "::1"];
const cookieValue = (req: Request, name: string) => new RegExp(`(?:^|;\\s*)${name}=([^;]+)`).exec(req.headers.get("Cookie") ?? "")?.[1];
function parseFilters(url: URL): Filters {
  const p = url.searchParams, f: Filters = {};
  for (const k of ["project", "q", "status", "stage", "quality"] as const) if (p.get(k)) f[k] = p.get(k)!.slice(0, 180);
  for (const k of ["page", "limit"] as const) if (p.get(k)) f[k] = Number(p.get(k));
  for (const k of ["from", "to"] as const) if (p.get(k)) {
    const v = p.get(k)!;
    const at = /^\d{4}-\d\d-\d\d$/.test(v) ? v + (k === "from" ? "T00:00:00.000Z" : "T23:59:59.999Z") : v;
    if (!iso(at)) fail("invalid_date", "Use an ISO date for the reporting period."); f[k] = iso(at)!;
  }
  return f;
}
export function startServer(options: ServerOptions) {
  const host = options.host ?? "127.0.0.1", port = options.port ?? 4380;
  // Shared mode: every API request needs an access token, an SSO session, a GitHub session, or any mix of them.
  const shared = !!(options.authFile || options.ssoConfig || options.githubSignIn);
  if (!LOOPBACK.includes(host) && !shared) fail("auth_required", "Shared binding requires --auth-file, --sso-config, or --github-sign-in, and a configured public origin.");
  if (!LOOPBACK.includes(host) && !options.publicOrigin) fail("origin_required", "Shared binding requires --public-origin.");
  if (options.publicOrigin && new URL(options.publicOrigin).protocol !== "https:") fail("https_required", "The shared public origin must use HTTPS.");
  // Validated before storage opens, so a bad file fails fast without leaking handles.
  const sso = options.ssoConfig ? new SsoSignIn(options.ssoConfig, options.ssoFetch) : null;
  // The repository list is read on demand, so it may refer to the service created below.
  const githubSignIn = options.githubSignIn
    ? new GithubSignIn(options.githubSignIn, () => repositories.store.all().flatMap(r => githubRepo(r.repository) ?? []), options.githubSignInClient)
    : null;
  const data = resolve(options.data), store = new Store(data);
  const uiDir = resolve(options.uiDir ?? join(import.meta.dir, "..", "ui", "dist"));
  // A local companion's per-run URL must never be exposed by a shared deployment.
  const links: { engineering?: string } = {};
  if (options.engineeringUrl) {
    const target = new URL(options.engineeringUrl);
    if (shared || options.publicOrigin || !LOOPBACK.includes(host) ||
      target.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(target.hostname) || target.username || target.password) {
      store.close();
      fail("invalid_engineering_link", "Engineering companion links require a local dashboard and a loopback HTTP address.");
    }
    links.engineering = target.href;
  }
  const csrf = randomBytes(32).toString("hex");
  const sessions = new Sessions();
  const loginAttempts = new Map<string, { at: number; count: number }>();
  const secure = options.publicOrigin?.startsWith("https:") ? "; Secure" : "";
  // Ten sign-in attempts (token or SSO) per address per minute.
  const throttle = (req: Request, server: { requestIP(r: Request): { address: string } | null }) => {
    const ip = server.requestIP(req)?.address ?? "unknown", at = Date.now();
    if (loginAttempts.size > 10_000) for (const [key, entry] of loginAttempts) if (at - entry.at > 60_000) loginAttempts.delete(key);
    const history = loginAttempts.get(ip);
    const count = !history || at - history.at > 60_000 ? { at, count: 0 } : history;
    if (++count.count > 10) fail("rate_limited", "Too many sign-in attempts. Try again in a minute.", 429);
    loginAttempts.set(ip, count);
  };
  const milestones = new Map<string, string>();
  const securityHeaders: Record<string, string> = {
    "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "X-Frame-Options": "DENY",
    "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: https://avatars.githubusercontent.com; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
  };
  const users = (): User[] => {
    if (!options.authFile) return [];
    const auth = JSON.parse(readFileSync(options.authFile, "utf8"));
    if (!Array.isArray(auth.users) || auth.users.some((u: any) => !u.id || !/^[a-f0-9]{64}$/.test(u.tokenSha256) || !["admin", "viewer", "reviewer"].includes(u.role) || !Array.isArray(u.projects))) fail("invalid_auth", "Authentication configuration is unavailable.", 503);
    return auth.users;
  };
  users();
  const repositories = new RepositoryService(data, options.providerAdapters);
  const github = new GitHubOrganizations();
  const providers = new ProviderConnections(data, options.providerAdapters, options.providerAuthTransport);
  const tokenUser = (token: string) => {
    const digest = hash(token);
    return users().find(u => timingSafeEqual(Buffer.from(u.tokenSha256, "hex"), Buffer.from(digest, "hex")));
  };
  const authenticate = async (req: Request): Promise<Principal | null> => {
    if (!shared) return LOCAL_ADMIN;
    const auth = req.headers.get("Authorization");
    if (auth?.startsWith("Bearer ")) return tokenUser(auth.slice(7)) ?? null;
    const sessionId = cookieValue(req, "aidlc_session"), session = sessions.get(sessionId);
    if (!session) return null;
    if (session.kind === "sso") return sso?.principal(session) ?? null;
    if (session.kind === "github") {
      // Membership is re-checked with GitHub when stale; a removed member's session ends here.
      const resolved = await githubSignIn?.resolve(session);
      if (resolved?.ended) sessions.delete(sessionId);
      return resolved?.principal ?? null;
    }
    return users().find(u => u.id === session.id && u.tokenSha256 === session.tokenSha256) ?? null;
  };
  const requireAdmin = (p: Principal) => { if (p.role !== "admin") fail("forbidden", "Administrator access is required.", 403); };
  const sync = () => {
    const captures = watchTick(data, milestones);
    const collected = loadConfig(data).inboxes.flatMap(inbox => {
      try { return store.collect(inbox); }
      catch { store.recordDelivery(hash(inbox), "Collection source", null, "unavailable", "Collection directory is unavailable. Restore it and retry."); return []; }
    });
    return { captures, collected, publication: store.publication() };
  };
  // Release storage handles if a busy port prevents the listener from starting.
  const server = (() => {
    try { return Bun.serve({
    hostname: host, port, maxRequestBodySize: MAX_PACKAGE_BYTES, idleTimeout: 60,
    async fetch(req, server) {
      try {
        const url = new URL(req.url);
        const allowed = new Set([`127.0.0.1:${server.port}`, `localhost:${server.port}`, `[::1]:${server.port}`]);
        if (options.publicOrigin) allowed.add(new URL(options.publicOrigin).host);
        if (!allowed.has(req.headers.get("Host") ?? "")) fail("invalid_host", "Unrecognized dashboard host.", 403);
        const origin = req.headers.get("Origin");
        const allowedOrigins = new Set([...allowed].map(h => "http://" + h));
        if (options.publicOrigin) allowedOrigins.add(new URL(options.publicOrigin).origin);
        if (origin && !allowedOrigins.has(origin)) fail("invalid_origin", "Cross-origin requests are not allowed.", 403);
        if (url.pathname === "/health") return json({ status: "ok", version: "0.3.0" });
        if (!url.pathname.startsWith("/api/")) {
          // The React UI built into portfolio/ui/dist. The page shell holds no
          // data, so like the previous static files it is not token-gated;
          // every /api/ route below still is.
          if (url.pathname === "/" || url.pathname === "/index.html") {
            const page = join(uiDir, "index.html");
            if (!existsSync(page)) return json({ error: "ui_not_built", message: "The Portfolio interface is not built. Run: bun run --cwd portfolio build:ui" }, 503);
            return new Response(Bun.file(page), { headers: { ...securityHeaders, "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" } });
          }
          if (url.pathname.startsWith("/assets/")) {
            // Contain the path: a request may not climb out of the assets folder.
            const base = resolve(uiDir, "assets");
            const target = resolve(base, decodeURIComponent(url.pathname.slice("/assets/".length)));
            if (!target.startsWith(base + sep) || !existsSync(target) || !statSync(target).isFile()) return json({ error: "not_found", message: "Page not found." }, 404);
            const file = Bun.file(target);
            return new Response(file, { headers: { ...securityHeaders, "Content-Type": file.type || "application/octet-stream", "Cache-Control": "public, max-age=31536000, immutable" } });
          }
          return json({ error: "not_found", message: "Page not found." }, 404);
        }
        // Providers return to the exact redirect URI registered on the OAuth application.
        const redirectUri = (options.publicOrigin ? new URL(options.publicOrigin).origin : "http://" + req.headers.get("Host")) + OAUTH_CALLBACK_PATH;
        if (url.pathname === OAUTH_CALLBACK_PATH && req.method === "GET") return (await providerOAuthCallback(url, providers, repositories, securityHeaders))!;
        if (sso && req.method === "GET" && (url.pathname === SSO_START_PATH || url.pathname === SSO_CALLBACK_PATH)) {
          const ssoRedirect = redirectUri.slice(0, -OAUTH_CALLBACK_PATH.length) + SSO_CALLBACK_PATH;
          // Both routes are browser navigations, so failures return to the sign-in card instead of showing JSON.
          const headers = new Headers({ ...securityHeaders, "Cache-Control": "no-store" });
          try {
            if (url.pathname === SSO_START_PATH) {
              throttle(req, server);
              const { location, binding } = await sso.start(url.searchParams.get("provider"), ssoRedirect);
              // Lax, not Strict: the IdP's redirect back is a cross-site navigation, and the callback must see this cookie.
              headers.append("Set-Cookie", `${SSO_BINDING_COOKIE}=${binding}; HttpOnly; SameSite=Lax; Path=/api/sso; Max-Age=600${secure}`);
              headers.set("Location", location);
              return new Response(null, { status: 303, headers });
            }
            // The IdP redirects the browser here: no session or CSRF token yet, so the
            // single-use state and the binding cookie set by /start authorize the request.
            headers.append("Set-Cookie", `${SSO_BINDING_COOKIE}=; HttpOnly; SameSite=Lax; Path=/api/sso; Max-Age=0${secure}`);
            const record = await sso.complete(url, cookieValue(req, SSO_BINDING_COOKIE), ssoRedirect);
            headers.append("Set-Cookie", `aidlc_session=${sessions.create(record)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${sso.sessionSeconds()}${secure}`);
            headers.set("Location", "/");
          } catch (error) {
            const message = error instanceof AppError ? error.message : "Sign-in could not be completed. Try again.";
            if (!(error instanceof AppError)) console.error("SSO sign-in failed:", error instanceof Error ? error.name : "Unknown error");
            headers.set("Location", "/#" + new URLSearchParams({ ssoError: message }));
          }
          return new Response(null, { status: 303, headers });
        }
        if (githubSignIn && req.method === "GET" && (url.pathname === GITHUB_SIGNIN_START_PATH || url.pathname === GITHUB_SIGNIN_CALLBACK_PATH)) {
          const githubRedirect = redirectUri.slice(0, -OAUTH_CALLBACK_PATH.length) + GITHUB_SIGNIN_CALLBACK_PATH;
          // Both routes are browser navigations, so failures return to the sign-in card instead of showing JSON.
          const headers = new Headers({ ...securityHeaders, "Cache-Control": "no-store" });
          try {
            if (url.pathname === GITHUB_SIGNIN_START_PATH) {
              throttle(req, server);
              const { location, binding } = githubSignIn.start(githubRedirect);
              // Lax, not Strict: GitHub's redirect back is a cross-site navigation, and the callback must see this cookie.
              headers.append("Set-Cookie", `${GITHUB_SIGNIN_COOKIE}=${binding}; HttpOnly; SameSite=Lax; Path=/api/github-signin; Max-Age=600${secure}`);
              headers.set("Location", location);
              return new Response(null, { status: 303, headers });
            }
            // GitHub redirects the browser here: no session or CSRF token yet, so the
            // single-use state and the binding cookie set by /start authorize the request.
            headers.append("Set-Cookie", `${GITHUB_SIGNIN_COOKIE}=; HttpOnly; SameSite=Lax; Path=/api/github-signin; Max-Age=0${secure}`);
            const record = await githubSignIn.complete(url, cookieValue(req, GITHUB_SIGNIN_COOKIE), githubRedirect);
            headers.append("Set-Cookie", `aidlc_session=${sessions.create(record)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${githubSignIn.sessionSeconds()}${secure}`);
            headers.set("Location", "/");
          } catch (error) {
            const message = error instanceof AppError ? error.message : "Sign-in could not be completed. Try again.";
            if (!(error instanceof AppError)) console.error("GitHub sign-in failed:", error instanceof Error ? error.name : "Unknown error");
            headers.set("Location", "/#" + new URLSearchParams({ ssoError: message }));
          }
          return new Response(null, { status: 303, headers });
        }
        const principal = await authenticate(req);
        // The GitHub identity is reported only for a browser session, never for a bearer token.
        const identity = principal && !req.headers.get("Authorization")?.startsWith("Bearer ") ? sessions.get(cookieValue(req, "aidlc_session")) : null;
        const githubUser = identity?.kind === "github" ? identity : null;
        if (url.pathname === "/api/session" && req.method === "GET") return json({
          authenticated: !!principal, principal: principal ? { name: principal.name, role: principal.role, projects: principal.projects } : null,
          mode: githubUser ? "github" : shared ? "shared" : "local", csrf, version: "0.3.0",
          ...(sso ? { sso: sso.list() } : {}),
          ...(githubSignIn ? { githubSignIn: githubSignIn.info() } : {}),
          ...(sso || githubSignIn ? { tokens: !!options.authFile } : {}),
          ...(githubUser ? { github: { login: githubUser.login, avatarUrl: githubUser.avatarUrl } } : {}),
          ...(principal && links.engineering ? { links } : {})
        }, 200, securityHeaders);
        if (req.method !== "GET" && req.method !== "HEAD" && !req.headers.get("Authorization")?.startsWith("Bearer ") && req.headers.get("X-CSRF-Token") !== csrf) fail("csrf", "Refresh the dashboard and retry.", 403);
        if (url.pathname === "/api/session" && req.method === "POST") {
          throttle(req, server);
          const body = await req.json() as any;
          const user = typeof body.token === "string" && body.token.length < 1024 ? tokenUser(body.token) : undefined;
          if (!user) fail("unauthorized", "Invalid access token.", 401);
          const id = sessions.create({ kind: "token", id: user!.id, tokenSha256: user!.tokenSha256, expires: Date.now() + 8 * 60 * 60 * 1000 });
          return json({ ok: true }, 200, { "Set-Cookie": `aidlc_session=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=28800${secure}` });
        }
        if (!principal) fail("unauthorized", "Sign in to view this dashboard.", 401);
        if (url.pathname === "/api/session" && req.method === "DELETE") {
          sessions.delete(cookieValue(req, "aidlc_session"));
          return json({ ok: true }, 200, { "Set-Cookie": "aidlc_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0" });
        }
        const filters = parseFilters(url);
        const providerResponse = await providerApi(req, url, principal, repositories, providers, redirectUri);
        if (providerResponse) return providerResponse;
        const githubResponse = await githubApi(req, url, principal, repositories, github);
        if (githubResponse) return githubResponse;
        const repositoryResponse = await repositoryRequest(req, url, principal, repositories);
        if (repositoryResponse) return repositoryResponse;
        if (req.method === "GET") {
          if (url.pathname === "/api/runs") return json(store.list(filters, principal));
          if (url.pathname === "/api/facets") return json(store.facets(principal));
          if (url.pathname === "/api/reports") return json(store.report(filters, principal));
          if (url.pathname === "/api/query") {
            const table = url.searchParams.get("table") ?? "runs";
            if (table === "runs") return json({ rows: store.allSummaries(filters, principal), publication: store.publication(), units: "milliseconds", scope: filters });
            if (table === "stages") return json({ rows: store.report(filters, principal).stages, publication: store.publication(), units: "milliseconds", scope: filters });
            fail("unknown_table", "Supported query tables: runs, stages. Use a run's events endpoint for audit records.");
          }
          if (url.pathname === "/api/export.csv") {
            const rows = store.allSummaries(filters, principal).map(r => ({ ...r, units: "milliseconds", filter_scope: JSON.stringify(filters), collection_publication: store.publication().id }));
            return new Response(csv(rows), { headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": 'attachment; filename="aidlc-workflows.csv"', "Cache-Control": "no-store" } });
          }
          if (url.pathname === "/api/sources") {
            requireAdmin(principal);
            const config = loadConfig(data);
            return json({ ...store.health(principal), sources: config.sources.filter(s => canRead(principal, s.project.id)).map(s => ({ ...s, health: config.sourceStatus[s.id] ?? {} })),
              inboxes: principal.projects.includes("*") ? config.inboxes : [], autoCapture: options.background !== false });
          }
          const match = /^\/api\/runs\/([a-f0-9]{64})(?:\/(events|export\.csv))?$/.exec(url.pathname);
          if (match) {
            if (match[2] === "events") return json(store.audit(match[1], principal, { ...filters, type: url.searchParams.get("type") ?? undefined, unit: url.searchParams.get("unit") ?? undefined, source: url.searchParams.get("source") ?? undefined }));
            const detail = store.detail(match[1], principal);
            if (match[2] === "export.csv") {
              const rows = detail.stages.map(s => ({ run_id: detail.id, project_id: detail.projectId, ...s, units: "milliseconds", collection_publication: store.publication().id, eligible: detail.eligible, conflict: detail.conflict }));
              return new Response(csv(rows), { headers: { "Content-Type": "text/csv", "Content-Disposition": 'attachment; filename="aidlc-stages.csv"', "Cache-Control": "no-store" } });
            }
            return json(detail);
          }
        }
        if (req.method === "POST") {
          requireAdmin(principal);
          if (url.pathname === "/api/sources") {
            const body = await req.json() as any;
            if (!canRead(principal, body.projectId)) fail("forbidden", "Project is outside your administration scope.", 403);
            return json(registerSource(data, body), 201);
          }
          if (url.pathname === "/api/discover") {
            if (!principal.projects.includes("*")) fail("forbidden", "Discovery requires workspace administrator access.", 403);
            const body = await req.json() as any;
            return json({ sources: discover(String(body.root)) });
          }
          if (url.pathname === "/api/collect" || url.pathname === "/api/rebuild") {
            if (!principal.projects.includes("*")) fail("forbidden", "Global publication requires workspace administrator access.", 403);
            return json(url.pathname.endsWith("rebuild") ? { publication: store.rebuild() } : sync());
          }
          if (url.pathname === "/api/inboxes") {
            if (!principal.projects.includes("*")) fail("forbidden", "Collection setup requires workspace administrator access.", 403);
            const body = await req.json() as any, config = loadConfig(data);
            if (typeof body.path !== "string" || !existsSync(body.path)) fail("missing_inbox", "Enter an existing collection directory.");
            const path = resolve(body.path);
            if (!config.inboxes.includes(path)) config.inboxes.push(path);
            saveConfig(data, config); return json({ inboxes: config.inboxes });
          }
          const exportMatch = /^\/api\/sources\/([^/]+)\/export$/.exec(url.pathname);
          if (exportMatch) {
            const s = loadConfig(data).sources.find(s => s.id === exportMatch[1]);
            if (!s || !canRead(principal, s.project.id)) fail("not_found", "Source not found.", 404);
            return json(exportSource(data, s));
          }
          if (url.pathname === "/api/import") {
            const body = await req.json() as any;
            if (typeof body.payload !== "string" || typeof body.sha256 !== "string" || hash(body.payload) !== body.sha256) fail("checksum_mismatch", "Paste a matching snapshot and SHA-256 checksum.");
            const snapshot = validateSnapshot(JSON.parse(body.payload));
            if (!canRead(principal, snapshot.project.id)) fail("forbidden", "Project is outside your administration scope.", 403);
            const result = store.ingest(snapshot, body.sha256);
            store.recordDelivery("browser:" + body.sha256, "Browser import", body.sha256, result.state, "Validated portable package.", snapshot.project.id);
            return json(result);
          }
        }
        return json({ error: "not_found", message: "Endpoint not found." }, 404);
      } catch (e) {
        if (e instanceof AppError) return json({ error: e.code, message: e.message }, e.status, securityHeaders);
        // Never expose local paths, SQL, raw records, credentials, or stacks.
        console.error("Request failed:", e instanceof Error ? e.name : "Unknown error");
        return json({ error: "request_failed", message: "The request could not be completed. Check the input and source health." }, 500, securityHeaders);
      }
    }
    }); } catch (error) {
      repositories.stop();
      store.close();
      throw error;
    }
  })();
  let timer: ReturnType<typeof setInterval> | null = null;
  if (options.background !== false) {
    const tick = () => {
      void repositories.tick().catch(() => { console.error("Repository sync failed; the previous view remains available."); });
      if (options.legacyCapture) try { sync(); } catch { console.error("Legacy collection failed; retained publication remains available."); }
    };
    tick();
    timer = setInterval(tick, 5000);
  }
  return { server, store, repositories, providers, sync, stop() { if (timer) clearInterval(timer); server.stop(true); repositories.stop(); store.close(); } };
}
