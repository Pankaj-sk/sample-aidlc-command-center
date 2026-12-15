// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseLearnings } from "../../engineering/server/parse/learnings.ts";
import { parseStageMemory } from "../../engineering/server/parse/memory.ts";
import { parseLearningFile } from "../src/committed-learnings.ts";
import { AUDIT_READER_VERSION } from "../src/committed-audits.ts";
import { RepositoryService } from "../src/repositories.ts";
import { repositoryRequest } from "../src/repository-api.ts";
import { exportPortfolioLearnings } from "../src/learnings-export.ts";
import { LOCAL_ADMIN, type Principal } from "../src/store.ts";
import { auditText } from "./helpers.ts";
import { gitFixture } from "./git-helpers.ts";

const services: RepositoryService[] = [];
afterEach(() => { for (const service of services.splice(0)) service.stop(); });
const root = "aidlc/spaces/default";
const a = "261001-checkout", b = "261002-refunds";
const project = `${root}/memory/project.md`;
const notes = `${root}/intents/${a}/construction/payment-adapter/code-generation/memory.md`;
const rule = "- Keep a retry's idempotency key stable. (learned 2026-10-01) <!-- cid:application-design:c1 -->";
const shared = `# Project memory\n## Mandated practices\n- Record a test for duplicate payments.\nAlways show the recovery path.\n## Forbidden practices\nNever retry with a new idempotency key.\n---\n## Learnings\n${rule}\n`;
const memory = `# Stage memory
## Interpretations
- "Recovery" means a retry, not another payment.
## Deviations
- Deferred batch recovery until the first release.
## Tradeoffs
- An asynchronous receipt improves availability but delays confirmation.
## Open questions
- Who owns the retry limit?
## Context
- This ordinary context bullet is not a learning.
`;
const events = auditText([
  { type: "WORKFLOW_STARTED", second: 0 },
  { type: "STAGE_STARTED", second: 1, fields: { Stage: "code-generation" } }
]);
async function setup(extra: Record<string, string> = {}) {
  const f = await gitFixture(), service = new RepositoryService(f.data);
  services.push(service);
  const first = await f.commit("Publish native memory and audits", {
    [project]: shared, [notes]: memory,
    [`${root}/intents/${a}/audit/session.md`]: events,
    [`${root}/intents/${b}/audit/session.md`]: events, ...extra
  }, "2026-10-02T12:00:00Z");
  const r = await service.register({ location: f.repository, name: "Commerce", projectId: "allowed" }, LOCAL_ADMIN);
  await service.sync(r.repository.id);
  const get = (path: string, principal: Principal = LOCAL_ADMIN) => {
    const url = new URL(path, "http://localhost");
    return repositoryRequest(new Request(url), url, principal, service);
  };
  return { ...f, service, id: r.repository.id, first, get };
}

test("Portfolio preserves Engineering's parsed rules and four note categories, with original lines", () => {
  const parsed = parseLearningFile(shared, "project", null), engineeringRules = parseLearnings({ "project.md": shared });
  expect(parsed.filter(entry => entry.kind === "rule").map(({ text, stage, cid, learnedOn }) =>
    ({ text, stage, cid, date: learnedOn, file: "project.md" }))).toEqual(engineeringRules);
  expect(parsed.filter(entry => entry.kind === "practice").map(entry => entry.category)).toEqual(["mandated", "mandated", "forbidden"]);
  expect(parseLearningFile(shared, "org", null).filter(entry => entry.kind === "practice")).toHaveLength(0);
  const engineeringNotes = parseStageMemory(memory);
  const collected = parseLearningFile(memory, "stage", "code-generation");
  expect(collected.map(entry => entry.text)).toEqual([
    ...engineeringNotes.interpretations, ...engineeringNotes.deviations, ...engineeringNotes.tradeoffs, ...engineeringNotes.openQuestions
  ]);
  expect(collected.map(entry => entry.category)).toEqual(["interpretation", "deviation", "tradeoff", "open_question"]);
  for (const entry of collected) expect(memory.split("\n")[entry.line - 1]).toBe("- " + entry.text);
});

