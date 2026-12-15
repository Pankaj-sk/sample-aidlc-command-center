// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
import { posix } from "node:path";
import { parseAudit } from "./audit.ts";
import { sealSnapshot } from "./contract.ts";
import { git, gitBytes } from "./git-reader.ts";
import { ADAPTER, CONTRACT, FAMILIES, MAX_EVENTS, MAX_INPUT_BYTES, type Snapshot } from "./model.ts";
import { AppError, fail, hash, iso, label, now } from "./util.ts";
import { committedTree, readCommittedSpaces, type GitTreeFile, type SpaceContext, type SpaceIntent,
  type CommittedSpace, type SpaceIssue, type IntentIdentity } from "./committed-spaces.ts";
import { readCommittedDelivery, type CommittedDelivery } from "./committed-delivery.ts";
import { checkpointChanges, type DeliveryChanges } from "./delivery.ts";
import { derive } from "./derive.ts";
import { readCommittedLearnings, type CommittedLearnings } from "./committed-learnings.ts";
import { attributeAudit, type AuditAttribution } from "./attribution.ts";

export const AUDIT_READER_VERSION = "committed-audit/10";
const OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const MAX_AUDIT_BYTES = 64 * 1024 * 1024;
export interface AuditRepository { id: string; projectId: string; name: string }
export interface AuditFile { id: string; path: string; oid: string; bytes: number }
export interface AuditPublication { sha: string; at: string; subject: string }
export interface CommittedAudit {
  id: string; directory: string; workspace: string; slug: string;
  head: string; digest: string; publication: AuditPublication;
  files: AuditFile[]; snapshot: Snapshot; retained: boolean;
  space?: SpaceContext | null; nativeIntentId?: string | null; registry?: SpaceIntent | null;
  delivery?: CommittedDelivery; changes?: DeliveryChanges;
  // Who added each audit row, from git blame at `head`. Absent for audits read before reader version 10.
  attribution?: AuditAttribution;
}
export interface AuditIssue { directory: string; code: string; message: string }
export interface RepositoryAudit {
  version: string; head: string; readAt: string; sources: CommittedAudit[]; issues: AuditIssue[];
  spaces?: CommittedSpace[]; spaceIssues?: SpaceIssue[];
  learnings?: CommittedLearnings;
}
interface TreeFile { path: string; oid: string; bytes: number; mode: string }
interface Group { directory: string; workspace: string; slug: string; files: TreeFile[] }

// Discover only known AIDLC record locations, including nested workspaces.
// No checkout, state-file status, working-tree file, or code diff is consulted.
export function auditLocation(path: string): Omit<Group, "files"> | null {
  const native = /^(.*?)aidlc\/spaces\/([^/]+)\/intents\/([^/]+)\/(?:audit\/[^/]+\.(?:md|markdown)|audit\.(?:md|markdown))$/i.exec(path);
  if (native && (!native[1] || native[1].endsWith("/"))) return {
    directory: `${native[1]}aidlc/spaces/${native[2]}/intents/${native[3]}`,
    workspace: native[1] ? `${native[1]}${native[2]}` : native[2], slug: native[3]
  };
  const legacy = /^(?:(.*\/)?(aidlc-docs|\.aidlc)\/)?(?:audit\/[^/]+\.(?:md|markdown)|audit\.(?:md|markdown))$/i.exec(path);
  if (!legacy) return null;
  const directory = legacy[2] ? (legacy[1] ?? "") + legacy[2] : ".";
  return { directory, workspace: (legacy[1] ?? "").replace(/\/$/, "") || "default", slug: legacy[2] ?? "repository-workflow" };
}

export function intentTitle(slug: string): string {
  return label(slug.replace(/^\d{6,8}-/, "").replace(/[-_]+/g, " ").replace(/(^|\s)\S/g, s => s.toUpperCase()), 180) || "Untitled intent";
}

function inventory(tree: GitTreeFile[]): Group[] {
  const groups = new Map<string, Group>();
  let count = 0, total = 0;
  for (const file of tree) {
    const location = auditLocation(file.path);
    if (!location) continue;
    if (!OID.test(file.oid) || file.type !== "blob" || !Number.isSafeInteger(file.bytes) || file.bytes < 0)
      fail("invalid_audit_tree", "The committed audit file inventory is unreadable.");
    count++; total += file.bytes;
    if (count > 1000 || total > MAX_AUDIT_BYTES || file.bytes > MAX_INPUT_BYTES) {
      fail("audit_limit", "Audit input exceeds 1,000 files, 32 MiB per file, or 64 MiB per repository. The previous view is retained.");
    }
    const group = groups.get(location.directory) ?? { ...location, files: [] };
    group.files.push(file); groups.set(location.directory, group);
  }
  return [...groups.values()].sort((a, b) => a.directory.localeCompare(b.directory));
}

async function publication(cache: string, head: string, group: Group, signal?: AbortSignal): Promise<AuditPublication> {
  // First-parent history records when the audit arrived on the tracked branch,
  // including a merge. Unrelated code commits cannot refresh this timestamp.
  const prefix = group.directory === "." ? "" : group.directory + "/";
  const globPrefix = prefix.replace(/[\\*?[\]]/g, "\\$&");
  const paths = [...group.files.map(f => `:(literal)${f.path}`),
    `:(glob)${globPrefix}audit/*.md`, `:(glob)${globPrefix}audit/*.markdown`,
    `:(literal)${prefix}audit.md`, `:(literal)${prefix}audit.markdown`];
  const text = await git(["--git-dir", cache, "log", "--first-parent", "-1",
    "--format=%H%x00%cI%x00%s", head, "--", ...paths], { signal, maxBuffer: 256 * 1024 });
  const [sha, timestamp, ...subject] = text.trimEnd().split("\0"), at = iso(timestamp);
  if (!OID.test(sha ?? "") || !at) fail("missing_audit_commit", "No usable commit date was found for these audit files.");
  return { sha, at, subject: label(subject.join(" "), 500) };
}

