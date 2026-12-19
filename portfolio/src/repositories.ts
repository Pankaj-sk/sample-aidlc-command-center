// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { basename, join } from "node:path";
import { fetchHistory, gitError, normalizeLocation, resolveBranch } from "./git-reader.ts";
import { AUDIT_READER_VERSION, readCommittedAudits, type RepositoryAudit } from "./committed-audits.ts";
import { currentIntents, intentSummary, leadershipOverview, sessionRows } from "./leadership.ts";
import { InitiativeStore } from "./initiatives.ts";
import { derive } from "./derive.ts";
import { canRead, type Principal } from "./store.ts";
import type { CiSummary, ProviderRepositoryRef, PullRequest } from "./provider-adapters.ts";

/** What the last pull request read found. `permission_needed` means the connection cannot read pull requests, which never fails a sync. */
export interface PullRequestState {
  state: "ok" | "permission_needed" | "unsupported" | "error";
  message: string; fetchedAt: string; pullRequests: PullRequest[];
  /** CI for the default-branch head, and whether reading checks was allowed. */
  headCi?: CiSummary | null; ciNote?: string;
}
const PULL_REQUEST_REFRESH_MS = 5 * 60 * 1000;
import { linkTarget, providerBranchUrl, providerEvidenceUrl, providerGitAccess, providerRepositoryUrl } from "./provider-git.ts";
import { ProviderAdapters } from "./provider-adapters.ts";
import { credentialsFor } from "./provider-auth.ts";
import { resolveLogins, type LoginCache, type LoginLookup } from "./attribution.ts";
import { recordLinks, type RecordLinks } from "./record-links.ts";
import { attentionFiles } from "./attention-files.ts";
import { deliveryProgress, deliveryMilestones } from "./delivery.ts";
import { sourceSpace, sourceWorkspace, type IntentIdentity } from "./committed-spaces.ts";
import { intentCatalogue, spaceInventory, spaceSummaries } from "./spaces.ts";
import { workspaceInventory, workspaceSummaries } from "./workspaces.ts";
import { learningRow, portfolioLearnings, type LearningFilters } from "./learnings.ts";
import { COACHING_SIGNALS, coachingReport } from "./coaching.ts";
import { fail, label, now, uid } from "./util.ts";

export interface Repository {
  id: string; projectId: string; name: string; location: string; kind: "local" | "remote"; branch: string;
  intervalSeconds: number; historyLimit: number; enabled: boolean; demo: boolean; createdAt: string;
  github?: { organization: string; name: string };
  provider?: ProviderRepositoryRef;
}
export interface RepositoryStatus {
  state: "pending" | "syncing" | "ready" | "error";
  head: string | null; lastAttempt: string | null; lastSynced: string | null; error: string | null;
  totalCommits: number; analyzedCommits: number; truncated: boolean; shallow: boolean;
  historyRewritten: boolean; historyRewrittenAt: string | null; newCommits: number; processed: number; toProcess: number;
  auditsRead: number; auditFiles: number;
}
export interface RepositoryRecord { repository: Repository; status: RepositoryStatus; audit: RepositoryAudit | null }
const initialStatus = (): RepositoryStatus => ({ state: "pending", head: null, lastAttempt: null, lastSynced: null, error: null,
  totalCommits: 0, analyzedCommits: 0, truncated: false, shallow: false, historyRewritten: false, historyRewrittenAt: null,
  newCommits: 0, processed: 0, toProcess: 0, auditsRead: 0, auditFiles: 0 });

/** The repository and tracked-branch pages on the provider, for the repository header. */
function repositoryLinks(repository: Repository) {
  const target = linkTarget(repository);
  return target ? { repository: providerRepositoryUrl(target), branch: providerBranchUrl(target, repository.branch) } : null;
}