test("full exports preserve continuation paragraphs, nested lists and code with the original source line", () => {
  const text = "## Tradeoffs\n- First entry.\n  Continued context.\n\n  - Nested detail.\n  ```text\n  ## This is example code\n  - This is not another entry\n  ```\n- Second entry.\nLazy continuation.\n## Open questions\n- Who decides?\n";
  const full = parseLearningFile(text, "stage", "design", true);
  expect(full).toHaveLength(3);
  expect(full[0]?.text).toBe(text.split("\n").slice(1, 9).join("\n").slice(2));
  expect(full[0]?.line).toBe(2);
  expect(full[1]?.text).toBe("Second entry.\nLazy continuation.");
  expect(full[1]?.line).toBe(10);
  expect(full[2]?.category).toBe("open_question");
  expect(parseLearningFile(text, "stage", "design")[0]?.text).toBe("First entry.");
  const practices = parseLearningFile("## Mandated\n- Keep context.\n  Include why it applies.\nAlways cite sources.\n## Learnings\n" + rule + "\n  Preserve the reason.\n", "project", null, true);
  expect(practices.map(entry => entry.text)).toEqual([
    "Keep context.\n  Include why it applies.", "Always cite sources.",
    "Keep a retry's idempotency key stable.\n  Preserve the reason.",
  ]);
  expect(practices[2]?.cid).toBe("c1");
  const spaced = "## Tradeoffs\n- Keep all paragraphs.\n" + "\n".repeat(20_000) + "  Final paragraph.\n";
  expect(parseLearningFile(spaced, "stage", "design", true)[0]?.text).toBe(spaced.slice("## Tradeoffs\n- ".length).trimEnd());
});

test("shared memory is counted once per source; notes preserve their intent, unit and stage", async () => {
  const f = await setup(), data = f.service.store.learnings(LOCAL_ADMIN);
  expect(data.summary).toMatchObject({ rules: 1, notes: 4, practices: 3, workspaces: 1, filesRead: 2,
    interpretations: 1, deviations: 1, tradeoffs: 1, openQuestions: 1 });
  expect(data.summary.perStage).toEqual([{ stage: "application-design", count: 1 }]);
  expect(data.heatmap.total).toBe(8);
  expect(data.heatmap.stages.map(stage => stage.key)).toEqual(["stage:application-design", "stage:code-generation", "unrecorded"]);
  expect(data.heatmap.rows.map(row => row.counts)).toEqual([[1, 4, 3]]);
  expect(data.heatmap.columnTotals).toEqual([1, 4, 3]);
  const savedRule = data.entries.find(entry => entry.kind === "rule")!;
  expect(savedRule.intentId).toBeNull(); expect(savedRule.intentTitle).toBeNull(); expect(savedRule.shared).toBe(true);
  expect(savedRule.learnedOn).toBe("2026-10-01"); expect(savedRule.source.commit).toBe(f.first);
  expect(data.entries.filter(entry => entry.kind === "note").every(entry => entry.unit === "payment-adapter" &&
    entry.stage === "code-generation" && entry.intentTitle === "Checkout" && entry.learnedOn === null)).toBe(true);
  // An unresolved memory note does not change the intent's audit-derived status.
  expect(f.service.store.intents(LOCAL_ADMIN).every(intent => intent.status === "in_progress")).toBe(true);
});

test("collection spans native spaces and nested workspaces without merging identical text", async () => {
  const f = await setup({
    "aidlc/spaces/another/memory/org.md": rule,
    ["services/customer/" + project]: rule,
    "README.md": rule,
    [`${root}/intents/${a}/memory.md`]: memory
  });
  const data = f.service.store.learnings(LOCAL_ADMIN);
  expect(data.summary.rules).toBe(3); expect(data.summary.notes).toBe(4);
  expect(data.summary.workspaces).toBe(2);
  const nested = data.workspaces.find(workspace => workspace.directory === "services/customer")!;
  const scoped = f.service.store.learnings(LOCAL_ADMIN, { workspace: nested.id });
  expect(scoped.summary.rules).toBe(1); expect(scoped.summary.notes).toBe(0);
  expect(new Set(data.entries.filter(entry => entry.kind === "rule").map(entry => entry.id)).size).toBe(3);
  const rules = f.service.store.learnings(LOCAL_ADMIN, { kind: "rule" });
  expect(rules.heatmap.total).toBe(3);
  expect(rules.heatmap.rows.map(row => row.total).sort()).toEqual([1, 2]);
  expect(scoped.heatmap.rows.map(row => row.workspace.id)).toEqual([nested.id]);
});

