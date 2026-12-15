// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
// Ported from portfolio/web/delivery-view.js. That module held no innerHTML of
// its own: it returned HTML strings that repository-app.js and intent-views.js
// assigned, so every value it interpolated was parsed as markup by the caller.
// Here the markup is elements. The esc() helper is deliberately gone — JSX
// interpolation produces text nodes, so escaping is React's job and doing it by
// hand would double-encode (&amp;lt; where the reader should see <).
//
// Class names, element order, ARIA attributes and text are preserved
// byte-for-byte because portfolio/web/delivery-view.css is the contract with
// this markup (e.g. `.delivery-metric > strong > span`,
// `.delivery-milestones > li > .delivery-text-button`,
// `.delivery-panel .card-head p`).
//
// The local words() at line 7 of the source is the case-preserving,
// blank-when-empty variant, so this file imports wordsOrBlank from ../format.
// Plain words() lower-cases first and answers "Not recorded" for an empty
// value: it would render the recorded `STAGE_COMPLETED` as "Stage Completed"
// and turn an unrecorded stage into text where the source showed nothing. The
// unit-cell tooltips that portfolio/scripts/verify-delivery-browser.mjs selects
// on (`button[title*="Build And Test"]`) are built from it.
//
// Old export → new export:
//   compactDelivery(intent)        → <CompactDelivery intent={…} />
//   renderDeliverySummary(intent)  → <DeliverySummary intent={…} />
//   renderDeliverySections(intent) → <DeliverySections intent={…} … />
//   createDeliveryView({ api, modal, getIntent }).handleClick
//     → useDeliveryView({ api, intent, onOpenModal, onCloseModal }).openFile,
//       which is also what UsageView.tsx's onOpenFile prop wants
//
// data-delivery-unit, data-readiness, data-delivery-question,
// data-delivery-review and data-attention-intent / -item / -workflow stay on
// the elements that carry them: they identify a row, not an action, and the
// browser checks in portfolio/scripts/verify-delivery-browser.mjs select on
// `[data-delivery-unit=…]` and `[data-readiness=…]`, while
// verify-attention-browser.mjs and scripts/capture-readme.mjs select on
// `[data-attention-intent]`. Those scripts run outside `bun test`, so losing
// one would leave the suite green. The attributes that existed only to be read
// back by repository-app.js's document-level click listener (data-evidence,
// data-delivery-file, data-delivery-line, data-delivery-page, data-action) are
// gone, replaced by onClick.
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Badge, CardTitle } from "../chrome/Primitives";
import { ActorChip, GithubLink, type ActorInfo, type RecordLinks } from "../chrome/Attribution";
import type { ModalRequest } from "../chrome/Modal";
import { date, num, wordsOrBlank } from "../format";
import type { AttentionOpen } from "./AttentionView";
import { CompactTokenUsage, TokenMetric, type UsageIntent } from "./UsageView";

export type DeliveryCellStatus =
  | "completed" | "in_progress" | "awaiting_approval" | "revising" | "blocked" | "skipped" | "not_recorded";

const states: Record<DeliveryCellStatus, string> = {
  completed: "Complete", in_progress: "In progress", awaiting_approval: "Awaiting approval",
  revising: "Changes requested", blocked: "Blocked", skipped: "Out of scope", not_recorded: "No event yet",
};
/** Matrix columns, in the order deliveryProgress() fills each unit's cells. */
const stages: readonly (readonly [string, string])[] = [
  ["functional-design", "Design"], ["nfr-requirements", "NFR req."], ["nfr-design", "NFR design"],
  ["infrastructure-design", "Infra"], ["code-generation", "Code"], ["build-and-test", "Build & test"],
  ["ci-pipeline", "CI"],
];
const readinessNames: Record<string, string> = {
  "code-generation": "Code", "build-and-test": "Build & test", "ci-pipeline": "CI",
};
const cellGlyphs: Record<string, string> = {
  completed: "✓", in_progress: "▶", awaiting_approval: "?", revising: "↻", blocked: "!", skipped: "n/a",
};

/** Whole hours, days past a day, or null when nothing was recorded. */
const age = (at: string | null | undefined): string | null => {
  if (!at) return null;
  const hours = Math.max(0, Math.floor((Date.now() - Date.parse(at)) / 3_600_000));
  return Number.isFinite(hours) ? hours >= 24 ? `${Math.floor(hours / 24)}d` : hours ? `${hours}h` : "<1h" : null;
};

export interface DeliveryCounts {
  unitsTotal: number | null; unitsBuilt: number; unitsInProgress: number;
  unitsNeedingAttention: number; unitsRemaining: number;
  stagesTotal: number | null; stagesCompleted: number; stagesSkipped: number;
  openQuestions: number; questionsRecorded: number; oldestQuestionAt: string | null;
  openApprovals: number; oldestWaitAt: string | null;
  reviewsNeedingChanges: number; reviewPasses: number; revisionCycles: number;
}

