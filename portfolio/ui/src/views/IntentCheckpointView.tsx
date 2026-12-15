// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
// The intent checkpoint, ported from intentView() and showEvidence() in
// portfolio/web/repository-app.js. The delivery panels, the token panel and
// the attention cards are the already-ported DeliverySummary /
// DeliverySections, UsageView and AttentionCards; this file owns the rest of
// the page and the audit-event dialog.
//
// The buttons that the document-level click listener dispatched carry their
// own onClick now: data-evidence (showEvidence), data-link-initiative +
// data-seed-intent (the initiative linker), and data-create-initiative +
// data-seed-intent + data-initial-workspace (the initiative editor). Nothing
// under portfolio/scripts/ or scripts/ selects on any of them.
//
// words() is the lowercasing variant, which is the one repository-app.js
// defined, so a recorded STAGE_COMPLETED reads "Stage Completed" here.
import { useEffect } from "react";
import { api } from "../api";
import { Badge, Card, IntentLink, PageHeading, ShortSha, StateBadge, Table } from "../chrome/Primitives";
import { ActorChip, GithubLink, type ActorInfo, type RecordLinks } from "../chrome/Attribution";
import { date, num, stateLabel, words } from "../format";
import { href } from "../router";
import { AttentionCards, type AttentionEvidence, type AttentionIntent, type AttentionItem } from "./AttentionView";
import { canManageInitiatives, usePortfolioApp, useViewData, Loading } from "./AppContext";
import { DeliverySections, DeliverySummary, useDeliveryView, type DeliveryDetail, type DeliveryIntentDetail } from "./DeliveryView";
import { intentListHref } from "./IntentViews";
import { portfolioHref } from "./PortfolioViews";
import { EvidenceButton, SessionsTable, type SessionRow } from "./RepositoryShared";
import { SpaceLink, type SpaceRef } from "./SpacesView";
import { UsageView, type UsageEvidenceEvent, type UsageIntentDetail } from "./UsageView";
import { WorkspaceLink, intentWorkspace, type WorkspaceScoped } from "./WorkspacesView";

/** One recorded audit event, carrying what both the attention and usage panels read. */
export type CheckpointEvent = AttentionEvidence & UsageEvidenceEvent & { actor?: ActorInfo; links?: RecordLinks };

/** GET /api/leadership/intents/:id, as intentView() read it. */
export interface IntentCheckpointDetail extends DeliveryIntentDetail, AttentionIntent, UsageIntentDetail, WorkspaceScoped {
  intentId: string;
  workflowId: string;
  deliveryDetail: DeliveryDetail | null;
  title: string;
  repositoryName: string;
  branch: string;
  status: string;
  retained?: boolean;
  sourceUnavailable?: boolean;
  demo?: boolean;
  publication: { at: string | null; sha?: string; subject?: string; links?: RecordLinks };
  /** The repository, its tracked branch and the snapshot commit on the repository host. Absent for a local directory. */
  links?: RecordLinks;
  eventCount: number;
  repositoriesInScope?: string[];
  space?: (SpaceRef & { directory: string }) | null;
  initiatives?: Array<{ id: string; name: string }>;
  phases: Array<{ name: string; status: string; evidence?: string[] }>;
  stage: string | null;
  sessionsRecorded: number;
  attention: AttentionItem[];
  sessions: SessionRow[];
  evidence: CheckpointEvent[];
  history: Array<{ intentId?: string; id?: string; workflowId: string; startedAt: string | null; status: string }>;
  lastEventAt: string | null;
  lastSynced: string | null;
  run: { coverage: Record<string, string>; findings: Array<{ message: string }> };
  qualityCount?: number;
  files: Array<{ path: string; links?: RecordLinks }>;
  head?: string;
  nativeIntentId?: string;
  registryPath?: string;
}

const PHASE_STATUS: Record<string, string> = { completed: "Completed", underway: "Underway", skipped: "Skipped", not_recorded: "Not recorded" };
const COVERAGE = ["events", "stages", "units", "gates", "reviews", "sessions"];

