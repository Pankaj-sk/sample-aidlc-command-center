// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
import type { RepositoryService } from "./repositories.ts";
import type { Principal } from "./store.ts";
import { csv, fail } from "./util.ts";
import { attentionFilePage, readAttentionFile } from "./attention-files.ts";
import { providerEvidenceUrl } from "./provider-git.ts";
import { tokenWindow } from "./usage.ts";
import { exportPortfolioLearnings } from "./learnings-export.ts";
import { learningsDownload } from "../../shared/learnings-export.ts";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" }
});
export async function repositoryRequest(req: Request, url: URL, principal: Principal, service: RepositoryService): Promise<Response | null> {
  const { store } = service, path = url.pathname, p = url.searchParams;
  if (req.method === "GET") {
    if (path === "/api/leadership/learnings/export") {
      const format = p.get("format") ?? "markdown";
      if (format !== "markdown" && format !== "json") fail("invalid_format", "Choose Markdown or JSON.");
      return learningsDownload(await exportPortfolioLearnings(store, principal, {
        workspace: p.get("workspace") ?? undefined, initiative: p.get("initiative") ?? undefined, space: p.get("space") ?? undefined,
        q: p.get("q") ?? undefined, stage: p.get("stage") ?? undefined, kind: p.get("kind") ?? undefined,
        category: p.get("category") ?? undefined, cellWorkspace: p.get("cellWorkspace") ?? undefined, cellStage: p.get("cellStage") ?? undefined,
      }, req.signal), format);
    }
    if (path === "/api/leadership/pull-requests") return json(store.pullRequests(principal));
    if (path === "/api/leadership/coaching") return json(store.coaching(principal, {
      repository: p.get("repository") ?? undefined, q: p.get("q") ?? undefined
    }));
    if (path === "/api/leadership/learnings") return json(store.learnings(principal, {
      workspace: p.get("workspace") ?? undefined, initiative: p.get("initiative") ?? undefined, space: p.get("space") ?? undefined,
      q: p.get("q") ?? undefined, stage: p.get("stage") ?? undefined, kind: p.get("kind") ?? undefined,
      category: p.get("category") ?? undefined, page: p.get("page"),
      cellWorkspace: p.get("cellWorkspace") ?? undefined, cellStage: p.get("cellStage") ?? undefined
    }));
    const learning = /^\/api\/leadership\/learnings\/([a-f0-9]{64})(\/file)?$/.exec(path);
    if (learning && !learning[2]) return json(store.learning(learning[1], principal));
    if (learning) {
      const source = store.learningFile(learning[1], p.get("checkpoint"), principal);
      const document = await readAttentionFile(store.data, source, req.signal);
      if (p.get("download") === "true") {
        const filename = source.path.split("/").at(-1)!.replace(/[^a-zA-Z0-9._-]/g, "_");
        return new Response(document.content, { headers: {
          "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store",
          "Content-Disposition": `attachment; filename="${source.commit.slice(0, 8)}-${filename}"`,
          "X-Content-Type-Options": "nosniff"
        } });
      }
      const { repository } = store.authorize(source.repositoryId, principal);
      return json({ ...attentionFilePage(document, p.get("start")), url: repository.provider ?
        providerEvidenceUrl(repository.provider, source.commit, source.path, source.line) : repository.github ?
          `https://github.com/${encodeURIComponent(repository.github.organization)}/${encodeURIComponent(repository.github.name)}/blob/${source.commit}/${source.path.split("/").map(encodeURIComponent).join("/")}#L${source.line}` : null });
    }
    if (["/api/leadership", "/api/progress", "/api/leadership/intents"].includes(path)) return json(store.overview(principal, {
      repository: p.get("repository") ?? undefined, q: p.get("q") ?? undefined,
      phase: p.get("phase") ?? undefined, status: p.get("status") ?? undefined,
      attention: p.get("attention") ?? undefined, page: p.get("page"), initiative: p.get("initiative") ?? undefined, space: p.get("space") ?? undefined,
      workspace: p.get("workspace") ?? undefined,
      tokenPeriod: p.get("tokenPeriod") ?? undefined, tokenFrom: p.get("tokenFrom") ?? undefined, tokenTo: p.get("tokenTo") ?? undefined
    }));
    if (path === "/api/leadership/workspaces") return json(store.workspaces(principal, {
      repository: p.get("repository") ?? undefined, q: p.get("q") ?? undefined
    }));
    const workspace = /^\/api\/leadership\/workspaces\/([a-f0-9]{64})$/.exec(path);
    if (workspace) return json(store.workspace(workspace[1], principal));
    if (path === "/api/leadership/spaces") return json(store.spaces(principal, {
      repository: p.get("repository") ?? undefined, q: p.get("q") ?? undefined
    }));
    const space = /^\/api\/leadership\/spaces\/([a-f0-9]{64})$/.exec(path);
    if (space) return json(store.space(space[1], principal));
    if (path === "/api/leadership/intent-catalogue") return json(store.catalogue(principal, { page: p.get("page") }));
    if (path === "/api/leadership/initiatives") return json({ ...store.groups.list(principal, {
      q: p.get("q") ?? undefined, repository: p.get("repository") ?? undefined, workspace: p.get("workspace") ?? undefined
    }), publication: store.publication() });
    const intent = /^\/api\/leadership\/intents\/([a-f0-9]{64})$/.exec(path);
    if (intent) return json(store.intent(intent[1], principal, p.get("workflow") ?? undefined));
    const attentionFile = /^\/api\/leadership\/intents\/([a-f0-9]{64})\/(attention-files|files)\/([a-f0-9]{64})$/.exec(path);
    if (attentionFile) {
      const source = attentionFile[2] === "attention-files"
        ? store.attentionFile(attentionFile[1], attentionFile[3], p.get("checkpoint"), principal, p.get("workflow") ?? undefined)
        : store.intentFile(attentionFile[1], attentionFile[3], p.get("checkpoint"), principal, p.get("workflow") ?? undefined);
      const document = await readAttentionFile(store.data, source, req.signal);
      if (p.get("download") === "true") {
        const filename = document.source.path.split("/").at(-1)!.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 140);
        return new Response(document.content, { headers: {
          "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store",
          "Content-Disposition": `attachment; filename="${source.commit.slice(0, 8)}-${filename}"`,
          "X-Content-Type-Options": "nosniff"
        } });
      }
      const { repository } = store.authorize(source.repositoryId, principal);
      return json({ ...attentionFilePage(document, p.get("start")), url: repository.provider ?
        providerEvidenceUrl(repository.provider, source.commit, document.source.path, source.line) : repository.github ?
        `https://github.com/${encodeURIComponent(repository.github.organization)}/${encodeURIComponent(repository.github.name)}/blob/${source.commit}/${document.source.path.split("/").map(encodeURIComponent).join("/")}#L${source.line}` : null });
    }
    if (path === "/api/repositories") return json(store.list(principal));
    if (path === "/api/leadership/export.csv" || path === "/api/progress/export.csv") {
      const groups = store.groups.list(principal).initiatives;
      const window = tokenWindow({ tokenPeriod: p.get("tokenPeriod") ?? undefined, tokenFrom: p.get("tokenFrom") ?? undefined, tokenTo: p.get("tokenTo") ?? undefined });
      const q = (p.get("q") ?? "").trim().toLowerCase().slice(0, 200);
      const rows = store.intents(principal, p.get("repository") ?? undefined, p.get("initiative") ?? undefined,
        p.get("space") ?? undefined, window, p.get("workspace") ?? undefined)
        .filter(i => (p.get("attention") !== "true" || i.needsAttention) && (!q ||
          [i.title, i.repositoryName, i.workspace, i.space?.name, i.intent, i.stage, i.scope, ...i.repositoriesInScope].some(value => value?.toLowerCase().includes(q))))
        .map(i => {
          const usage = i.usage.window ?? i.usage;
          return ({
        repository: i.repositoryName, branch: i.branch, demo: i.demo, intent: i.title, intent_id: i.intentId, workspace: i.workspace,
        workspace_id: i.workspaceId, workspace_directory: i.workspaceContext.directory,
        space: i.space?.name ?? "", space_id: i.spaceId, native_intent_id: i.nativeIntentId,
        repositories_in_scope: i.repositoriesInScope.join("; "),
        initiatives: groups.filter(g => g.intentIds.includes(i.intentId)).map(g => g.name).join("; "),
        status_as_recorded: i.statusLabel, current_phase: i.phase, current_stage: i.stage,
        pending_decisions: i.pendingDecisions, attention: i.attention.map(a => a.label).join("; "),
        stage_completions_recorded: i.stagesCompleted, units_observed: i.unitsObserved, sessions_recorded: i.sessionsRecorded,
        units_built: i.delivery.unitsBuilt, units_planned: i.delivery.unitsTotal,
        stages_completed: i.delivery.stagesCompleted, stages_planned: i.delivery.stagesTotal,
        open_questions: i.delivery.openQuestions, oldest_wait_at: i.delivery.oldestWaitAt,
         reviews_needing_changes: i.delivery.reviewsNeedingChanges, revision_cycles: i.delivery.revisionCycles,
         tokens_input: usage.counts.input, tokens_output: usage.counts.output,
         tokens_cache_read: usage.counts.cacheRead, tokens_cache_write: usage.counts.cacheWrite,
         tokens_basis: usage.basis, tokens_recorded_at: usage.at,
         tokens_from_inclusive_utc: window.from, tokens_to_exclusive_utc: window.to,
        workflow_started: i.startedAt, workflow_completed: i.completedAt, last_audit_event: i.lastEventAt,
        audit_committed_at: i.publication.at, audit_commit: i.publication.sha, snapshot_commit: i.head,
        last_synced: i.lastSynced, stale_audit: i.stale, retained_previous_audit: i.retained,
        sync_failed: i.sourceUnavailable, sync_paused: i.pausedSync, quality_findings: i.qualityCount,
        interpretation: "Status comes from the audit committed to the tracked branch. Uncommitted activity and live session state are not observed."
      }); });
      return new Response(csv(rows), { headers: { "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": 'attachment; filename="aidlc-leadership.csv"', "Cache-Control": "no-store" } });
    }
    const legacyIntent = /^\/api\/leadership\/initiatives\/([a-f0-9]{64})$/.exec(path);
    if (legacyIntent) return json(store.intent(legacyIntent[1], principal));
    if (path === "/api/leadership/sessions") return json(store.sessions(principal, {
      repository: p.get("repository") ?? undefined, q: p.get("q") ?? undefined, page: p.get("page"),
      space: p.get("space") ?? undefined, workspace: p.get("workspace") ?? undefined
    }));
  }
  const initiative = /^\/api\/leadership\/initiatives\/(initiative-[a-f0-9-]+)$/.exec(path);
  if (initiative && req.method === "GET") return json(store.groups.detail(initiative[1], principal));
  if (path === "/api/leadership/initiatives" && req.method === "POST")
    return json(store.groups.create(await req.json(), principal), 201);
  if (initiative && req.method === "PATCH") return json(store.groups.update(initiative[1], await req.json(), principal));
  if (initiative && req.method === "DELETE") {
    const body = await req.json() as { version?: unknown };
    return json(store.groups.remove(initiative[1], body?.version, principal));
  }
  const settings = /^\/api\/repositories\/(repo-[a-f0-9-]+)(?:\/(sync|settings))?$/.exec(path);
  if ((req.method === "POST" || req.method === "PATCH") && (path === "/api/repositories" || path === "/api/repositories/sync" || settings)) {
    if (principal.role !== "admin") fail("forbidden", "Administrator access is required to manage repository synchronization.", 403);
    if (path === "/api/repositories" && req.method === "POST") {
      const record = await service.register(await req.json(), principal);
      void service.sync(record.repository.id).catch(() => {});
      return json(store.summary(store.get(record.repository.id), principal), 201);
    }
    if (path === "/api/repositories/sync" && req.method === "POST") {
      for (const { repository } of store.visible(principal)) if (repository.enabled) void service.sync(repository.id).catch(() => {});
      return json({ state: "syncing" }, 202);
    }
    if (settings) {
      const id = settings[1]; store.authorize(id, principal);
      if (settings[2] === "sync" && req.method === "POST") {
        void service.sync(id).catch(() => {});
        return json({ state: "syncing" }, 202);
      }
      if (settings[2] === "settings" && req.method === "POST" || !settings[2] && req.method === "PATCH") {
        return json(store.summary(store.updateSettings(id, await req.json() as any), principal));
      }
    }
  }
  return null;
}