export class RepositoryStore {
  db: Database;
  readonly groups: InitiativeStore;
  constructor(public data: string) {
    mkdirSync(data, { recursive: true, mode: 0o700 });
    this.db = new Database(join(data, "repository-progress.sqlite"), { create: true, strict: true });
    this.db.exec(`
      PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS repositories (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL, config_json TEXT NOT NULL,
        status_json TEXT NOT NULL, projection_json TEXT NOT NULL, inference_version TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS progress_metadata (key TEXT PRIMARY KEY,value TEXT NOT NULL);
      INSERT OR IGNORE INTO progress_metadata VALUES ('publication','0'),('published_at','');
      CREATE TABLE IF NOT EXISTS repository_audit_views (
        repository_id TEXT PRIMARY KEY REFERENCES repositories(id), payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS repository_audit_snapshots (
        repository_id TEXT NOT NULL REFERENCES repositories(id), source_id TEXT NOT NULL,
        digest TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(repository_id,source_id,digest));
      CREATE TABLE IF NOT EXISTS repository_intent_identities (
        repository_id TEXT NOT NULL REFERENCES repositories(id), workspace_id TEXT NOT NULL,
        native_id TEXT NOT NULL, intent_id TEXT NOT NULL,
        PRIMARY KEY(repository_id,workspace_id,native_id));
      CREATE TABLE IF NOT EXISTS repository_actor_logins (
        repository_id TEXT NOT NULL REFERENCES repositories(id), email TEXT NOT NULL,
        login TEXT NOT NULL, avatar_url TEXT NOT NULL, PRIMARY KEY(repository_id,email));
      CREATE TABLE IF NOT EXISTS repository_pull_requests (
        repository_id TEXT PRIMARY KEY REFERENCES repositories(id), state TEXT NOT NULL,
        message TEXT NOT NULL, fetched_at TEXT NOT NULL, payload TEXT NOT NULL);
    `);
    this.groups = new InitiativeStore(this.db, () => this.all());
  }
  private decode(row: any): RepositoryRecord {
    const audit = this.db.query("SELECT payload FROM repository_audit_views WHERE repository_id=?").get(row.id) as { payload: string } | null;
    return { repository: JSON.parse(row.config_json), status: { ...initialStatus(), ...JSON.parse(row.status_json) },
      audit: audit ? JSON.parse(audit.payload) : null };
  }
  all(): RepositoryRecord[] { return this.db.query("SELECT * FROM repositories ORDER BY id").all().map(row => this.decode(row)); }
  get(id: string): RepositoryRecord {
    const row = this.db.query("SELECT * FROM repositories WHERE id=?").get(id);
    if (!row) fail("not_found", "Repository not found.", 404);
    return this.decode(row);
  }
  visible(principal: Principal) { return this.all().filter(r => canRead(principal, r.repository.projectId)); }
  authorize(id: string, principal: Principal) {
    const record = this.get(id);
    if (!canRead(principal, record.repository.projectId)) fail("not_found", "Repository not found.", 404);
    return record;
  }
  add(repository: Repository) {
    this.db.query("INSERT INTO repositories VALUES (?,?,?,?,?,?)")
      .run(repository.id, repository.projectId, JSON.stringify(repository), JSON.stringify(initialStatus()), "[]", "");
  }
  attachProvider(id: string, provider: ProviderRepositoryRef) {
    const { repository } = this.get(id);
    repository.provider = provider;
    delete repository.github;
    this.db.query("UPDATE repositories SET config_json=? WHERE id=?").run(JSON.stringify(repository), id);
    return this.get(id);
  }
  updateSettings(id: string, settings: { enabled?: unknown; intervalSeconds?: unknown }) {
    const { repository } = this.get(id);
    if (settings.enabled !== undefined) {
      if (typeof settings.enabled !== "boolean") fail("invalid_setting", "Enabled must be true or false.");
      repository.enabled = settings.enabled;
    }
    if (settings.intervalSeconds !== undefined) {
      const n = Number(settings.intervalSeconds);
      if (!Number.isInteger(n) || n < 15 || n > 3600) fail("invalid_interval", "Choose a sync interval between 15 and 3,600 seconds.");
      repository.intervalSeconds = n;
    }
    this.db.query("UPDATE repositories SET config_json=? WHERE id=?").run(JSON.stringify(repository), id);
    return this.get(id);
  }
  status(id: string, update: Partial<RepositoryStatus>) {
    const status = { ...this.get(id).status, ...update };
    this.db.query("UPDATE repositories SET status_json=? WHERE id=?").run(JSON.stringify(status), id);
    return status;
  }
  publish(id: string, audit: RepositoryAudit, update: Partial<RepositoryStatus>) {
    const status = { ...this.get(id).status, ...update, state: "ready" as const, error: null, lastSynced: now(),
      auditsRead: audit.sources.filter(s => !s.retained).length, auditFiles: audit.sources.reduce((n, s) => n + s.files.length, 0) };
    this.db.transaction(() => {
      const bind = this.db.query("INSERT OR IGNORE INTO repository_intent_identities VALUES (?,?,?,?)");
      for (const space of audit.spaces ?? []) for (const intent of space.intents) {
        if (intent.registered && intent.nativeId) bind.run(id, space.workspace.id, intent.nativeId, intent.id);
      }
      this.db.query(`INSERT INTO repository_audit_views VALUES (?,?)
        ON CONFLICT(repository_id) DO UPDATE SET payload=excluded.payload`).run(id, JSON.stringify(audit));
      const insert = this.db.query("INSERT OR IGNORE INTO repository_audit_snapshots VALUES (?,?,?,?)");
      for (const source of audit.sources) insert.run(id, source.id, source.digest, JSON.stringify(source));
      this.db.query("UPDATE repositories SET status_json=? WHERE id=?").run(JSON.stringify(status), id);
      this.db.exec("UPDATE progress_metadata SET value=CAST(value AS INTEGER)+1 WHERE key='publication'");
      this.db.query("UPDATE progress_metadata SET value=? WHERE key='published_at'").run(now());
    })();
  }
  /** GitHub logins already resolved for commit-author emails, so each email costs one provider request per repository. */
  loginCache(repositoryId: string): LoginCache {
    return {
      get: email => {
        const row = this.db.query("SELECT login,avatar_url FROM repository_actor_logins WHERE repository_id=? AND email=?")
          .get(repositoryId, email) as { login: string; avatar_url: string } | null;
        return row ? { login: row.login, ...(row.avatar_url ? { avatarUrl: row.avatar_url } : {}) } : undefined;
      },
      set: (email, value) => { this.db.query("INSERT OR REPLACE INTO repository_actor_logins VALUES (?,?,?,?)").run(repositoryId, email, value.login, value.avatarUrl); }
    };
  }
  /** Open pull requests last read for a repository, kept apart from the default-branch audit view. */
  pullRequestState(repositoryId: string): PullRequestState | null {
    const row = this.db.query("SELECT state,message,fetched_at,payload FROM repository_pull_requests WHERE repository_id=?")
      .get(repositoryId) as { state: PullRequestState["state"]; message: string; fetched_at: string; payload: string } | null;
    if (!row) return null;
    // Earlier rows stored a bare array of pull requests; newer rows also carry the default-branch CI.
    const body = JSON.parse(row.payload);
    const extra: { pullRequests: PullRequest[]; headCi?: CiSummary | null; ciNote?: string } =
      Array.isArray(body) ? { pullRequests: body } : body;
    return { state: row.state, message: row.message, fetchedAt: row.fetched_at, pullRequests: extra.pullRequests ?? [],
      ...(extra.headCi !== undefined ? { headCi: extra.headCi } : {}), ...(extra.ciNote ? { ciNote: extra.ciNote } : {}) };
  }
  savePullRequests(repositoryId: string, value: PullRequestState) {
    this.db.query("INSERT OR REPLACE INTO repository_pull_requests VALUES (?,?,?,?,?)")
      .run(repositoryId, value.state, value.message, value.fetchedAt,
        JSON.stringify({ pullRequests: value.pullRequests, headCi: value.headCi ?? null, ciNote: value.ciNote ?? "" }));
  }
  publication() {
    return { id: Number((this.db.query("SELECT value FROM progress_metadata WHERE key='publication'").get() as any).value),
      at: (this.db.query("SELECT value FROM progress_metadata WHERE key='published_at'").get() as any).value || null };
  }
  intentIdentities(repositoryId: string): IntentIdentity[] {
    return (this.db.query("SELECT workspace_id,native_id,intent_id FROM repository_intent_identities WHERE repository_id=?")
      .all(repositoryId) as Array<{ workspace_id: string; native_id: string; intent_id: string }>)
      .map(row => ({ workspaceId: row.workspace_id, nativeId: row.native_id, intentId: row.intent_id }));
  }
  summary(record: RepositoryRecord, principal: Principal) {
    const { repository: r, status, audit } = record;
    return { id: r.id, projectId: r.projectId, name: r.name, kind: r.kind, branch: r.branch, enabled: r.enabled,
      historyLimit: r.historyLimit, intervalSeconds: r.intervalSeconds, demo: r.demo, createdAt: r.createdAt, status,
      github: r.github ?? null, provider: r.provider ?? null, links: repositoryLinks(r),
      intentCount: audit?.sources.length ?? 0, initiativeCount: audit?.sources.length ?? 0,
      auditIssues: audit?.issues ?? [], readerVersion: audit?.version ?? null,
      spaceCount: spaceSummaries([record]).length, spaceIssues: audit?.spaceIssues ?? [],
      workspaceCount: workspaceSummaries([record]).length,
      registeredIntents: (audit?.spaces ?? []).reduce((n, s) => n + s.intents.filter(i => i.registered).length, 0),
      ...(principal.role === "admin" ? { location: r.location } : {}) };
  }
  list(principal: Principal) { return { repositories: this.visible(principal).map(r => this.summary(r, principal)), publication: this.publication() }; }
  learnings(principal: Principal, filters: LearningFilters = {}) {
    return { ...portfolioLearnings(this.visible(principal), this.groups.list(principal).initiatives, filters),
      publication: this.publication() };
  }
  learning(id: string, principal: Principal) {
    for (const record of this.visible(principal)) {
      const entry = record.audit?.learnings?.entries.find(entry => entry.id === id);
      if (entry) return learningRow(record, entry, this.groups.list(principal).initiatives);
    }
    fail("not_found", "Learning not found.", 404);
  }
  learningFile(id: string, checkpoint: string | null, principal: Principal) {
    const entry = this.learning(id, principal);
    if (checkpoint !== entry.source.commit)
      fail("checkpoint_changed", "Committed memory has changed. Refresh Learnings and reopen this source.", 409);
    return { id: entry.id, repositoryId: entry.repository.id, commit: entry.source.commit,
      kind: "artifact" as const, path: entry.source.path, line: entry.source.line,
      candidates: [entry.source.path], evidence: [] };
  }
  overview(principal: Principal, filters: Parameters<typeof leadershipOverview>[1] & { initiative?: string } = {}) {
    const visible = this.visible(principal);
    const group = filters.initiative ? this.groups.detail(filters.initiative, principal) : null;
    const spaces = spaceSummaries(visible), selectedSpace = filters.space ? spaces.find(s => s.id === filters.space) : null;
    if (filters.space && !selectedSpace) fail("not_found", "Space not found.", 404);
    const workspaces = workspaceSummaries(visible), selectedWorkspace = filters.workspace ? workspaces.find(w => w.id === filters.workspace) : null;
    if (filters.workspace && !selectedWorkspace) fail("not_found", "Workspace not found.", 404);
    const records = visible.filter(r => (!selectedSpace || r.repository.id === selectedSpace.repositoryId) &&
      (!selectedWorkspace || r.repository.id === selectedWorkspace.repositoryId));
    const overview = leadershipOverview(records, { ...filters, ...(group ? {
      intentIds: group.intents.map(i => i.intentId), repositoryIds: group.repositories.map(r => r.id)
    } : {}) });
    const selectedInventory = spaceInventory(records).filter(s => overview.scope.repositoryIds.includes(s.repositoryId) &&
      (!filters.workspace || s.workspace.id === filters.workspace) &&
      (!filters.space || s.id === filters.space) && (!group || s.intents.some(i => group.intents.some(m => m.intentId === i.intentId))));
    const selectedWorkspaces = workspaceInventory(records).filter(w => overview.scope.repositoryIds.includes(w.repositoryId) &&
      (!filters.workspace || w.id === filters.workspace) && (!selectedSpace || w.id === selectedSpace.workspace.id) &&
      (!group || w.intents.some(i => group.intents.some(m => m.intentId === i.intentId))));
    const pending = selectedInventory.flatMap(s => s.intents.filter(i => !i.checkpoint &&
      (!group || group.intents.some(m => m.intentId === i.intentId))));
    return { ...overview, scope: { ...overview.scope, initiative: group?.id ?? null,
      spaceIds: selectedInventory.map(s => s.id), workspaceIds: selectedWorkspaces.map(w => w.id) },
      spaces, selectedSpace, workspaces, selectedWorkspace,
      summary: { ...overview.summary, spaces: selectedInventory.length, workspaces: selectedWorkspaces.length, awaitingAudit: pending.length },
      selectedInitiative: group ? { id: group.id, name: group.name, summary: group.summary } : null,
      initiativeGroups: this.groups.list(principal).initiatives.map(g => ({ id: g.id, name: g.name, intentIds: g.intentIds })),
      publication: this.publication(),
      repositories: visible.map(r => this.summary(r, principal)) };
  }
  // Open pull requests for the repositories this principal may read, with their AI-DLC changes.
  pullRequests(principal: Principal) {
    const repositories = [];
    for (const record of this.visible(principal)) {
      const found = this.pullRequestState(record.repository.id);
      if (!found && record.repository.provider?.provider !== "github") continue;
      repositories.push({ repository: { id: record.repository.id, name: record.repository.name, url: record.repository.provider?.webUrl ?? null },
        state: found?.state ?? "pending", message: found?.message ?? "", fetchedAt: found?.fetchedAt ?? null,
        headCi: found?.headCi ?? null, ciNote: found?.ciNote ?? "",
        pullRequests: (found?.pullRequests ?? []).map(({ headSha: _sha, ...pr }) => pr) });
    }
    return { repositories, total: repositories.reduce((n, r) => n + r.pullRequests.length, 0) };
  }
  // Interview coaching evidence for every intent this principal may read.
  coaching(principal: Principal, filters: { repository?: string; q?: string } = {}) {
    const q = filters.q?.trim().toLowerCase();
    const intents = [];
    for (const record of this.visible(principal)) {
      if (filters.repository && record.repository.id !== filters.repository) continue;
      for (const source of record.audit?.sources ?? []) {
        const report = coachingReport(source.snapshot);
        if (q && !`${report.intent.title} ${record.repository.name}`.toLowerCase().includes(q)) continue;
        intents.push({ id: source.id, repository: { id: record.repository.id, name: record.repository.name }, ...report,
          intent: { id: source.id, title: report.intent.title } });
      }
    }
    intents.sort((a, b) => b.totalEvidence - a.totalEvidence);
    return { signals: COACHING_SIGNALS, intents };
  }
  intent(id: string, principal: Principal, workflow?: string) {
    for (const record of this.visible(principal)) {
      for (const source of record.audit?.sources ?? []) {
        const runs = derive(source.snapshot);
        const run = source.id === id ? (workflow ? runs.find(r => r.id === workflow) : runs.at(-1)) : runs.find(r => r.id === id);
        if (!run) continue;
        const { github, provider } = record.repository;
        const summary = intentSummary(record, source, run);
        const delivery = deliveryProgress(source, run);
        // Who did what and where it lives on the provider. Reached only for repositories this principal may read.
        const links = recordLinks(record.repository, source, principal, run.events);
        const withEvents = <T extends { evidence: string[] }>(row: T, extra: RecordLinks = {}) => {
          const found = links.forEvents(row.evidence), merged = { ...found.links, ...extra };
          return { ...row, ...(found.actor ? { actor: found.actor } : {}),
            ...(Object.values(merged).some(Boolean) ? { links: merged } : {}) };
        };
        const withFile = <T extends { path: string; line?: number }>(row: T) => {
          const file = links.file(row.path, row.line);
          return file ? { ...row, links: { file } } : row;
        };
        const changes = summary.changes;
        return { ...summary,
          publication: { ...summary.publication, ...(links.commit(summary.publication.sha) ? { links: { commit: links.commit(summary.publication.sha) } } : {}) },
          changes: changes ? { ...changes, events: changes.events.map(event => withEvents(event)),
            links: { commit: links.commit(changes.commit), compare: changes.from ? links.compare(changes.from.commit, changes.commit) : undefined } } : changes,
          links: { ...links.header, commit: links.commit(source.head) },
          attention: summary.attention.map(item => ({ ...item, files: attentionFiles(record.repository.id, source, item, run.events)
            .map(({ candidates: _candidates, ...file }) => withFile(file)) })),
          repository: this.summary(record, principal),
          run: { ...run, stages: run.stages.map(stage => withEvents(stage)), gates: run.gates.map(gate => withEvents(gate)),
            artifacts: run.artifacts.map(artifact => withEvents(artifact, { file: links.artifact(artifact.path) })) },
          deliveryDetail: { ...delivery, milestones: deliveryMilestones(run).slice(-100).map(event => withEvents(event)),
            questions: delivery.questions.map(question => withEvents(question, { file: links.file(question.path, question.line) })),
            openQuestions: delivery.openQuestions.map(question => withEvents(question, { file: links.file(question.path, question.line) })),
            files: attentionFiles(record.repository.id, source, {
              evidence: run.events.map(event => event.id), sourceFiles: delivery.documents
            }, run.events).map(({ candidates: _candidates, ...file }) => withFile(file)) },
          initiatives: this.groups.list(principal).initiatives.filter(g => g.intentIds.includes(source.id))
            .map(g => ({ id: g.id, name: g.name })),
          files: source.files.map(file => withFile(file)), sessions: sessionRows(run, source),
          history: runs.filter(r => r.id !== run.id).map(r => intentSummary(record, source, r)),
          evidence: run.events.map(event => {
            const path = source.files.find(f => f.id === event.ref.shard)!.path;
            const found = links.forEvents([event.id]);
            return { ...event, path, commit: source.head,
              url: provider ? providerEvidenceUrl(provider, source.head, path, event.ref.line) :
                github ? `https://github.com/${encodeURIComponent(github.organization)}/${encodeURIComponent(github.name)}/blob/${source.head}/${path.split("/").map(encodeURIComponent).join("/")}#L${event.ref.line}` : null,
              ...(found.actor ? { actor: found.actor } : {}),
              ...(found.links ? { links: { ...found.links, commit: links.commit(source.attribution?.events[event.id]) } } : {}) };
          }) };
      }
    }
    fail("not_found", "Intent not found in the current committed audit view.", 404);
  }
  attentionFile(intentId: string, fileId: string, checkpoint: string | null, principal: Principal, workflow?: string) {
    for (const record of this.visible(principal)) for (const source of record.audit?.sources ?? []) {
      const runs = derive(source.snapshot);
      const run = source.id === intentId ? (workflow ? runs.find(r => r.id === workflow) : runs.at(-1)) : runs.find(r => r.id === intentId);
      if (!run) continue;
      if (checkpoint !== source.head) fail("checkpoint_changed", "This intent has a newer checkpoint. Close and reopen its attention details to read the current files.", 409);
      const attention = intentSummary(record, source, run).attention;
      const file = attention.flatMap(item => attentionFiles(record.repository.id, source, item, run.events)).find(f => f.id === fileId);
      if (!file) break;
      return file;
    }
    fail("not_found", "File not found in this intent's open attention items.", 404);
  }
  intentFile(intentId: string, fileId: string, checkpoint: string | null, principal: Principal, workflow?: string) {
    for (const record of this.visible(principal)) for (const source of record.audit?.sources ?? []) {
      const runs = derive(source.snapshot);
      const run = source.id === intentId ? (workflow ? runs.find(run => run.id === workflow) : runs.at(-1)) : runs.find(run => run.id === intentId);
      if (!run) continue;
      if (checkpoint !== source.head) fail("checkpoint_changed", "This intent has a newer checkpoint. Refresh its details to read the current file.", 409);
      const delivery = deliveryProgress(source, run);
      const file = attentionFiles(record.repository.id, source, { evidence: run.events.map(event => event.id),
        sourceFiles: delivery.documents }, run.events).find(file => file.id === fileId);
      if (file) return file;
      break;
    }
    fail("not_found", "File not found in this intent's committed evidence.", 404);
  }
  intents(principal: Principal, repository?: string, initiative?: string, space?: string, usageWindow?: import("./usage.ts").TokenWindow, workspace?: string) {
    if (space) this.space(space, principal);
    if (workspace) this.workspace(workspace, principal);
    const group = initiative ? this.groups.detail(initiative, principal) : null;
    return currentIntents(this.visible(principal).filter(r => !repository || r.repository.id === repository), Date.now(), usageWindow)
      .filter(i => (!group || group.intents.some(m => m.intentId === i.intentId)) &&
        (!space || i.spaceId === space) && (!workspace || i.workspaceId === workspace));
  }
  workspaces(principal: Principal, filters: { repository?: string; q?: string } = {}) {
    const records = this.visible(principal), q = (filters.q ?? "").trim().toLowerCase().slice(0, 200);
    return { workspaces: workspaceSummaries(records).filter(w => (!filters.repository || w.repositoryId === filters.repository) &&
      (!q || [w.name, w.directory, w.repositoryName, ...w.spaces.map(s => s.name)].some(value => value.toLowerCase().includes(q)))),
      repositories: records.map(r => this.summary(r, principal)), publication: this.publication() };
  }
  workspace(id: string, principal: Principal) {
    const workspace = workspaceInventory(this.visible(principal)).find(w => w.id === id);
    if (!workspace) fail("not_found", "Workspace not found.", 404);
    return { ...workspace, publication: this.publication() };
  }
  spaces(principal: Principal, filters: { repository?: string; q?: string } = {}) {
    const records = this.visible(principal), q = (filters.q ?? "").trim().toLowerCase().slice(0, 200);
    return { spaces: spaceSummaries(records).filter(s => (!filters.repository || s.repositoryId === filters.repository) &&
      (!q || [s.name, s.workspace.name, s.repositoryName].some(value => value.toLowerCase().includes(q)))),
      repositories: records.map(r => this.summary(r, principal)), publication: this.publication() };
  }
  space(id: string, principal: Principal) {
    const space = spaceInventory(this.visible(principal)).find(s => s.id === id);
    if (!space) fail("not_found", "Space not found.", 404);
    return { ...space, publication: this.publication() };
  }
  catalogue(principal: Principal, filters: { page?: unknown } = {}) {
    const records = this.visible(principal), rows = intentCatalogue(records);
    const page = Math.max(1, Math.min(100_000, Math.trunc(Number(filters.page)) || 1)), limit = 100;
    return { intents: rows.slice((page - 1) * limit, page * limit), total: rows.length, page, limit,
      spaces: spaceSummaries(records), workspaces: workspaceSummaries(records),
      repositories: records.map(r => this.summary(r, principal)), publication: this.publication() };
  }
  /** @deprecated Compatibility for clients of the old intent-as-initiative API. */
  initiative(id: string, principal: Principal) { return this.intent(id, principal); }
  initiatives(principal: Principal, repository?: string) { return this.intents(principal, repository); }
  sessions(principal: Principal, filters: { repository?: string; q?: string; page?: unknown; space?: string; workspace?: string } = {}) {
    const visible = this.visible(principal), query = (filters.q ?? "").slice(0, 200).toLowerCase();
    if (filters.space && !spaceSummaries(visible).some(s => s.id === filters.space)) fail("not_found", "Space not found.", 404);
    if (filters.workspace && !workspaceSummaries(visible).some(w => w.id === filters.workspace)) fail("not_found", "Workspace not found.", 404);
    const rows = visible.filter(r => !filters.repository || r.repository.id === filters.repository).flatMap(record =>
      (record.audit?.sources ?? []).flatMap(source => {
        const space = sourceSpace(record.repository, source);
        const workspaceContext = sourceWorkspace(record.repository, source);
        if (filters.space && space?.id !== filters.space) return [];
        if (filters.workspace && workspaceContext.id !== filters.workspace) return [];
        const run = derive(source.snapshot).at(-1);
        if (!run) return [];
        return sessionRows(run, source).map(s => ({ ...s, intentId: source.id, workflowId: run.id, initiativeId: run.id, title: run.title,
          repositoryId: record.repository.id, repositoryName: record.repository.name, space, workspaceContext,
          workspaceId: workspaceContext.id, workspace: workspaceContext.name, demo: record.repository.demo,
          retained: source.retained, sourceUnavailable: record.status.state === "error" }));
      })).filter(s => !query || [s.title, s.name, s.repositoryName, s.workspace, s.stage].some(v => v?.toLowerCase().includes(query)))
      .sort((a, b) => (b.lastEventAt ?? "").localeCompare(a.lastEventAt ?? "") || a.id.localeCompare(b.id));
    const page = Math.max(1, Math.min(100_000, Math.trunc(Number(filters.page)) || 1)), limit = 30;
    return { sessions: rows.slice((page - 1) * limit, page * limit), total: rows.length, page, limit,
      spaces: spaceSummaries(visible), workspaces: workspaceSummaries(visible),
      repositories: visible.map(r => this.summary(r, principal)), publication: this.publication() };
  }
  close() { this.db.close(); }
}