/** One stage of one unit, as deliveryCell() recorded it. */
export interface DeliveryCell { stage: string; status: DeliveryCellStatus; evidence: string[] }

export interface DeliveryUnit {
  id: string; name: string; kind: string | null; planned: boolean; cells: DeliveryCell[];
}

export interface DeliveryReadiness {
  stage: string; status: DeliveryCellStatus; unitsCompleted: number; unitsTotal: number | null;
}

export interface DeliveryOption { key: string; text: string }

export interface DeliveryQuestion {
  id: string; key: string; title: string; context: string; options: DeliveryOption[];
  answer: string | null; owner: string | null; stage: string | null; unit: string | null;
  since: string | null; path: string; line: number; status: "answered" | "open" | "closed";
  actor?: ActorInfo; links?: RecordLinks;
}

export interface DeliveryFinding {
  id: string; severity: string; location: string; description: string; action: string; status: string;
}

export interface DeliveryReview {
  id: string; stage: string | null; unit: string | null; reviewer: string; verdict: string;
  at: string | null; evidence: string[]; iteration: string | null; needsChanges: boolean;
  resolved: boolean; record: { findings: DeliveryFinding[] } | null; sourcePath: string | null;
  current: boolean; pendingRecheck: boolean;
}

export interface DeliveryMilestone {
  id: string; kind: string; title: string; at: string | null; unit: string | null; evidence: string[];
  actor?: ActorInfo; links?: RecordLinks;
}

/** A committed file this view can open, from the intent's evidence. */
export interface DeliveryFile { id: string; path: string; commit: string; links?: RecordLinks }

export interface DeliveryChanges {
  kind: "first" | "updated" | "new_workflow";
  from: { commit: string; at: string } | null;
  commit: string;
  events: DeliveryMilestone[];
  questionsAnswered: number; questionsOpened: number;
  unitsAdded: number | null; planAdded: boolean;
  links?: RecordLinks;
}

export interface DeliveryDetail {
  units: DeliveryUnit[]; readiness: DeliveryReadiness[];
  questions: DeliveryQuestion[]; openQuestions: DeliveryQuestion[];
  reviews: DeliveryReview[];
  plans: { units: { path: string; line: number } | null; stages: { path: string; line: number } | null };
  milestones: DeliveryMilestone[]; files: DeliveryFile[];
}

/** The attention item a question card links through to, if one is open for it. */
export interface DeliveryAttentionItem { id: string; kind: string; key?: string }

/** A portfolio row: enough for the compact line and the summary tiles. */
export interface DeliveryIntent extends UsageIntent {
  delivery: DeliveryCounts | null;
  unitsObserved?: number;
}

/** The intent checkpoint, where the panels and the file dialog read. */
export interface DeliveryIntentDetail extends DeliveryIntent {
  intentId: string;
  workflowId: string;
  delivery: DeliveryCounts;
  attention: DeliveryAttentionItem[];
  changes: DeliveryChanges | null;
  deliveryDetail: DeliveryDetail | null;
}

/** Opens one committed audit event, as data-evidence did. */
export type DeliveryOpenEvidence = (eventId: string) => void;
/** Opens a committed file, optionally at a line, as data-delivery-file did. */
export type DeliveryOpenFile = (fileId: string, line?: number | null) => void;
/** `api()` from ../api, injected the way the old factory took it. */
export type DeliveryApi = <T>(path: string) => Promise<T>;

/**
 * The panel shell, previously panel(title, subtitle, body, extra). Card from
 * ../chrome/Primitives renders the same structure but only ever class "card":
 * it cannot also carry "delivery-panel", which `.delivery-panel .card-head p`,
 * `.delivery-panel-note` and the verify script's `.delivery-panel` locator all
 * need. Identical classes outrank reuse, so this one is hand-rolled.
 */
function DeliveryPanel({ title, description, extra, children }: {
  title: ReactNode; description: ReactNode; extra?: ReactNode; children?: ReactNode;
}) {
  return (
    <section className="card delivery-panel">
      <div className="card-head"><div><h2>{title}</h2><p>{description}</p></div>{extra}</div>
      {children}
    </section>
  );
}

/** Was evidence(ids, label): the last recorded event wins, as before. */
function EvidenceButton({ ids, label = "View event", onOpenEvidence }: {
  ids: string[] | undefined; label?: string; onOpenEvidence: DeliveryOpenEvidence;
}) {
  const id = ids?.at(-1);
  if (id === undefined) return null;
  return <button className="delivery-text-button" onClick={() => onOpenEvidence(id)}>{label} ↗</button>;
}

