// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
// Interview coaching: turns an intent's committed AI-DLC audit into evidence a
// person can use to talk about the work they did in a repo-based or AI-assisted
// interview. Deterministic: no model call, no scoring. Every item links to the
// audit line it came from, so the story can be checked against the record.
import type { AuditEvent, Snapshot } from "./model.ts";

export type CoachingSignalId =
  | "framing" | "plan_first" | "verification" | "judgement" | "directing_ai" | "course_correction";

export interface CoachingSignal {
  id: CoachingSignalId;
  name: string;
  why: string;
  prompts: string[];
}

// The signals interviewers grade in AI-assisted, repo-based rounds, phrased as
// questions a candidate is asked about work they have already done.
export const COACHING_SIGNALS: CoachingSignal[] = [
  { id: "framing", name: "Framing an ambiguous problem",
    why: "Interviewers check that you clarify before you build.",
    prompts: ["What was unclear at the start, and how did you pin it down?",
      "Which question changed the direction of the work?"] },
  { id: "plan_first", name: "Plan before code",
    why: "Strong candidates write a short spec or plan before prompting an AI to write code.",
    prompts: ["Walk me through your plan before any code was written.",
      "How did you break the work into pieces?"] },
  { id: "verification", name: "Owning and checking AI output",
    why: "You are expected to read, test and challenge what the AI produced.",
    prompts: ["Tell me about a time you caught a problem in AI-generated work.",
      "How did you know the result was correct?"] },
  { id: "judgement", name: "Architectural judgement",
    why: "Design choices, trade-offs and boundaries show seniority.",
    prompts: ["What trade-off did you make, and what did you reject?",
      "Which decision would be hardest to reverse, and why did you make it?"] },
  { id: "directing_ai", name: "Directing AI agents",
    why: "Fluency means giving agents narrow, well-briefed tasks, not one-shot prompts.",
    prompts: ["How did you split work between yourself and the AI?",
      "Describe a task you handed to an agent and how you briefed it."] },
  { id: "course_correction", name: "Course correction and learning",
    why: "Showing what you changed after feedback signals ownership.",
    prompts: ["When did you send work back, and what changed?",
      "What rule or practice did you adopt as a result?"] }
];

const PLANNING_STAGES = new Set([
  "intent-capture", "feasibility", "scope-definition", "requirements-analysis", "user-stories",
  "units-generation", "delivery-planning", "practices-discovery"
]);
const DESIGN_STAGES = new Set([
  "domain-design", "contract-design", "functional-design", "nfr-requirements", "nfr-design",
  "infrastructure-design", "rough-mockups", "refined-mockups"
]);

// Which signal an event supports. One event supports at most one signal, so
// counts are never inflated by double counting.
export function classify(event: AuditEvent): CoachingSignalId | null {
  const type = event.type.toUpperCase();
  const stage = event.stage ?? "";
  if (type === "GATE_REJECTED" || type === "RULE_LEARNED" || type === "PRACTICES_AFFIRMED" ||
    type === "STAGE_REVISED" || type === "CHANGE_ACCEPTED") return "course_correction";
  if (type === "REVIEW_COMPLETED" || type === "SENSOR_FAILED" || type === "SENSOR_OVERRIDE" ||
    type === "BUILD_FAILED" || type === "TESTS_FAILED") return "verification";
  if (type === "SUBAGENT_DISPATCHED") return "directing_ai";
  if (type === "QUESTION_ANSWERED" || type === "SUMMARY_CONFIRMATION_RECORDED") return "framing";
  if (type === "DECISION_RECORDED") return DESIGN_STAGES.has(stage) ? "judgement" : "framing";
  if (type === "PLAN_APPROVED" || (type === "GATE_APPROVED" && PLANNING_STAGES.has(stage))) return "plan_first";
  if (type === "GATE_APPROVED" && DESIGN_STAGES.has(stage)) return "judgement";
  return null;
}

const DETAIL_KEYS = ["Decision", "Details", "Answer", "Choice", "Verdict", "Reason", "Feedback",
  "Summary", "Rule", "Agent", "Request", "User Input", "Options"];

// The most useful human-readable field of an event, shortened for display.
export function detail(event: AuditEvent): string | null {
  const keys = Object.keys(event.fields);
  for (const wanted of DETAIL_KEYS) {
    const key = keys.find(k => k.toLowerCase() === wanted.toLowerCase());
    const value = key ? event.fields[key]?.trim() : "";
    if (value) return value.length > 280 ? value.slice(0, 277) + "..." : value;
  }
  return null;
}

export interface CoachingItem {
  signal: CoachingSignalId;
  type: string;
  stage: string | null;
  at: string | null;
  detail: string | null;
  ref: AuditEvent["ref"];
}

export interface CoachingReport {
  intent: { id: string; title: string };
  signals: Array<CoachingSignal & { count: number; items: CoachingItem[]; stages: string[] }>;
  strongest: CoachingSignalId | null;
  gaps: CoachingSignalId[];
  story: { situation: string; actions: string[]; result: string } | null;
  totalEvidence: number;
}

const ITEMS_PER_SIGNAL = 12;

export function coachingReport(snapshot: Snapshot): CoachingReport {
  const bySignal = new Map<CoachingSignalId, CoachingItem[]>(COACHING_SIGNALS.map(s => [s.id, []]));
  for (const event of snapshot.events) {
    const signal = classify(event);
    if (!signal) continue;
    bySignal.get(signal)!.push({ signal, type: event.type, stage: event.stage, at: event.at,
      detail: detail(event), ref: event.ref });
  }
  const signals = COACHING_SIGNALS.map(signal => {
    const all = bySignal.get(signal.id)!;
    return { ...signal, count: all.length, items: all.slice(0, ITEMS_PER_SIGNAL),
      stages: [...new Set(all.flatMap(item => item.stage ? [item.stage] : []))] };
  });
  const ranked = signals.filter(s => s.count > 0).sort((a, b) => b.count - a.count);
  const total = signals.reduce((n, s) => n + s.count, 0);
  const completed = snapshot.events.filter(e => e.type === "STAGE_COMPLETED").length;
  const story = total === 0 ? null : {
    situation: `Intent "${snapshot.intent.title}": ${completed} stage${completed === 1 ? "" : "s"} completed in the recorded workflow.`,
    actions: ranked.slice(0, 3).map(s => `${s.name}: ${s.count} recorded moment${s.count === 1 ? "" : "s"}` +
      (s.stages.length ? ` across ${s.stages.slice(0, 3).join(", ")}` : "") + "."),
    result: "Add the outcome in your own words: what shipped, what you measured, and what you would change."
  };
  return {
    intent: { id: snapshot.intent.id, title: snapshot.intent.title },
    signals,
    strongest: ranked[0]?.id ?? null,
    gaps: signals.filter(s => s.count === 0).map(s => s.id),
    story,
    totalEvidence: total
  };
}
