// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
// Fetch wrappers, ported from api()/post() in the previous
// portfolio/web/repository-app.js. The publication side effect that used to
// write into #publication is returned to the caller instead, so no component
// reaches outside its own tree to mutate the DOM.

export type Principal = { name: string; role: string; projects: string[] };
export type Session = { authenticated: boolean; csrf?: string; mode?: string; principal: Principal; links?: { engineering?: string };
  /** Configured identity providers, present only with --sso-config. */ sso?: { id: string; label: string }[]; tokens?: boolean;
  /** Present only with --github-sign-in. */ githubSignIn?: { label: string };
  /** The GitHub account of a signed-in GitHub session. */ github?: { login: string; avatarUrl: string } };
export type Publication = { sha?: string; id?: string; at?: string };

export class ApiError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

let csrf = "";
export const setCsrf = (token: string | undefined) => { csrf = token ?? ""; };

let onPublication: (p: Publication | undefined) => void = () => {};
export const observePublication = (fn: (p: Publication | undefined) => void) => { onPublication = fn; };

// A 401 from any request means the session is gone, whichever view made it.
// Views that load their own data show errors inline, so without this only the
// views reporting through App's failed() ever returned the reader to sign-in.
let onUnauthorized: () => void = () => {};
/** Registers the 401 handler; returns a function that unregisters it. */
export const observeUnauthorized = (fn: () => void): (() => void) => {
  onUnauthorized = fn;
  return () => { if (onUnauthorized === fn) onUnauthorized = () => {}; };
};

/**
 * The sign-in form's own request. A 401 there is a wrong token, which the form
 * reports inline as "Invalid access token."; it is not a lost session.
 */
const isSignIn = (path: string, method: string): boolean => method === "POST" && path === "/api/session";

export async function api<T = any>(path: string, options: RequestInit = {}): Promise<T> {
  // The server rejects every state-changing request without the CSRF token,
  // body or not. Tying the header to the body left bodiless DELETEs (removing
  // a provider application) failing with 403.
  const method = (options.method ?? "GET").toUpperCase();
  const mutating = method !== "GET" && method !== "HEAD";
  const response = await fetch(path, {
    ...options,
    headers: {
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(mutating ? { "X-CSRF-Token": csrf } : {}),
      ...options.headers,
    },
  });
  const body = await response.json();
  if (response.status === 401 && !isSignIn(path, method)) onUnauthorized();
  if (!response.ok) throw new ApiError(body?.message || "Request failed.", response.status);
  onPublication(body?.publication);
  return body as T;
}

export const post = <T = any>(path: string, body: unknown = {}): Promise<T> =>
  api<T>(path, { method: "POST", body: JSON.stringify(body) });

export async function exportResponse(path: string, signal: AbortSignal): Promise<Response> {
  const response = await fetch(path, { signal });
  if (response.status === 401) onUnauthorized();
  return response;
}

/** Human-readable publication label, previously written straight into #publication. */
export function publicationLabel(p: Publication | undefined, fmtDate: (v: unknown) => string): string {
  if (!p) return "Audit portfolio";
  if (p.sha) return `Audit committed ${fmtDate(p.at)}`;
  return p.id ? `Dashboard updated ${fmtDate(p.at)}` : "Waiting for committed audits";
}