/** The API path of one committed delivery file, each id encoded as a segment. */
export const deliveryFilePath = (intentId: string, fileId: string): string =>
  `/api/leadership/intents/${encodeURIComponent(intentId)}/files/${encodeURIComponent(fileId)}`;

/**
 * Resolves a referenced path to one committed file. An exact path match wins;
 * otherwise a "/"-suffix match is accepted only when exactly one file has it,
 * so two files sharing a basename leave the reference unresolved.
 */
export function resolveFileByPath<F extends { path: string }>(files: readonly F[], path: string): F | undefined {
  const exact = files.find(file => file.path === path);
  if (exact) return exact;
  const bySuffix = files.filter(file => file.path.endsWith("/" + path));
  return bySuffix.length === 1 ? bySuffix[0] : undefined;
}

/** Was sourceButton(intent, path, label, line). */
function SourceButton({ detail, path, label = "Read source", line = null, onOpenFile }: {
  detail: DeliveryDetail; path: string | null | undefined; label?: string; line?: number | null;
  onOpenFile: DeliveryOpenFile;
}) {
  if (!path) return null;
  const file = resolveFileByPath(detail.files, path);
  if (!file) return null;
  return (
    <button className="delivery-text-button" onClick={() => onOpenFile(file.id, line)}>{label} ↗</button>
  );
}

/** Was unitNumber(intent). */
function UnitNumber({ intent }: { intent: DeliveryIntent }) {
  const data = intent.delivery;
  if (!data || (data.unitsTotal == null && !intent.unitsObserved)) return <>—</>;
  if (data.unitsTotal == null) return <>{num(data.unitsBuilt)}</>;
  return <>{num(data.unitsBuilt)} <span>/ {num(data.unitsTotal)}</span></>;
}

/** Was unitBar(data). Segment widths and the x cursor are computed as before. */
function UnitBar({ data }: { data: DeliveryCounts }) {
  const total = data.unitsTotal;
  if (!total) return null;
  const segments: readonly (readonly [string, number])[] = [
    ["built", data.unitsBuilt], ["working", data.unitsInProgress],
    ["blocked", data.unitsNeedingAttention], ["remaining", data.unitsRemaining],
  ];
  let x = 0;
  return (
    <svg className="delivery-unit-bar" viewBox="0 0 1000 5" preserveAspectRatio="none" role="img"
      aria-label={`${data.unitsBuilt} built, ${data.unitsInProgress} in progress, ${data.unitsNeedingAttention} need attention, ${data.unitsRemaining} remaining`}>
      {segments.filter(([, count]) => count).map(([kind, count]) => {
        const start = x, width = 1000 * Number(count) / total;
        x += width;
        return <rect className={kind} key={kind} x={start} y={0} width={Math.max(1, width - 3)} height={5} rx={1.5} />;
      })}
    </svg>
  );
}

/** The inline delivery line on a portfolio row. Was compactDelivery(intent). */
export function CompactDelivery({ intent }: { intent: DeliveryIntent }) {
  const data = intent.delivery;
  if (!data) return null;
  const units = data.unitsTotal != null ? `${num(data.unitsBuilt)}/${num(data.unitsTotal)} units built`
    : intent.unitsObserved ? `${num(data.unitsBuilt)} units built` : "";
  const questionAge = age(data.oldestQuestionAt), waitAge = age(data.oldestWaitAt);
  const waiting = data.openQuestions
    ? `${num(data.openQuestions)} question${data.openQuestions === 1 ? "" : "s"} waiting${questionAge ? " · " + questionAge : ""}`
    : data.openApprovals
      ? `${num(data.openApprovals)} approval${data.openApprovals === 1 ? "" : "s"} waiting${waitAge ? " · " + waitAge : ""}`
      : "";
  const reviews = data.reviewsNeedingChanges
    ? `${num(data.reviewsNeedingChanges)} review${data.reviewsNeedingChanges === 1 ? " needs" : "s need"} changes`
    : "";
  return (
    <div className="delivery-compact">
      {units ? <><span className="delivery-compact-units">{units}</span><UnitBar data={data} /></> : null}
      {waiting ? <span className="delivery-compact-wait">{waiting}</span> : null}
      {reviews ? <span className="delivery-compact-review">{reviews}</span> : null}
      <CompactTokenUsage usage={intent.usage} />
    </div>
  );
}

