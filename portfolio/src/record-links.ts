// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
import { posix } from "node:path";
import { actorFor, type Actor } from "./attribution.ts";
import type { CommittedAudit } from "./committed-audits.ts";
import type { AuditEvent } from "./model.ts";
import { linkTarget, providerBranchUrl, providerCommitUrl, providerCompareUrl, providerEvidenceUrl, providerFileUrl,
  providerRepositoryUrl, type LinkTarget } from "./provider-git.ts";
import type { Repository } from "./repositories.ts";
import type { Principal } from "./store.ts";

export interface RecordLinks { line?: string; file?: string; commit?: string; compare?: string }
export interface Decoration { actor?: Actor; links?: RecordLinks }

/**
 * Who did a thing and where it lives on the provider, for one authorized intent.
 * Callers reach this only after the principal passed the project check. Emails
 * are exposed to administrators only, and nothing here feeds an access decision.
 */
export function recordLinks(repository: Repository, source: CommittedAudit, principal: Principal, events: AuditEvent[]) {
  const target: LinkTarget | null = linkTarget(repository), admin = principal.role === "admin";
  const byId = new Map(events.map(event => [event.id, event]));
  const known = new Set(source.files.map(file => file.path)), documents = new Set((source.delivery?.documents ?? []).map(d => d.path));
  const audit = (event: AuditEvent | undefined) => {
    const file = event && source.files.find(f => f.id === event.ref.shard);
    return target && event && file ? providerEvidenceUrl(target, source.head, file.path, event.ref.line) : undefined;
  };
  const file = (path: string, line?: number) => target ? providerFileUrl(target, source.head, path, line) : undefined;
  /** The latest of these events that someone is attributed for, and a link to its audit line. */
  const forEvents = (ids: string[] | undefined): Decoration => {
    const list = [...(ids ?? [])].reverse();
    const actorId = list.find(id => source.attribution?.events[id]);
    const actor = actorId ? actorFor(source.attribution, actorId, admin) : undefined;
    const line = audit(list[0] ? byId.get(list[0]) : undefined);
    return { ...(actor ? { actor } : {}), ...(line ? { links: { line } } : {}) };
  };
  /** Artifact paths in the audit are relative to a workspace or intent, so only a path that is a committed file gets a link. */
  const artifact = (path: string): string | undefined => {
    const space = source.space?.workspace.directory ?? ".";
    const candidates = path.startsWith("aidlc/") || path.startsWith("aidlc-docs/") || path.startsWith(source.directory + "/")
      ? [path, posix.join(space, path)] : [posix.join(source.directory, path), posix.join(space, path), path];
    const matches = [...new Set(candidates)].filter(candidate => known.has(candidate) || documents.has(candidate));
    return matches.length === 1 ? file(matches[0]) : undefined;
  };
  return {
    forEvents, file, artifact, audit,
    commit: (sha: string | undefined) => target && sha ? providerCommitUrl(target, sha) : undefined,
    compare: (base: string, head: string) => target ? providerCompareUrl(target, base, head) : undefined,
    header: target ? { repository: providerRepositoryUrl(target), branch: providerBranchUrl(target, repository.branch) } : null
  };
}
export type IntentLinks = ReturnType<typeof recordLinks>;