test("initiative filters include the member's notes and shared context without claiming rule authorship", async () => {
  const f = await setup({
    [`${root}/intents/${b}/inception/application-design/memory.md`]: "## Tradeoffs\n- Refund-specific tradeoff."
  });
  const intent = f.service.store.intents(LOCAL_ADMIN).find(intent => intent.title === "Checkout")!;
  const group = f.service.store.groups.create({ name: "Checkout release", intentIds: [intent.intentId] }, LOCAL_ADMIN);
  const selected = f.service.store.learnings(LOCAL_ADMIN, { initiative: group.id });
  expect(selected.summary).toMatchObject({ rules: 1, notes: 4, practices: 3 });
  expect(selected.heatmap.total).toBe(8);
  expect(selected.entries.some(entry => entry.text === "Refund-specific tradeoff.")).toBe(false);
  const shared = selected.entries.find(entry => entry.kind === "rule")!;
  expect(shared.intentId).toBeNull(); expect(shared.initiatives).toEqual([{ id: group.id, name: group.name }]);
  expect(f.service.store.learnings(LOCAL_ADMIN, { category: "tradeoff", kind: "note" }).total).toBe(2);
  expect(f.service.store.learnings(LOCAL_ADMIN, { q: "asynchronous" }).total).toBe(1);
  expect(f.service.store.learnings(LOCAL_ADMIN, { q: "asynchronous" }).heatmap.total).toBe(1);
  const selectedNotes = f.service.store.learnings(LOCAL_ADMIN, { initiative: group.id, kind: "note", category: "tradeoff" });
  expect(selectedNotes.heatmap.total).toBe(1);
  expect(selectedNotes.heatmap.rows[0]!.counts).toEqual([0, 1, 0]);
});

test("heatmap totals cover all pages; selecting a cell narrows the reader without narrowing the matrix", async () => {
  const f = await setup({
    [notes]: memory + "\n## Tradeoffs\n" + Array.from({ length: 80 }, (_, i) => `- Extra recorded tradeoff ${i + 1}.`).join("\n"),
    ["services/customer/" + project]: shared
  });
  const all = f.service.store.learnings(LOCAL_ADMIN);
  const workspace = all.workspaces.find(row => row.directory === ".")!;
  const tradeoffs = f.service.store.learnings(LOCAL_ADMIN, { kind: "note", category: "tradeoff", page: 2,
    cellWorkspace: workspace.id, cellStage: "stage:code-generation" });
  expect(tradeoffs.entries).toHaveLength(31); expect(tradeoffs.total).toBe(81);
  expect(tradeoffs.heatmap.total).toBe(81); expect(tradeoffs.heatmap.rows).toHaveLength(2);
  expect(tradeoffs.heatmap.columnTotals.reduce((a, b) => a + b, 0)).toBe(81);
  expect(tradeoffs.selection).toMatchObject({ workspace: { id: workspace.id },
    stage: { key: "stage:code-generation", name: "Code generation" }, total: 81 });
  const practices = await (await f.get("/api/leadership/learnings?" + new URLSearchParams({
    kind: "practice", cellWorkspace: workspace.id, cellStage: "unrecorded"
  })))!.json() as any;
  expect(practices.total).toBe(3); expect(practices.heatmap.total).toBe(6);
  expect(practices.heatmap.rows).toHaveLength(2);
  expect(practices.entries.every((entry: any) => entry.stage === null && entry.space.workspace.id === workspace.id)).toBe(true);
  expect(practices.selection.stage).toMatchObject({ key: "unrecorded", name: "Stage not recorded" });
  const empty = f.service.store.learnings(LOCAL_ADMIN, { kind: "rule", cellWorkspace: workspace.id, cellStage: "stage:code-generation" });
  expect(empty.total).toBe(0); expect(empty.heatmap.total).toBe(2);
  const stage = f.service.store.learnings(LOCAL_ADMIN, { stage: "code-generation" });
  expect(stage.heatmap.stages.map(row => row.stage)).toEqual(["code-generation"]);
  expect(stage.heatmap.total).toBe(84);
});