/** The four delivery tiles plus the token tile. Was renderDeliverySummary(intent). */
export function DeliverySummary({ intent }: { intent: DeliveryIntent }) {
  const data = intent.delivery;
  if (!data) return null;
  const waitAge = age(data.oldestWaitAt);
  return (
    <section className="delivery-summary" aria-label="Delivery summary">
      <article className="delivery-metric"><span>Units built</span><strong><UnitNumber intent={intent} /></strong><UnitBar data={data} />
        <p>{data.unitsTotal != null
          ? `${num(data.unitsInProgress)} in progress · ${num(data.unitsRemaining)} remaining${data.unitsNeedingAttention ? ` · ${num(data.unitsNeedingAttention)} need attention` : ""}`
          : "Planned total not recorded"}</p></article>
      <article className="delivery-metric"><span>Stages completed</span><strong>{num(data.stagesCompleted)}{data.stagesTotal != null ? <>{" "}<span>/ {num(data.stagesTotal)}</span></> : null}</strong>
        <p>{data.stagesTotal != null ? `${num(data.stagesSkipped)} excluded by scope` : "Planned total not recorded"}</p></article>
      <article className={`delivery-metric ${data.openQuestions || data.openApprovals ? "waiting" : ""}`}><span>Waiting on input</span><strong>{data.questionsRecorded ? num(data.openQuestions) : "—"} <span>questions</span></strong>
        <p>{!data.questionsRecorded ? <>Question count not recorded<br /></> : null}{num(data.openApprovals)} open approval{data.openApprovals === 1 ? "" : "s"}{waitAge ? ` · oldest ${waitAge}` : ""}</p></article>
      <article className={`delivery-metric ${data.reviewsNeedingChanges ? "reviewing" : ""}`}><span>Reviews needing changes</span><strong>{num(data.reviewsNeedingChanges)}</strong>
        <p>{num(data.reviewPasses)} review round{data.reviewPasses === 1 ? "" : "s"} · {num(data.revisionCycles)} revision cycle{data.revisionCycles === 1 ? "" : "s"}</p></article>
      <TokenMetric intent={intent} />
    </section>
  );
}

/**
 * Units and readiness. Was renderUnits(intent). The matrix keeps its own
 * wrapper rather than Table from ../chrome/Primitives: that primitive renders
 * class "table-wrap" and a bare <table>, with no room for
 * "delivery-matrix-wrap", "delivery-matrix", the scroll region's role, label
 * and tabIndex, or the two-line row headers the delivery matrix uses.
 */