export async function readCommittedAudits(cache: string, repository: AuditRepository, head: string,
  previous: RepositoryAudit | null = null, signal?: AbortSignal, identities: IntentIdentity[] = []): Promise<RepositoryAudit> {
  if (!OID.test(head)) fail("invalid_commit", "Invalid committed audit reference.");
  const result: RepositoryAudit = { version: AUDIT_READER_VERSION, head, readAt: now(), sources: [], issues: [] };
  const tree = await committedTree(cache, head, signal), groups = inventory(tree);
  const discovered = await readCommittedSpaces(cache, repository, head, tree, previous?.sources, identities, signal);
  result.spaces = discovered.spaces; result.spaceIssues = discovered.issues;
  for (const group of groups) {
    const space = discovered.spaces.find(s => s.intents.some(i => i.directory === group.directory));
    const entry = space?.intents.find(i => i.directory === group.directory);
    const context: SpaceContext | null = space ? { id: space.id, name: space.name, directory: space.directory, workspace: space.workspace } : null;
    const id = entry?.id ?? hash(repository.id + "\0" + group.directory);
    const workspace = context?.workspace.name ?? group.workspace;
    try {
      if (group.files.some(f => !["100644", "100755"].includes(f.mode))) fail("audit_symlink", "Audit paths must be regular committed files. Symbolic links are not followed.");
      const published = await publication(cache, head, group, signal);
      const snapshot: Snapshot = {
        schema: CONTRACT, project: { id: repository.projectId, name: repository.name },
        intent: { id, title: group.slug === "aidlc-docs" || group.slug === ".aidlc" || group.directory === "." ? repository.name : intentTitle(group.slug) },
        source: { id, adapter: ADAPTER, version: AUDIT_READER_VERSION, label: label(repository.name + " · " + (context?.name ?? workspace)) },
        // Measurements stop at the publication checkpoint, never at page refresh.
        capturedAt: published.at, files: [], events: [], plans: [],
        coverage: Object.fromEntries(FAMILIES.map(f => [f, "not_recorded"])) as Snapshot["coverage"], findings: [], measurements: []
      };
      const files: AuditFile[] = [];
      for (const file of group.files) {
        const bytes = await gitBytes(["--git-dir", cache, "cat-file", "blob", file.oid], { signal, maxBuffer: file.bytes + 1024 });
        if (bytes.length !== file.bytes) fail("invalid_audit_blob", "A committed audit blob did not match its file inventory.");
        const shard = hash(posix.relative(group.directory, file.path));
        let text: string;
        try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
        catch { fail("audit_encoding", "The committed audit is not valid UTF-8."); }
        const parsed = parseAudit(text, shard, id);
        snapshot.events.push(...parsed.events); snapshot.findings.push(...parsed.findings);
        snapshot.files.push({ id: shard, sha256: hash(bytes), bytes: bytes.length, complete: parsed.complete });
        files.push({ id: shard, path: file.path, oid: file.oid, bytes: file.bytes });
        if (snapshot.events.length > MAX_EVENTS) fail("too_many_events", `An intent supports at most ${MAX_EVENTS} audit events.`);
      }
      if (!snapshot.events.length) fail("no_audit_events", "No complete native AIDLC audit records were found. Check the audit format and commit complete records.");
      snapshot.coverage.events = snapshot.files.every(f => f.complete) ? "available" : "partial";
      // Blame runs while the delivery documents are read. Identical audit blobs have identical line history,
      // so an audit whose files are unchanged keeps its earlier attribution (and the logins already resolved).
      const prior = previous?.sources.find(s => s.id === id);
      const unchanged = !!prior?.attribution && prior.files.length === files.length &&
        files.every(file => prior.files.some(old => old.id === file.id && old.oid === file.oid));
      const attributing = unchanged ? Promise.resolve(prior!.attribution!) : attributeAudit(cache, head, files, snapshot.events, signal);
      attributing.catch(() => {}); // surfaced where it is awaited below
      const delivery = await readCommittedDelivery(cache, head, group.directory, context?.workspace.directory ?? ".",
        tree, snapshot.events, signal);
      if (delivery.unitPlan) snapshot.plans.push(delivery.unitPlan.plan);
      if (snapshot.plans.length) snapshot.coverage.plans = "available";
      sealSnapshot(snapshot);
      const digest = hash(JSON.stringify({ files: snapshot.files, publication: published, registry: entry, space: context,
        delivery: { documents: delivery.documents, publication: delivery.publication } }));
      const attribution = await attributing;
      const source: CommittedAudit = {
        id, directory: group.directory, workspace, slug: group.slug, space: context,
        nativeIntentId: entry?.nativeId ?? null, registry: entry?.registered ? entry : null,
        head, digest, publication: published, files, snapshot, retained: false, delivery, attribution
      };
      source.changes = checkpointChanges(source, derive(snapshot).at(-1)!, prior);
      result.sources.push(source);
    } catch (error) {
      if (signal?.aborted) throw error;
      // Transport/read errors fail the sync; format errors isolate one intent.
      if (!(error instanceof AppError)) throw error;
      result.issues.push({ directory: group.directory, code: error.code, message: error.message });
      const prior = previous?.sources.find(s => s.id === id);
      if (prior) result.sources.push({ ...prior, retained: true });
    }
  }
  result.learnings = await readCommittedLearnings(cache, repository, head, tree, discovered.spaces, signal);
  return result;
}
