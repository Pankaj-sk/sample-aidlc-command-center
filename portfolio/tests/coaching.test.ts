// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
import { describe, expect, test } from "bun:test";
import { classify, coachingReport, detail, COACHING_SIGNALS } from "../src/coaching.ts";
import type { AuditEvent, Snapshot } from "../src/model.ts";

let n = 0;
const ev = (type: string, stage: string | null, fields: Record<string, string> = {}): AuditEvent => ({
  id: "e" + ++n, type, at: "2026-12-01T10:00:00Z", stage, unit: null, session: null, fields,
  ref: { shard: "aidlc/spaces/default/intents/x/audit/a.md", line: n, blockHash: "h" + n }
});
const snap = (events: AuditEvent[]): Snapshot => ({
  schema: "aidlc-evidence/v1", project: { id: "p", name: "P" }, intent: { id: "i1", title: "Agentic Domains" },
  source: { id: "s", adapter: "native-audit/1.0", version: "1", label: "l" }, capturedAt: "2026-12-01T10:00:00Z",
  files: [], events, plans: [], coverage: {} as Snapshot["coverage"], findings: [], measurements: []
});

describe("coaching", () => {
  test("classifies events into one signal each", () => {
    expect(classify(ev("QUESTION_ANSWERED", "intent-capture"))).toBe("framing");
    expect(classify(ev("DECISION_RECORDED", "intent-capture"))).toBe("framing");
    expect(classify(ev("DECISION_RECORDED", "domain-design"))).toBe("judgement");
    expect(classify(ev("GATE_APPROVED", "scope-definition"))).toBe("plan_first");
    expect(classify(ev("GATE_APPROVED", "rough-mockups"))).toBe("judgement");
    expect(classify(ev("REVIEW_COMPLETED", "intent-capture"))).toBe("verification");
    expect(classify(ev("SUBAGENT_DISPATCHED", "practices-discovery"))).toBe("directing_ai");
    expect(classify(ev("GATE_REJECTED", "rough-mockups"))).toBe("course_correction");
    expect(classify(ev("SENSOR_PASSED", "intent-capture"))).toBeNull();
    expect(classify(ev("HUMAN_TURN", null))).toBeNull();
  });

  test("detail picks a readable field and shortens long text", () => {
    expect(detail(ev("DECISION_RECORDED", null, { decision: "Use a reseller registrar" }))).toBe("Use a reseller registrar");
    expect(detail(ev("X", null, {}))).toBeNull();
    const long = detail(ev("X", null, { Details: "a".repeat(400) }))!;
    expect(long.length).toBe(280);
    expect(long.endsWith("...")).toBe(true);
  });

  test("report groups evidence, finds strongest signal and gaps, keeps source refs", () => {
    const report = coachingReport(snap([
      ev("QUESTION_ANSWERED", "intent-capture", { Details: "Chat" }),
      ev("QUESTION_ANSWERED", "feasibility"),
      ev("DECISION_RECORDED", "domain-design", { Decision: "Hexagonal boundaries" }),
      ev("REVIEW_COMPLETED", "intent-capture", { Verdict: "READY" }),
      ev("STAGE_COMPLETED", "intent-capture"),
      ev("SENSOR_PASSED", "intent-capture")
    ]));
    expect(report.totalEvidence).toBe(4);
    expect(report.strongest).toBe("framing");
    expect(report.gaps).toEqual(["plan_first", "directing_ai", "course_correction"]);
    const framing = report.signals.find(s => s.id === "framing")!;
    expect(framing.count).toBe(2);
    expect(framing.stages).toEqual(["intent-capture", "feasibility"]);
    expect(framing.items[0].ref.shard).toContain("audit");
    expect(report.story!.situation).toContain("1 stage completed");
    expect(report.story!.actions[0]).toContain("Framing an ambiguous problem: 2 recorded moments");
  });

  test("an intent with no evidence has no story and every signal is a gap", () => {
    const report = coachingReport(snap([ev("SENSOR_PASSED", null)]));
    expect(report.story).toBeNull();
    expect(report.strongest).toBeNull();
    expect(report.gaps.length).toBe(COACHING_SIGNALS.length);
  });

  test("caps items per signal but keeps the full count", () => {
    const report = coachingReport(snap(Array.from({ length: 20 }, () => ev("QUESTION_ANSWERED", "intent-capture"))));
    const framing = report.signals.find(s => s.id === "framing")!;
    expect(framing.count).toBe(20);
    expect(framing.items.length).toBe(12);
  });
});
