// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
import { git } from "./git-reader.ts";
import type { AuditEvent } from "./model.ts";
import { label } from "./util.ts";

// Who did what: each audit row is attributed to the commit that added its line,
// using `git blame` on the synced commit. Attribution is display metadata only.
// It never takes part in an access decision.
const OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const NOREPLY = /^(?:(\d{1,12})\+)?([A-Za-z0-9](?:[A-Za-z0-9-]{0,98}[A-Za-z0-9])?(?:\[bot\])?)@users\.noreply\.github\.com$/i;

export interface CommitAuthor { name: string; email: string; time: string; login?: string; avatarUrl?: string }
/** `commits` is keyed by commit sha; `events` maps an audit event id to the commit that added its line. */
export interface AuditAttribution { commits: Record<string, CommitAuthor>; events: Record<string, string> }
export interface BlameLine { sha: string; name: string; email: string; time: string }
export interface ResolvedLogin { login: string; avatarUrl?: string }

/** Parses `git blame --line-porcelain`; the result is keyed by final (1-based) line number. */
export function parseBlame(text: string): Map<number, BlameLine> {
  const lines = new Map<number, BlameLine>();
  let current: (BlameLine & { final: number; seen: boolean }) | null = null;
  for (const row of text.split("\n")) {
    if (row.startsWith("\t")) {
      if (current?.seen) lines.set(current.final, { sha: current.sha, name: current.name, email: current.email, time: current.time });
      current = null; continue;
    }
    const header = /^([a-f0-9]{40}|[a-f0-9]{64}) \d+ (\d+)(?: \d+)?$/.exec(row);
    if (header) { current = { sha: header[1], final: Number(header[2]), name: "", email: "", time: "", seen: false }; continue; }
    if (!current) continue;
    if (row.startsWith("author ")) { current.name = label(row.slice(7), 200); current.seen = true; }
    else if (row.startsWith("author-mail ")) current.email = label(row.slice(12).replace(/^<|>$/g, ""), 254);
    else if (row.startsWith("author-time ")) {
      const seconds = Number(row.slice(12));
      current.time = Number.isSafeInteger(seconds) && seconds > 0 ? new Date(seconds * 1000).toISOString() : "";
    }
  }
  return lines;
}

/** `<id>+<login>@users.noreply.github.com` and `<login>@users.noreply.github.com` identify a github.com account without a network call. */
export function noreplyLogin(email: string): ResolvedLogin | null {
  const match = NOREPLY.exec(email.trim());
  if (!match) return null;
  return { login: match[2], ...(match[1] ? { avatarUrl: `https://avatars.githubusercontent.com/u/${match[1]}?v=4` } : {}) };
}

async function blame(cache: string, head: string, path: string, bytes: number, signal?: AbortSignal) {
  // line-porcelain repeats every header for every line, so the output limit scales with the file.
  const maxBuffer = Math.min(512 * 1024 * 1024, Math.max(4 * 1024 * 1024, bytes * 80));
  try {
    return parseBlame(await git(["--git-dir", cache, "blame", "--line-porcelain", head, "--", path], { signal, maxBuffer }));
  } catch (error) {
    // A blame that cannot run (limit, timeout, odd history) leaves these rows unattributed; it never fails the sync.
    if (signal?.aborted) throw error;
    return null;
  }
}

/** Attributes events from the audit files at `head`. `files[].id` is the shard id carried by each event's `ref`. */
export async function attributeAudit(cache: string, head: string, files: Array<{ id: string; path: string; bytes: number }>,
  events: AuditEvent[], signal?: AbortSignal): Promise<AuditAttribution> {
  const result: AuditAttribution = { commits: {}, events: {} };
  // A few blames at a time: each is a git process, and one intent often has several audit files.
  const blamed: Array<Map<number, BlameLine> | null> = [];
  for (let start = 0; start < files.length; start += 4) {
    blamed.push(...await Promise.all(files.slice(start, start + 4).map(file => blame(cache, head, file.path, file.bytes, signal))));
  }
  for (const [index, file] of files.entries()) {
    const lines = blamed[index];
    if (!lines) continue;
    for (const event of events) {
      if (event.ref.shard !== file.id) continue;
      const row = lines.get(event.ref.line);
      if (!row || !OID.test(row.sha) || !row.time) continue;
      if (!result.commits[row.sha]) {
        const local = noreplyLogin(row.email);
        result.commits[row.sha] = { name: row.name, email: row.email, time: row.time, ...(local ? { login: local.login, ...(local.avatarUrl ? { avatarUrl: local.avatarUrl } : {}) } : {}) };
      }
      result.events[event.id] = row.sha;
    }
  }
  return result;
}

export interface LoginCache {
  get(email: string): ResolvedLogin | undefined;
  set(email: string, value: Required<ResolvedLogin>): void;
}
export type LoginLookup = (sha: string) => Promise<ResolvedLogin | null>;

/**
 * Fills in GitHub logins for commit authors that noreply addresses did not identify. One lookup per
 * distinct email, at most `limit` per sync. A refused request (missing permission, not found, rate
 * limit, unreachable provider) ends the lookups for this sync and leaves name and email only.
 */
export async function resolveLogins(attributions: Array<AuditAttribution | undefined>, lookup: LoginLookup, cache: LoginCache,
  signal?: AbortSignal, limit = 50) {
  const pending = new Map<string, { sha: string; authors: CommitAuthor[] }>();
  for (const attribution of attributions) for (const [sha, author] of Object.entries(attribution?.commits ?? {})) {
    if (author.login || !author.email) continue;
    const key = author.email.toLowerCase(), cached = cache.get(key);
    if (cached) { author.login = cached.login; if (cached.avatarUrl) author.avatarUrl = cached.avatarUrl; continue; }
    const entry = pending.get(key) ?? { sha, authors: [] };
    entry.authors.push(author); pending.set(key, entry);
  }
  let requests = 0;
  for (const [email, entry] of pending) {
    if (requests++ >= limit) break;
    if (signal?.aborted) throw signal.reason ?? new Error("Aborted.");
    let found: ResolvedLogin | null;
    try { found = await lookup(entry.sha); }
    catch (error) {
      if (signal?.aborted) throw error;
      // 403/404 and the other provider failures are not errors for the sync.
      break;
    }
    if (!found) continue;
    for (const author of entry.authors) { author.login = found.login; if (found.avatarUrl) author.avatarUrl = found.avatarUrl; }
    cache.set(email, { login: found.login, avatarUrl: found.avatarUrl ?? "" });
  }
}

/** The people-facing form of one attributed row. Emails belong to administrators only. */
export interface Actor { name: string; login?: string; avatarUrl?: string; commit: string; time: string; email?: string }
export function actorFor(attribution: AuditAttribution | undefined, eventId: string, admin: boolean): Actor | undefined {
  const sha = attribution?.events[eventId], author = sha ? attribution?.commits[sha] : undefined;
  if (!sha || !author) return undefined;
  return { name: author.name, ...(author.login ? { login: author.login } : {}), ...(author.avatarUrl ? { avatarUrl: author.avatarUrl } : {}),
    commit: sha, time: author.time, ...(admin && author.email ? { email: author.email } : {}) };
}