test("memory updates only after a commit, without refreshing audit progress; source checkpoints guard changes", async () => {
  const f = await setup(), before = f.service.store.learnings(LOCAL_ADMIN);
  const saved = before.entries.find(entry => entry.kind === "rule")!, auditBefore = f.service.store.intents(LOCAL_ADMIN)[0].publication;
  const changed = shared.replace("Keep a retry's idempotency key stable.", "Reuse the original idempotency key.");
  writeFileSync(join(f.repository, project), changed);
  await f.service.sync(f.id);
  expect(f.service.store.learnings(LOCAL_ADMIN).entries.find(entry => entry.id === saved.id)?.text).toBe(saved.text);
  const next = await f.commit("Publish the updated rule", { [project]: changed }, "2026-10-03T12:00:00Z");
  await f.service.sync(f.id);
  const current = f.service.store.learning(saved.id, LOCAL_ADMIN);
  expect(current.text).toBe("Reuse the original idempotency key."); expect(current.source.commit).toBe(next);
  expect(f.service.store.intents(LOCAL_ADMIN)[0].publication).toEqual(auditBefore);
  await expect(f.get(`/api/leadership/learnings/${saved.id}/file?checkpoint=${f.first}`)).rejects.toThrow("Committed memory has changed");
  const file = await (await f.get(`/api/leadership/learnings/${saved.id}/file?checkpoint=${next}`))!.json() as any;
  expect(file.source.path).toBe(project); expect(file.source.commit).toBe(next);
  expect(file.lines.find((line: any) => line.highlight).text).toContain(current.text);
  const download = await f.get(`/api/leadership/learnings/${saved.id}/file?checkpoint=${next}&download=true`);
  expect(download!.headers.get("Content-Disposition")).toContain("attachment");
  expect(await download!.text()).toBe(changed);
}, 30_000);

test("authorization precedes learning totals, search, initiative metadata and source reads", async () => {
  const f = await setup(), entry = f.service.store.learnings(LOCAL_ADMIN).entries[0];
  const denied: Principal = { name: "Unrelated viewer", role: "viewer", projects: ["other"] };
  const invisible = await (await f.get("/api/leadership/learnings?q=retry", denied))!.json() as any;
  expect(invisible.entries).toEqual([]); expect(invisible.summary.rules).toBe(0);
  expect(invisible.workspaces).toEqual([]); expect(invisible.repositories).toEqual([]);
  expect(invisible.heatmap).toEqual({ stages: [], rows: [], columnTotals: [], total: 0 });
  await expect(f.get("/api/leadership/learnings?cellWorkspace=" + entry.space.workspace.id, denied)).rejects.toThrow("Workspace not found");
  await expect(f.get(`/api/leadership/learnings/${entry.id}`, denied)).rejects.toThrow("Learning not found");
  await expect(f.get(`/api/leadership/learnings/${entry.id}/file?checkpoint=${f.first}&download=true`, denied)).rejects.toThrow("Learning not found");
});