/** The back link, chosen from where the reader came from. */
function BackLink({ params }: { params: URLSearchParams }) {
  const from = params.get("from");
  const keep = (keys: string[]) => Object.fromEntries([...params].filter(([key]) => keys.includes(key)));
  if (from === "portfolio") return <a className="back" href={portfolioHref(params)}>← Back to portfolio</a>;
  if (from === "initiative" && params.get("initiative")) {
    return <a className="back" href={href("initiative", { id: params.get("initiative"), fromWorkspace: params.get("fromWorkspace") })}>← Back to initiative</a>;
  }
  if (from === "space" && params.get("space")) return <a className="back" href={href("space", { id: params.get("space") })}>← Back to space</a>;
  if (from === "workspace" && params.get("workspace")) return <a className="back" href={href("workspace", { id: params.get("workspace") })}>← Back to workspace</a>;
  if (from === "workspaces") return <a className="back" href={href("workspaces", keep(["q", "repository", "attention"]))}>← Back to all workspaces</a>;
  if (from === "timeline-options") {
    return <a className="back" href={href("timeline-options", keep(["option", "window", "workspace", "initiative", "q", "category"]))}>← Back to timeline designs</a>;
  }
  if (from === "intents" || from === "attention") {
    return <a className="back" href={intentListHref(params, {}, from)}>← Back to {from === "attention" ? "needs attention" : "intents"}</a>;
  }
  return <a className="back" href="#view=intents">← All intents</a>;
}

/** Was showEvidence(id): the audit-event dialog. */
function useEvidenceDialog(intent: IntentCheckpointDetail) {
  const { openModal, closeModal, toast } = usePortfolioApp();
  return (id: string) => {
    const e = intent.evidence.find(event => event.id === id);
    if (!e) { toast("This event is unavailable. Refresh the intent."); return; }
    const fields = Object.entries(e.fields);
    openModal({
      title: words(e.type),
      description: `Recorded ${date(e.at)}`,
      body: (
        <>
          <div className="evidence-provenance"><p><strong>Committed audit</strong></p><code>{`${e.path}:${num(e.ref.line)}`}</code><p>Snapshot <ShortSha sha={e.commit ?? ""} /></p>
            {e.actor ? <p className="record-by">Added by <ActorChip actor={e.actor} /> in <ShortSha sha={e.actor.commit} /> <GithubLink href={e.links?.commit} what="commit that added this record" /></p> : null}</div>
          <dl className="evidence-fields">{fields.length ? fields.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>) : <p>No additional reportable fields.</p>}</dl>
          <p className="help">These structured fields come from the audit record. Narrative prompts and responses stay in the source repository.</p>
        </>
      ),
      footer: (
        <>
          {e.url ? <a className="primary" target="_blank" rel="noopener noreferrer" href={e.url}>Open committed record ↗</a> : null}
          <button className="secondary" onClick={closeModal}>Close</button>
        </>
      ),
    });
  };
}