export class RepositoryService {
  readonly store: RepositoryStore;
  private jobs = new Map<string, Promise<RepositoryRecord>>();
  private controllers = new Set<AbortController>();
  private stopped = false;
  private active = 0;
  private waiters: Array<() => void> = [];
  constructor(data: string, private adapters: ProviderAdapters = new ProviderAdapters()) { this.store = new RepositoryStore(data); }
  // Read-only: asks GitHub who authored a commit, with the repository's own connection. Null when the
  // repository has no GitHub connection; a refusal surfaces as an error that the caller treats as "no login".
  private loginLookup(repository: Repository): LoginLookup | null {
    const ref = repository.provider;
    if (!ref || ref.provider !== "github") return null;
    return async sha => {
      const credentials = credentialsFor(this.store.data), connection = credentials.vault.get(ref.connectionId);
      if (connection.provider !== ref.provider || connection.host !== ref.host || connection.namespace.toLowerCase() !== ref.namespace.toLowerCase()) return null;
      return this.adapters.commitAuthor(connection, await credentials.resolve(connection.id, { repository: ref.key }), ref.key, sha);
    };
  }
  /**
   * Read-only: refreshes the open pull requests of a GitHub repository, at most every five minutes unless forced.
   * Never throws. A refusal means the connection lacks the Pull requests: read permission, which is recorded as
   * `permission_needed` so every other feature keeps working.
   */
  async refreshPullRequests(repository: Repository, force = false, head: string | null = null): Promise<void> {
    const ref = repository.provider;
    if (!ref || ref.provider !== "github") return;
    const previous = this.store.pullRequestState(repository.id);
    if (!force && previous && Date.now() - Date.parse(previous.fetchedAt) < PULL_REQUEST_REFRESH_MS) return;
    const save = (state: PullRequestState["state"], message: string, pullRequests: PullRequest[] = [], ci: Partial<PullRequestState> = {}) =>
      this.store.savePullRequests(repository.id, { state, message, fetchedAt: now(), pullRequests, ...ci });
    try {
      const credentials = credentialsFor(this.store.data), connection = credentials.vault.get(ref.connectionId);
      if (connection.provider !== ref.provider || connection.host !== ref.host || connection.namespace.toLowerCase() !== ref.namespace.toLowerCase()) {
        return save("error", "The saved connection no longer matches this repository.");
      }
      const secret = await credentials.resolve(connection.id, { repository: ref.key });
      const pullRequests = await this.adapters.pullRequests(connection, secret, ref.key);
      // CI is best effort: a refusal here (no Checks permission) must not hide the pull requests.
      let ciNote = "", headCi: CiSummary | null = null, denied = false;
      const readCi = async (sha: string): Promise<CiSummary | null> => {
        if (denied) return null;
        try { return await this.adapters.ciStatus(connection, secret, ref.key, sha); }
        catch (error) {
          const code = (error as { code?: string }).code ?? "";
          if (code === "provider_access_denied" || code === "provider_token_rejected" || code === "provider_not_found") {
            denied = true; ciNote = "Grant Checks: read and Commit statuses: read to show CI results.";
          }
          return null;
        }
      };
      if (head) headCi = await readCi(head);
      for (const pr of pullRequests) pr.ci = await readCi(pr.headSha);
      save("ok", "", pullRequests, { headCi, ciNote });
    } catch (error) {
      const code = (error as { code?: string }).code ?? "";
      if (code === "provider_access_denied" || code === "provider_token_rejected" || code === "provider_not_found")
        save("permission_needed", "Grant the GitHub App or token Pull requests: read access to show open pull requests.");
      else if (code === "provider_rate_limit") save("error", "GitHub is limiting requests. Pull requests will refresh later.", previous?.pullRequests ?? []);
      else save("error", "Pull requests could not be read.", previous?.pullRequests ?? []);
    }
  }
  async register(input: any, principal: Principal, provider?: ProviderRepositoryRef): Promise<RepositoryRecord> {
    if (principal.role !== "admin") fail("forbidden", "Administrator access is required to connect repositories.", 403);
    const source = normalizeLocation(input?.location);
    // This reference comes only from the provider adapter after revalidating
    // repository membership. Never accept credential references from input JSON.
    if (provider) {
      if (!principal.projects.includes("*") || source.kind !== "remote") fail("forbidden", "Workspace administrator access is required to connect organizations.", 403);
      await providerGitAccess(this.store.data, provider, source.location);
    }
    const branch = await resolveBranch(source, input.branch);
    const duplicate = this.store.all().find(r => r.repository.location === source.location && r.repository.branch === branch);
    if (duplicate) {
      const record = this.store.authorize(duplicate.repository.id, principal);
      return provider ? this.store.attachProvider(record.repository.id, provider) : record;
    }
    if (this.store.all().length >= 50) fail("repository_limit", "This dashboard supports up to 50 configured repositories.");
    const id = uid("repo-");
    const projectId = typeof input.projectId === "string" && input.projectId.trim() ? label(input.projectId.trim()) : id;
    if (!canRead(principal, projectId)) fail("forbidden", "Choose a project within your administration scope.", 403);
    const interval = input.intervalSeconds === undefined ? 60 : Number(input.intervalSeconds);
    const historyLimit = input.historyLimit === undefined ? 500 : Number(input.historyLimit);
    if (!Number.isInteger(interval) || interval < 15 || interval > 3600) fail("invalid_interval", "Choose a sync interval between 15 and 3,600 seconds.");
    if (!Number.isInteger(historyLimit) || historyLimit < 1 || historyLimit > 2000) fail("invalid_history_limit", "Choose a history window between 1 and 2,000 commits.");
    const repository: Repository = { id, projectId, ...source, name: label(typeof input.name === "string" && input.name.trim() ? input.name.trim() :
      basename(source.location).replace(/\.git$/, "") || "Repository"), branch, intervalSeconds: interval, historyLimit,
      enabled: true, demo: input.demo === true, createdAt: now(), ...(provider ? { provider } : {}),
      ...(input.github && typeof input.github.organization === "string" && typeof input.github.name === "string" ?
        { github: { organization: input.github.organization, name: input.github.name } } : {}) };
    this.store.add(repository);
    return this.store.get(id);
  }
  sync(id: string): Promise<RepositoryRecord> {
    if (this.stopped) return Promise.reject(new Error("Repository service stopped."));
    const existing = this.jobs.get(id);
    if (existing) return existing;
    const job = this.run(id).finally(() => this.jobs.delete(id));
    this.jobs.set(id, job);
    return job;
  }
  private async run(id: string): Promise<RepositoryRecord> {
    if (this.active >= 3) await new Promise<void>(resolve => this.waiters.push(resolve));
    else this.active++;
    if (this.stopped) throw new Error("Repository service stopped.");
    try { return await this.runOne(id); }
    finally { const next = this.waiters.shift(); if (next) next(); else this.active--; }
  }
  private async runOne(id: string): Promise<RepositoryRecord> {
    const record = this.store.get(id), controller = new AbortController();
    this.controllers.add(controller);
    this.store.status(id, { state: "syncing", lastAttempt: now(), error: null, processed: 0, toProcess: 0 });
    try {
      const history = await fetchHistory(this.store.data, { ...record.repository, head: record.status.head }, controller.signal);
      if (this.stopped) throw new Error("Repository service stopped.");
      await this.refreshPullRequests(record.repository, history.head !== record.status.head, history.head);
      if (this.stopped) throw new Error("Repository service stopped.");
      if (history.head === record.status.head && record.audit?.version === AUDIT_READER_VERSION) {
        this.store.status(id, { state: "ready", lastSynced: now(), error: null, newCommits: 0,
          shallow: history.shallow, totalCommits: history.total, truncated: history.truncated });
        return this.store.get(id);
      }
      const audit = await readCommittedAudits(history.cache, record.repository, history.head, record.audit, controller.signal,
        this.store.intentIdentities(id));
      if (this.stopped) throw new Error("Repository service stopped.");
      const lookup = this.loginLookup(record.repository);
      if (lookup) await resolveLogins(audit.sources.map(s => s.attribution), lookup, this.store.loginCache(id), controller.signal);
      if (this.stopped) throw new Error("Repository service stopped.");
      this.store.publish(id, audit, {
        head: history.head, totalCommits: history.total, analyzedCommits: 0,
        truncated: history.truncated, shallow: history.shallow, historyRewritten: history.rewritten,
        historyRewrittenAt: history.rewritten ? now() : record.status.historyRewrittenAt,
        newCommits: 0, processed: audit.sources.length, toProcess: audit.sources.length
      });
    } catch (error) {
      if (this.stopped) throw error;
      this.store.status(id, { state: "error", error: gitError(error) });
    } finally { this.controllers.delete(controller); }
    return this.store.get(id);
  }
  async tick() {
    if (this.stopped) return;
    const due = this.store.all().filter(r => r.repository.enabled && (!r.status.lastAttempt ||
      Date.now() - Date.parse(r.status.lastAttempt) >= r.repository.intervalSeconds * 1000));
    for (const record of due) {
      if (this.stopped) return;
      await this.sync(record.repository.id);
    }
  }
  stop() {
    this.stopped = true;
    for (const controller of this.controllers) controller.abort();
    for (const resolve of this.waiters.splice(0)) resolve();
    this.store.close();
  }
}