test("unsupported memory is reported; sensitive values are redacted in entries and file evidence", async () => {
  const f = await setup();
  const link = `${root}/memory/team.md`, invalid = `${root}/intents/${a}/inception/requirements-analysis/memory.md`;
  symlinkSync("project.md", join(f.repository, link));
  mkdirSync(dirname(join(f.repository, invalid)), { recursive: true });
  writeFileSync(join(f.repository, invalid), Buffer.from([0xff, 0xfe]));
  await f.commit("Publish unsupported memory and a sensitive note", { [notes]: memory + "\n## Open questions\n- api_key=not-for-the-browser\n" });
  await f.service.sync(f.id);
  const result = f.service.store.learnings(LOCAL_ADMIN);
  expect(result.issues.map(issue => issue.code).sort()).toEqual(["learning_encoding", "learning_file"]);
  expect(result.summary.rules).toBe(1);
  const secret = result.entries.find(entry => entry.text.includes("[redacted]"))!;
  expect(secret.redacted).toBe(true); expect(JSON.stringify(result)).not.toContain("not-for-the-browser");
  const file = await (await f.get(`/api/leadership/learnings/${secret.id}/file?checkpoint=${secret.source.commit}`))!.json() as any;
  expect(file.redacted).toBe(true); expect(JSON.stringify(file)).not.toContain("not-for-the-browser");
});

test("existing same-head repositories recollect memory after the reader version changes", async () => {
  const f = await setup(), old = f.service.store.get(f.id).audit!;
  delete old.learnings; old.version = "committed-audit/8";
  f.service.store.db.query("UPDATE repository_audit_views SET payload=? WHERE repository_id=?").run(JSON.stringify(old), f.id);
  expect(f.service.store.learnings(LOCAL_ADMIN).repositories[0].collected).toBe(false);
  await f.service.sync(f.id);
  expect(f.service.store.get(f.id).audit!.version).toBe(AUDIT_READER_VERSION);
  expect(f.service.store.learnings(LOCAL_ADMIN).summary.rules).toBe(1);
});