export function IntentCheckpoint({ intent: i }: { intent: IntentCheckpointDetail }) {
  const { params, session, openModal, closeModal, openAttention, dialogs } = usePortfolioApp();
  const { openFile } = useDeliveryView({ api, intent: i, onOpenModal: openModal, onCloseModal: closeModal });
  const showEvidence = useEvidenceDialog(i);
  const workspace = intentWorkspace(i);
  const warning = i.retained ? "The latest committed audit could not be read. This is the previous accepted checkpoint."
    : i.sourceUnavailable ? "Repository sync failed. This is the last successfully read checkpoint."
      : i.status === "unknown" ? "Incomplete or inconsistent audit boundaries need verification. Recorded evidence remains available below." : "";
  return (
    <>
      <BackLink params={params} />
      <PageHeading title={i.title} eyebrow="INTENT CHECKPOINT" actions={<StateBadge state={i.status} />}
        description={<>{i.repositoryName}<GithubLink href={i.links?.repository} what={`${i.repositoryName} repository`} /> · {i.branch}<GithubLink href={i.links?.branch} what={`${i.branch} branch`} /></>} />
      {warning ? <div className="info-strip warning"><div>{warning}</div></div> : null}
      <div className="checkpoint-strip"><span>Audit committed <strong>{date(i.publication.at)}</strong></span><ShortSha sha={i.publication.sha ?? ""} /><GithubLink href={i.publication.links?.commit} what="audit commit" />{i.demo ? <Badge color="blue">Demo audit</Badge> : null}<span>{num(i.eventCount)} audit events</span></div>
      <div className="intent-space-context"><span>Workspace</span><WorkspaceLink workspace={workspace} qualified /><div className="context-repositories"><span>Repositories in scope</span>{i.repositoriesInScope?.length ? i.repositoriesInScope.map((r, index) => <span className="space-repo" key={index}>{r}</span>) : <span>Not listed in registry</span>}</div></div>
      {i.space ? <details className="space-native-context"><summary>Workflow context</summary><p>Native space: <SpaceLink space={i.space} /> · {i.space.directory}</p></details> : null}
      <div className="intent-group-memberships"><span>Initiatives</span>
        {i.initiatives?.length ? i.initiatives.map(g => <a key={g.id} href={href("initiative", { id: g.id, fromWorkspace: workspace?.id })}>{g.name}</a>) : <span>No initiatives in your view</span>}
        {canManageInitiatives(session) ? (
          <>
            {workspace ? <button className="ghost" onClick={() => dialogs.openLinker(workspace.id, i.intentId)}>＋ Link to initiative</button> : null}
            <button className="ghost" onClick={() => dialogs.openEditor(null, i.intentId, workspace?.id || "")}>＋ Create initiative with this intent</button>
          </>
        ) : null}
      </div>
      <div className="intent-phases">{i.phases.map((p, index) => (
        <div className={p.status} key={index}><span>{p.name}</span><strong>{PHASE_STATUS[p.status]}</strong><EvidenceButton ids={p.evidence} text="Evidence" onOpen={showEvidence} /></div>
      ))}</div>
      <DeliverySummary intent={i} />
      <div className="leadership-layout detail-layout">
        <div>
          <Card title="Status at this checkpoint" description="Recorded lifecycle state">
            <div className="checkpoint-summary">
              <div><span>Current stage</span><strong>{i.stage ? words(i.stage) : i.status === "completed" ? "Workflow completed" : "Not recorded"}</strong></div>
              <div><span>Sessions</span><strong>{num(i.sessionsRecorded)} recorded</strong></div>
            </div>
          </Card>
          <Card title="What needs attention" description={i.attention.length ? "Open items in the committed evidence" : "No outstanding items recorded"}>
            <div className="card-body"><AttentionCards intent={i} onOpen={openAttention} /></div>
          </Card>
          <UsageView intent={i} onOpenModal={openModal} onCloseModal={closeModal} onOpenFile={openFile} />
          <DeliverySections intent={i} onOpenEvidence={showEvidence} onOpenFile={openFile} onOpenAttention={openAttention} />
          <Card title="Sessions" description="Session boundaries are independent of workflow completion.">
            {i.sessions.length ? <SessionsTable rows={i.sessions} onOpenEvidence={showEvidence} /> : <div className="card-body"><p className="help">No session boundaries are recorded in this audit.</p></div>}
          </Card>
          <details className="card evidence-details"><summary>Audit evidence <span className="count">{num(i.eventCount)}</span><span>Inspect recorded events</span></summary>
            <Table headers={["Event", "Stage / unit", "Recorded at", "Added by", ""]}>
              {[...i.evidence].reverse().slice(0, 100).map(e => (
                <tr key={e.id}><td><strong>{words(e.type)}</strong></td><td>{e.stage || "—"}<span className="row-meta">{e.unit || ""}</span></td><td>{date(e.at)}</td><td>{e.actor ? <ActorChip actor={e.actor} /> : "—"}</td><td><EvidenceButton ids={[e.id]} text="Inspect" onOpen={showEvidence} /><GithubLink href={e.links?.line} what={`${words(e.type)} record`} /></td></tr>
              ))}
            </Table>
            {i.eventCount > 100 ? <p className="metric-note">Latest 100 events shown. Refer to the committed audit files for the full history.</p> : null}
          </details>
          {i.history.length ? (
            <Card title="Earlier workflow runs" description="Retained within this intent’s committed audit.">
              <div className="card-body">{i.history.map((h, index) => (
                <div className="decision-row" key={index}><div><IntentLink intent={h} extra={{ workflow: h.workflowId }}>{"Workflow started " + date(h.startedAt)}</IntentLink><p>{stateLabel(h.status)}</p></div></div>
              ))}</div>
            </Card>
          ) : null}
        </div>
        <aside className="portfolio-aside">
          <Card title="Published checkpoint" description="Three distinct clocks">
            <div className="card-body">
              <div className="checkpoint-time"><span>Last activity in the audit</span><strong>{date(i.lastEventAt)}</strong><p>When the recorded event happened.</p></div>
              <div className="checkpoint-time"><span>Audit committed to {i.branch}</span><strong>{date(i.publication.at)}</strong><p>{i.publication.subject}</p><ShortSha sha={i.publication.sha ?? ""} /></div>
              <div className="checkpoint-time"><span>Repository last synced</span><strong>{date(i.lastSynced)}</strong><p>When this dashboard last checked Git.</p></div>
              <p className="help">Code-only commits do not refresh the audit checkpoint.</p>
            </div>
          </Card>
          <Card title="Evidence coverage" description="Unavailable data stays unavailable.">
            <div className="card-body">
              {COVERAGE.map(f => <div className="key-value" key={f}><span>{words(f)}</span><Badge color={i.run.coverage[f] === "available" ? "green" : "gray"}>{words(i.run.coverage[f])}</Badge></div>)}
              <div className="key-value"><span>Tokens</span><Badge color={i.usage?.recorded ? "green" : "gray"}>{i.usage?.recorded ? "Recorded" : "Not recorded"}</Badge></div>
              {i.qualityCount ? (
                <>
                  <p className="help section-space">{num(i.qualityCount)} quality findings in this audit.</p>
                  <details><summary>View findings</summary>{i.run.findings.map((f, index) => <p className="quality-finding" key={index}>{f.message}</p>)}</details>
                </>
              ) : null}
            </div>
          </Card>
          <Card title="Committed source" description={`${num(i.files.length)} audit file${i.files.length === 1 ? "" : "s"}`}>
            <div className="card-body file-list">
              <p className="help">Audit repository: {i.repositoryName}</p>
              {i.files.map((f, index) => <span key={index}><code>{f.path}</code><GithubLink href={f.links?.file} what={f.path} /></span>)}
              <p className="help section-space">Snapshot read at <ShortSha sha={i.head ?? ""} /><GithubLink href={i.links?.commit} what="snapshot commit" />.</p>
              {i.nativeIntentId ? <><p className="help section-space">Native intent ID</p><code>{i.nativeIntentId}</code></> : null}
              {i.registryPath ? <><p className="help section-space">Scope from committed registry</p><code>{i.registryPath}</code></> : null}
              <p className="help section-space">Declared scope can span several code repositories. The audit is published here.</p>
            </div>
          </Card>
        </aside>
      </div>
    </>
  );
}

export function IntentCheckpointView() {
  const { params, setDetail } = usePortfolioApp();
  const workflow = params.get("workflow");
  const path = "/api/leadership/intents/" + encodeURIComponent(String(params.get("id"))) + (workflow ? "?workflow=" + encodeURIComponent(workflow) : "");
  const intent = useViewData<IntentCheckpointDetail>("intent", params.toString(), () => api<IntentCheckpointDetail>(path));
  // `detail = i`: the workspace sidebar and the breadcrumbs resolve the
  // intent's workspace through it.
  useEffect(() => { setDetail(intent); }, [intent, setDetail]);
  return intent ? <IntentCheckpoint intent={intent} /> : <Loading />;
}