function DeliveryUnits({ intent, detail, onOpenEvidence, onOpenFile }: {
  intent: DeliveryIntentDetail; detail: DeliveryDetail;
  onOpenEvidence: DeliveryOpenEvidence; onOpenFile: DeliveryOpenFile;
}) {
  const data = intent.delivery;
  return (
    <DeliveryPanel title="Units and delivery readiness" description="Code completion, testing, and CI are tracked separately.">
      <div className="delivery-readiness">
        {detail.readiness.map(row => (
          <article data-readiness={row.stage} key={row.stage}>
            <span>{readinessNames[row.stage]}</span>
            <strong className={row.status}>{row.status === "completed" ? "Stage complete" : states[row.status]}</strong>
            <small>{detail.units.length
              ? `${num(row.unitsCompleted)}${row.unitsTotal != null ? ` / ${num(row.unitsTotal)}` : ""} units complete`
              : "No unit activity recorded"}</small>
          </article>
        ))}
      </div>
      {detail.units.length ? (
        <div className="table-wrap delivery-matrix-wrap" tabIndex={0} role="region" aria-label="Unit delivery stages">
          <table className="delivery-matrix">
            <thead><tr><th scope="col">Unit</th>{stages.map(([stage, name]) => <th scope="col" key={stage}>{name}</th>)}</tr></thead>
            <tbody>
              {detail.units.map(unit => (
                <tr data-delivery-unit={unit.id} key={unit.id}>
                  <th scope="row"><strong>{unit.name}</strong><span>{unit.kind || ""}{!unit.planned && data.unitsTotal != null ? " · outside current plan" : ""}</span></th>
                  {unit.cells.map(cell => {
                    const event = cell.evidence.at(-1);
                    return (
                      <td key={cell.stage}>{event !== undefined ? (
                        <button className={`delivery-cell ${cell.status}`} onClick={() => onOpenEvidence(event)}
                          title={unit.name + " · " + wordsOrBlank(cell.stage) + ": " + states[cell.status]}>
                          {cellGlyphs[cell.status] || "—"}<span>{states[cell.status]}</span>
                        </button>
                      ) : (
                        <span className={`delivery-cell ${cell.status}`} title={states[cell.status]}>—<span>{states[cell.status]}</span></span>
                      )}</td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="delivery-empty">No unit plan or unit activity has been committed for this intent.</p>
      )}
      <div className="delivery-panel-note"><span>Units built counts completed code generation. Select a cell to read its audit event.</span>
        <SourceButton detail={detail} path={detail.plans.units?.path} label="Read unit plan" line={detail.plans.units?.line} onOpenFile={onOpenFile} />
        <SourceButton detail={detail} path={detail.plans.stages?.path} label="Read stage scope" line={detail.plans.stages?.line} onOpenFile={onOpenFile} />
      </div>
    </DeliveryPanel>
  );
}

/** One milestone. Was the row() helper inside renderChanges(). */
function MilestoneRow({ event, onOpenEvidence }: { event: DeliveryMilestone; onOpenEvidence: DeliveryOpenEvidence }) {
  return (
    <li><span className={`delivery-milestone-dot ${event.kind}`}></span><div><strong>{event.title}</strong><small>{date(event.at)}{event.unit ? " · " + event.unit : ""}</small>{event.actor ? <span className="record-by"><ActorChip actor={event.actor} /></span> : null}</div><EvidenceButton ids={event.evidence} onOpenEvidence={onOpenEvidence} /><GithubLink href={event.links?.line} what={event.title} /></li>
  );
}

/** Was renderChanges(intent). */
function DeliveryChangesPanel({ intent, detail, onOpenEvidence }: {
  intent: DeliveryIntentDetail; detail: DeliveryDetail; onOpenEvidence: DeliveryOpenEvidence;
}) {
  const changes = intent.changes;
  const first = !changes || changes.kind === "first";
  const events = changes && !first ? changes.events : detail.milestones;
  const recent = [...events].reverse();
  const notes: string[] = [];
  if (changes?.questionsAnswered) notes.push(`${num(changes.questionsAnswered)} question${changes.questionsAnswered === 1 ? "" : "s"} answered`);
  if (changes?.questionsOpened) notes.push(`${num(changes.questionsOpened)} new question${changes.questionsOpened === 1 ? "" : "s"}`);
  if (changes?.unitsAdded) notes.push(`${num(changes.unitsAdded)} unit${changes.unitsAdded === 1 ? "" : "s"} added to plan`);
  if (changes?.planAdded) notes.push("Unit plan published");
  const subtitle = !changes || first ? "Latest delivery milestones at the first checkpoint collected here."
    : changes.kind === "new_workflow" ? "A new workflow started for this intent."
      : `Newly reported since the previous checkpoint · ${date(changes.from?.at)}`;
  return (
    <DeliveryPanel title={first ? "Recent progress" : "What changed"} description={subtitle}>
      <div className="card-body">
        {notes.length ? <div className="delivery-change-notes">{notes.map(note => <span key={note}>{note}</span>)}</div> : null}
        {recent.length ? (
          <ol className="delivery-milestones">
            {recent.slice(0, 5).map(event => <MilestoneRow event={event} key={event.id} onOpenEvidence={onOpenEvidence} />)}
          </ol>
        ) : !notes.length ? <p className="help">No new delivery milestones at this checkpoint.</p> : null}
        {recent.length > 5 ? (
          <details className="delivery-more"><summary>Show {num(recent.length - 5)} more milestones</summary>
            <ol className="delivery-milestones">
              {recent.slice(5).map(event => <MilestoneRow event={event} key={event.id} onOpenEvidence={onOpenEvidence} />)}
            </ol>
          </details>
        ) : null}
        {!first && changes?.from
          ? <p className="delivery-checkpoint-range">Compared <code>{changes.from.commit.slice(0, 8)}</code> → <code>{changes.commit.slice(0, 8)}</code> <GithubLink href={changes.links?.compare} what="comparison of these checkpoints" /></p>
          : null}
      </div>
    </DeliveryPanel>
  );
}

/**
 * Was questionCard(intent, question, answered). The "See why →" button keeps
 * the delivery-text-button class the source gave it rather than reusing
 * AttentionTrigger from ./AttentionView, which renders class
 * "attention-trigger" and its own label markup.
 */
function QuestionCard({ intent, detail, question, answered = false, onOpenAttention, onOpenFile }: {
  intent: DeliveryIntentDetail; detail: DeliveryDetail; question: DeliveryQuestion; answered?: boolean;
  onOpenAttention: AttentionOpen; onOpenFile: DeliveryOpenFile;
}) {
  const item = intent.attention.find(item => item.kind === "question" && item.key === question.id);
  const since = age(question.since);
  return (
    <article className={`delivery-question ${answered ? "answered" : ""}`} data-delivery-question={question.id}>
      <div className="delivery-question-head"><span className="delivery-question-key">{question.key}</span><h3>{question.title}</h3>{answered ? <Badge color="green">Answered</Badge> : <Badge color="amber">Waiting</Badge>}</div>
      {question.context ? <p className="delivery-question-context">{question.context}</p> : null}
      {question.options.length ? (
        <div className="delivery-options">
          {question.options.map(option => <div key={option.key}><b>{option.key}</b><p>{option.text}</p></div>)}
        </div>
      ) : null}
      {answered ? <p className="delivery-answer"><strong>Recorded answer</strong>{question.answer}</p> : null}
      <div className="delivery-question-meta"><span>{wordsOrBlank(question.stage)}{question.unit ? " · " + question.unit : ""}</span>
        <span>Owner: <strong>{question.owner || "Not recorded"}</strong></span>{since ? <span>{answered ? "Asked " + date(question.since) : `Waiting ${since} · asked ${date(question.since)}`}</span> : null}
        {question.actor ? <span>{answered ? "Recorded by" : "Last updated by"} <ActorChip actor={question.actor} /></span> : null}</div>
      <div className="delivery-item-actions"><SourceButton detail={detail} path={question.path} label="Read questions file" line={question.line} onOpenFile={onOpenFile} />
        <GithubLink href={question.links?.line} what={`${question.key} audit record`} />
        <GithubLink href={question.links?.file} what={`${question.key} questions file`} />
        {item ? (
          <button className="delivery-text-button" data-attention-intent={intent.intentId}
            data-attention-item={item.id} data-attention-workflow={intent.workflowId}
            onClick={() => onOpenAttention(intent.intentId, item.id, intent.workflowId)}>See why →</button>
        ) : null}</div>
    </article>
  );
}

/** Was renderQuestions(intent). */
function DeliveryQuestions({ intent, detail, onOpenAttention, onOpenFile }: {
  intent: DeliveryIntentDetail; detail: DeliveryDetail;
  onOpenAttention: AttentionOpen; onOpenFile: DeliveryOpenFile;
}) {
  const open = detail.openQuestions, answered = detail.questions.filter(question => question.status === "answered");
  return (
    <DeliveryPanel
      title={<CardTitle count={open.length}>Open questions{" "}</CardTitle>}
      description="The questions and options saved by the team. Answers are recorded through the workflow."
    >
      <div className="card-body">
        {open.length
          ? open.map(question => (
            <QuestionCard intent={intent} detail={detail} question={question} key={question.id}
              onOpenAttention={onOpenAttention} onOpenFile={onOpenFile} />
          ))
          : <p className="help">{intent.delivery.questionsRecorded
            ? "No unanswered questions in the current stage’s committed question files."
            : "No readable questions have been committed for this intent."}</p>}
        {answered.length ? (
          <details className="delivery-more"><summary>Answered questions · {num(answered.length)}</summary>
            {answered.map(question => (
              <QuestionCard intent={intent} detail={detail} question={question} answered key={question.id}
                onOpenAttention={onOpenAttention} onOpenFile={onOpenFile} />
            ))}
          </details>
        ) : null}
      </div>
    </DeliveryPanel>
  );
}

/** Was reviewCard(intent, review, earlier). */
function ReviewCard({ detail, review, earlier = false, onOpenEvidence, onOpenFile }: {
  detail: DeliveryDetail; review: DeliveryReview; earlier?: boolean;
  onOpenEvidence: DeliveryOpenEvidence; onOpenFile: DeliveryOpenFile;
}) {
  const issue = review.needsChanges && !review.resolved && review.current;
  const findings = review.record?.findings ?? [];
  return (
    <article className={`delivery-review ${issue ? "needs-changes" : ""}`} data-delivery-review={review.id}>
      <div className="delivery-review-head"><div><h3>{wordsOrBlank(review.stage)}{review.unit ? " · " + review.unit : ""}</h3><p>{review.reviewer} · {date(review.at)}{review.iteration ? " · round " + review.iteration : ""}</p></div>
        <Badge color={issue ? "amber" : review.verdict === "READY" ? "green" : "gray"}>{earlier
          ? `Earlier · ${review.verdict}`
          : review.resolved && review.needsChanges ? "Stage later completed" : review.verdict}</Badge></div>
      {review.pendingRecheck ? <p className="delivery-review-pending">Another review has been requested; its result is not recorded yet.</p> : null}
      {findings.length ? (
        <div className="delivery-review-findings">
          {findings.map(finding => (
            <div key={finding.id}><span>{finding.id}{finding.severity ? " · " + finding.severity : ""} · {finding.status}</span><h4>{finding.description}</h4>{finding.location ? <code>{finding.location}</code> : null}<p><strong>Requested change:</strong> {finding.action}</p></div>
          ))}
        </div>
      ) : (
        <p className="help">{review.verdict === "READY"
          ? "The recorded review is READY."
          : "The audit records the verdict. Detailed findings are available when the review file is committed."}</p>
      )}
      <div className="delivery-item-actions"><EvidenceButton ids={review.evidence} label="Read review event" onOpenEvidence={onOpenEvidence} /><SourceButton detail={detail} path={review.sourcePath} label="Read review file" onOpenFile={onOpenFile} /></div>
    </article>
  );
}

/** Was renderReviews(intent). */
function DeliveryReviews({ intent, detail, onOpenEvidence, onOpenFile }: {
  intent: DeliveryIntentDetail; detail: DeliveryDetail;
  onOpenEvidence: DeliveryOpenEvidence; onOpenFile: DeliveryOpenFile;
}) {
  const current = detail.reviews.filter(review => review.current)
    .sort((a, b) => Number(b.needsChanges && !b.resolved) - Number(a.needsChanges && !a.resolved));
  const earlier = [...detail.reviews].reverse().filter(review => !review.current);
  return (
    <DeliveryPanel title="Reviews and rework"
      description={`${num(intent.delivery.reviewPasses)} review rounds · ${num(intent.delivery.revisionCycles)} approval revision cycles`}>
      <div className="card-body">
        {current.length
          ? current.map(review => (
            <ReviewCard detail={detail} review={review} key={review.id} onOpenEvidence={onOpenEvidence} onOpenFile={onOpenFile} />
          ))
          : <p className="help">No reviews have been recorded for this intent.</p>}
        {earlier.length ? (
          <details className="delivery-more"><summary>Earlier reviews · {num(earlier.length)}</summary>
            {earlier.map(review => (
              <ReviewCard detail={detail} review={review} earlier key={review.id} onOpenEvidence={onOpenEvidence} onOpenFile={onOpenFile} />
            ))}
          </details>
        ) : null}
      </div>
    </DeliveryPanel>
  );
}

export interface DeliverySectionsProps {
  intent: DeliveryIntentDetail;
  /** Was data-evidence, which repository-app.js read back to call showEvidence(). */
  onOpenEvidence: DeliveryOpenEvidence;
  /** Was data-delivery-file / data-delivery-line; useDeliveryView().openFile serves it. */
  onOpenFile: DeliveryOpenFile;
  /** Was data-attention-intent / -item / -workflow; useAttentionView().open serves it. */
  onOpenAttention: AttentionOpen;
}

/** The four delivery panels, in source order. Was renderDeliverySections(intent). */
export function DeliverySections({ intent, onOpenEvidence, onOpenFile, onOpenAttention }: DeliverySectionsProps) {
  const detail = intent.deliveryDetail;
  if (!detail) return null;
  return (
    <>
      <DeliveryChangesPanel intent={intent} detail={detail} onOpenEvidence={onOpenEvidence} />
      <DeliveryUnits intent={intent} detail={detail} onOpenEvidence={onOpenEvidence} onOpenFile={onOpenFile} />
      <DeliveryQuestions intent={intent} detail={detail} onOpenAttention={onOpenAttention} onOpenFile={onOpenFile} />
      <DeliveryReviews intent={intent} detail={detail} onOpenEvidence={onOpenEvidence} onOpenFile={onOpenFile} />
    </>
  );
}

/** One page of a committed file, from /files/:id. */
export interface DeliveryFilePage {
  lines: Array<{ number: number; text: string; shortened: boolean; highlight: boolean }>;
  firstLine: number; lastLine: number; totalLines: number;
  previousLine: number | null; nextLine: number | null; redacted: boolean; url: string | null;
}

/** The dialog head only the loaded file can name. */
interface DeliveryFileHead { title: ReactNode; description: ReactNode; footer: ReactNode }

type FileState =
  | { kind: "loading" }
  | { kind: "page"; page: DeliveryFilePage }
  | { kind: "error"; message: string };

/** One rendered page of a committed file. Was the body built inside page(). */
function DeliveryFileLines({ page, downloadHref, onPage }: {
  page: DeliveryFilePage; downloadHref: string; onPage: (start: number) => void;
}) {
  const previous = page.previousLine, next = page.nextLine;
  return (
    <>
      <div className="delivery-source-toolbar"><span>Lines {page.firstLine}–{page.lastLine} of {page.totalLines}{page.redacted ? " · sensitive text redacted" : ""}</span>
        <a href={downloadHref} download>Download file ↓</a>{page.url ? <a href={page.url} target="_blank" rel="noopener noreferrer">Open in repository ↗</a> : null}</div>
      <pre className="attention-file-lines delivery-source-lines" tabIndex={0} aria-label="Committed file content">{page.lines.map(line => (
        <span className={line.highlight ? "highlight" : ""} key={line.number}><b>{line.number}</b><code>{line.text}{line.shortened ? " … [line shortened]" : ""}</code></span>
      ))}</pre>
      <div className="attention-file-pagination">{previous ? <button onClick={() => onPage(previous)}>← Previous lines</button> : null}{next ? <button onClick={() => onPage(next)}>Next lines →</button> : null}</div>
    </>
  );
}

/**
 * The committed-file dialog body. The old page() rebuilt the whole dialog on
 * every read — the loading note, then the content, then the title, description
 * and footer that only the loaded file can name — and guarded a late response
 * with a request counter plus a `dialog.open` probe. The body stays mounted
 * here and owns its page, so unmounting it (Escape, the close button, or
 * another dialog taking the slot) cancels the read instead: a late response can
 * neither reopen a dismissed dialog nor overwrite a newer one. Paging keeps the
 * page already on screen until the next one arrives, as replacing the markup
 * after the fetch resolved used to.
 */
function DeliveryFileDialog({ intent, file, start: initialStart, api, onHead, onCloseModal }: {
  intent: DeliveryIntentDetail; file: DeliveryFile; start: number | null; api: DeliveryApi;
  onHead: (head: DeliveryFileHead) => void; onCloseModal: () => void;
}) {
  const [start, setStart] = useState<number | null>(initialStart);
  const [state, setState] = useState<FileState>({ kind: "loading" });

  const url = useCallback((suffix = "") => {
    const query = new URLSearchParams({ checkpoint: file.commit, workflow: intent.workflowId });
    return `${deliveryFilePath(intent.intentId, file.id)}?${query}${suffix}`;
  }, [file.commit, file.id, intent.intentId, intent.workflowId]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const page = await api<DeliveryFilePage>(url(start ? `&start=${encodeURIComponent(start)}` : ""));
        if (cancelled) return;
        setState({ kind: "page", page });
        onHead({
          title: file.path.split("/").at(-1),
          description: `${file.path} · ${file.commit.slice(0, 8)}`,
          footer: <button className="primary" onClick={onCloseModal}>Done</button>,
        });
      } catch (error) {
        if (cancelled) return;
        const message = error instanceof Error ? error.message : "This committed file is unavailable.";
        setState({ kind: "error", message });
        onHead({
          title: "File unavailable", description: message,
          footer: <button className="secondary" onClick={onCloseModal}>Close</button>,
        });
      }
    })();
    return () => { cancelled = true; };
  }, [api, url, start, file.path, file.commit, onHead, onCloseModal]);

  if (state.kind === "loading") return <p className="help">Reading the committed content…</p>;
  if (state.kind === "error") return <p className="help">The recorded audit evidence remains available on the intent.</p>;
  return <DeliveryFileLines page={state.page} downloadHref={url("&download=true")} onPage={setStart} />;
}

export interface DeliveryViewProps {
  api: DeliveryApi;
  /** Was getIntent(), consulted when a committed-file button was clicked. */
  intent: DeliveryIntentDetail;
  /** Declarative replacement for the old modal(title, description, bodyHtml, footerHtml). */
  onOpenModal: (request: ModalRequest) => void;
  /** Closes the dialog the footer button offers; the old markup used data-action="close". */
  onCloseModal: () => void;
}

/**
 * Was createDeliveryView({ api, modal, getIntent }), which returned a
 * handleClick() for the app's document-level listener to consult. The buttons
 * carry their own onClick now, so all this owes its caller is openFile() —
 * which is also the shape UsageView.tsx's onOpenFile prop expects, so the token
 * receipts keep reaching the same dialog.
 */
export function useDeliveryView({ api, intent, onOpenModal, onCloseModal }: DeliveryViewProps): { openFile: DeliveryOpenFile } {
  const openFile = useCallback<DeliveryOpenFile>((fileId, line) => {
    const file = intent.deliveryDetail?.files.find(file => file.id === fileId);
    if (!file) return;
    // The head is only knowable once the file has loaded, so the dialog hands
    // it back and this re-opens with it. Re-using the one body element is
    // deliberate: React sees the identical node, so the dialog keeps its page
    // and its in-flight read rather than remounting and re-reading the file.
    // The delivery-file-dialog variant stays on the failure notice too, because
    // the old code added that class when the dialog opened and only the dialog
    // closing took it off again.
    const slot: { body: ReactNode } = { body: null };
    const open = (head: DeliveryFileHead) => onOpenModal({
      title: head.title, description: head.description, body: slot.body, footer: head.footer,
      variant: "delivery-file-dialog",
    });
    slot.body = (
      <DeliveryFileDialog intent={intent} file={file} start={line ? Math.max(1, Number(line) - 3) : null}
        api={api} onHead={open} onCloseModal={onCloseModal} />
    );
    open({
      title: "Committed file", description: file.path,
      footer: <button className="secondary" onClick={onCloseModal}>Close</button>,
    });
  }, [api, intent, onOpenModal, onCloseModal]);
  return { openFile };
}