test("learnings export spans all pages and intents, keeps shared memory once, and restores long text", async () => {
  const long = "A recorded tradeoff with complete context. ".repeat(600).trim();
  const f = await setup({
    [notes]: "## Tradeoffs\n" + Array.from({ length: 65 }, (_, index) => `- Entry ${index}`).join("\n") + "\n- " + long,
    [`${root}/intents/${b}/inception/design/memory.md`]: "## Open questions\n- Another intent's question.\n- api_key=private-export-value\n",
  });
  expect(f.service.store.learnings(LOCAL_ADMIN).entries).toHaveLength(50);
  const response = (await f.get("/api/leadership/learnings/export?format=json&page=2"))!;
  expect(response.headers.get("Content-Disposition")).toContain(".json");
  const data = await response.json() as any;
  expect(data.entries).toHaveLength(72);
  expect(data.entries.filter((entry: any) => entry.category === "rule")).toHaveLength(1);
  expect(data.entries.filter((entry: any) => entry.intent === null)).toHaveLength(4);
  expect(data.entries.find((entry: any) => entry.text === long).shortened).toBe(false);
  expect(data.entries.every((entry: any) => entry.source.commit === f.first)).toBe(true);
  expect(data.entries.some((entry: any) => entry.intent?.name === "Refunds")).toBe(true);
  expect(data.entries.some((entry: any) => entry.redacted)).toBe(true);
  expect(JSON.stringify(data)).not.toContain("private-export-value");
  const markdown = await (await f.get("/api/leadership/learnings/export"))!.text();
  expect(markdown).toContain(long); expect(markdown).toContain(f.first);
  expect(markdown.match(/Keep a retry's idempotency key stable/g)).toHaveLength(1);
}, 30_000);

test("export filters are applied across all pages after repository access checks", async () => {
  const f = await setup({ [notes]: "## Tradeoffs\n" + Array.from({ length: 60 }, (_, i) => `- Match ${i}`).join("\n") });
  const filtered = await (await f.get("/api/leadership/learnings/export?format=json&category=tradeoff&q=Match&page=99"))!.json() as any;
  expect(filtered.entries).toHaveLength(60);
  expect(filtered.filters).toMatchObject({ category: "tradeoff", q: "match" });
  expect(filtered.filters.page).toBeUndefined();
  const denied: Principal = { name: "Other", role: "viewer", projects: ["denied"] };
  const empty = await (await f.get("/api/leadership/learnings/export?format=json", denied))!.json() as any;
  expect(empty.entries).toEqual([]); expect(empty.repositories).toEqual([]); expect(empty.issues).toEqual([]);
  expect(JSON.stringify(empty)).not.toContain("Commerce");
  const workspace = f.service.store.learnings(LOCAL_ADMIN).workspaces[0].id;
  await expect(f.get(`/api/leadership/learnings/export?workspace=${workspace}`, denied)).rejects.toThrow("Workspace not found");
  await expect(f.get("/api/leadership/learnings/export?format=html")).rejects.toThrow("Choose Markdown or JSON");
}, 30_000);

test("an unavailable long source stays marked shortened, and paused collections carry a warning", async () => {
  const f = await setup({ [notes]: "## Tradeoffs\n- " + "Long record ".repeat(1600) });
  const record = f.service.store.get(f.id), audit = record.audit!;
  audit.learnings!.entries.find(entry => entry.shortened)!.source.commit = "0".repeat(40);
  f.service.store.publish(f.id, audit, {});
  f.service.store.updateSettings(f.id, { enabled: false });
  const data = await (await f.get("/api/leadership/learnings/export?format=json"))!.json() as any;
  expect(data.entries.find((entry: any) => entry.shortened).text.length).toBe(16_000);
  expect(data.issues.some((issue: any) => issue.message.includes("shortened"))).toBe(true);
  expect(data.issues.some((issue: any) => issue.message.includes("paused"))).toBe(true);
}, 30_000);

test("Portfolio restores multiline entries even from a collection that did not mark them shortened", async () => {
  const f = await setup({ [notes]: "## Tradeoffs\n- First line.\n  Full committed continuation.\n  api_key=multiline-private-value\n- Second entry.\n" });
  const cached = f.service.store.learnings(LOCAL_ADMIN).entries.find(entry => entry.text === "First line.")!;
  expect(cached.shortened).toBe(false);
  await f.commit("New memory not yet collected", { [notes]: "## Tradeoffs\n- Later content.\n" }, "2026-10-03T12:00:00Z");
  const data = await exportPortfolioLearnings(f.service.store, LOCAL_ADMIN, {});
  const restored = data.entries.find(entry => entry.source.line === 2 && entry.kind === "note")!;
  expect(restored.text).toContain("First line.\n  Full committed continuation.");
  expect(restored.source.commit).toBe(f.first);
  expect(restored.shortened).toBe(false);
  expect(restored.redacted).toBe(true);
  expect(JSON.stringify(data)).not.toContain("multiline-private-value");
  expect(JSON.stringify(data)).not.toContain("Later content");
  expect(data.issues).toHaveLength(0);
}, 30_000);

test("unavailable ordinary sources produce one issue per file and mark each cached entry incomplete", async () => {
  const f = await setup();
  const audit = f.service.store.get(f.id).audit!;
  for (const entry of audit.learnings!.entries) entry.source.commit = "0".repeat(40);
  f.service.store.publish(f.id, audit, {});
  const data = await exportPortfolioLearnings(f.service.store, LOCAL_ADMIN, {});
  expect(data.entries).toHaveLength(8);
  expect(data.entries.every(entry => entry.shortened)).toBe(true);
  expect(data.issues).toHaveLength(2);
}, 30_000);

test("exports handle a large single-source collection without dropping entries", async () => {
  const f = await setup({ [notes]: "## Tradeoffs\n" + Array.from({ length: 10_000 }, (_, i) => `- Scale entry ${i}.\n  Supporting detail ${i}.`).join("\n") });
  const data = await exportPortfolioLearnings(f.service.store, LOCAL_ADMIN, { kind: "note" });
  expect(data.entries).toHaveLength(10_000);
  expect(data.entries.some(entry => entry.text === "Scale entry 9999.\n  Supporting detail 9999.")).toBe(true);
  expect(data.issues).toHaveLength(0);
}, 30_000);

test("cancelled Portfolio exports stop before reading sources", async () => {
  const f = await setup(), controller = new AbortController();
  controller.abort();
  await expect(exportPortfolioLearnings(f.service.store, LOCAL_ADMIN, {}, controller.signal)).rejects.toThrow();
}, 30_000);
