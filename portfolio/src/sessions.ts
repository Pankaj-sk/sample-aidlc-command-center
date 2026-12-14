// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
import { randomBytes } from "node:crypto";

export type SessionRecord =
  | { kind: "token"; id: string; tokenSha256: string; expires: number }
  | { kind: "sso"; provider: string; subject: string; name: string; groups: string[]; expires: number }
  | GithubSession;
// The user token lives only in this in-memory record. It is never serialized, logged, or returned by any endpoint.
export interface GithubSession {
  kind: "github"; login: string; id: number; name: string; avatarUrl: string; teams: string[]; token: string;
  organization: string; checkedAt: number;
  /** Project ids of connected repositories the user can read; null until repository access has been checked. */
  repoProjects: string[] | null;
  expires: number;
}
export interface PendingSignIn { provider: string; verifier: string; nonce: string; binding: string; expires: number }

// Sessions are in memory by design: a restart signs everyone out.
export class Sessions {
  private records = new Map<string, SessionRecord>();
  create(record: SessionRecord): string {
    const now = Date.now();
    for (const [key, value] of this.records) if (value.expires < now) this.records.delete(key);
    const id = randomBytes(32).toString("hex");
    this.records.set(id, record);
    return id;
  }
  get(id: string | undefined): SessionRecord | null {
    const record = id ? this.records.get(id) : undefined;
    if (!record) return null;
    if (record.expires < Date.now()) { this.records.delete(id!); return null; }
    return record;
  }
  delete(id: string | undefined) { if (id) this.records.delete(id); }
}

// Sign-in state is single use; the oldest entry is evicted when the store is full.
export class PendingStates {
  private entries = new Map<string, PendingSignIn>();
  constructor(private max = 1000) {}
  put(state: string, value: PendingSignIn) {
    const now = Date.now();
    for (const [key, entry] of this.entries) if (entry.expires < now) this.entries.delete(key);
    while (this.entries.size >= this.max) this.entries.delete(this.entries.keys().next().value!);
    this.entries.set(state, value);
  }
  take(state: string | null): PendingSignIn | null {
    if (!state) return null;
    const entry = this.entries.get(state);
    this.entries.delete(state);
    return entry && entry.expires >= Date.now() ? entry : null;
  }
}
