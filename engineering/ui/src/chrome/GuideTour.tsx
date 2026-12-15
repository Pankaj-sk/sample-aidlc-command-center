// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
// First-time guide for the Engineering view: a short tour, a replay button and
// a dismissible tip per page. State lives in localStorage only.
import { useEffect, useLayoutEffect, useState } from "react";
import "./guide.css";

type Step = { title: string; body: string; target?: string };

const STEPS: Step[] = [
  { title: "Welcome to the Engineering view",
    body: "This is your live view of AI-DLC work on this machine. It reads the aidlc/ folders in the workspaces you pin, including work you have not committed yet, and never changes them." },
  { title: "Engineering and Portfolio", target: 'nav[aria-label="Application view"]',
    body: "Switch to Portfolio for the team view built from records committed to GitHub. Engineering stays on your machine and is not shared." },
  { title: "Home", target: 'nav[aria-label="Engineering page navigation"] a[href="#/"]',
    body: "Every pinned workspace and its intents. Cards show the current stage, progress by phase, and anything waiting on you." },
  { title: "Health", target: 'nav[aria-label="Engineering page navigation"] a[href="#/health"]',
    body: "Failures, refused actions and bypassed checks recorded by AI-DLC, with the original message and how to fix them." },
  { title: "Live rail", target: 'button[title="Live activity rail"]',
    body: "Shows what is waiting on you and a live feed of agent activity as it happens. Toggle it to make room." },
  { title: "Workspaces and settings", target: 'button[aria-label="Workspaces & settings"]',
    body: "Add the folders where your projects live, pin workspaces, and hide ones you do not need. Press ? at the bottom right to replay this tour." }
];

const TIPS: Record<string, string> = {
  home: "Tip: an amber card is waiting on you. Open it to see the exact question or approval.",
  health: "Tip: select an entry to read the original message and the command that produced it.",
  intent: "Tip: use the lenses to move between stages, decisions, artifacts and learnings for this intent."
};

const DONE_KEY = "cc-eng-guide-done-v1";
const TIP_KEY = (view: string) => `cc-eng-guide-tip-${view}-v1`;
const read = (key: string) => { try { return localStorage.getItem(key); } catch { return null; } };
const write = (key: string, value: string) => { try { localStorage.setItem(key, value); } catch { /* private mode */ } };

export function GuideTour({ view }: { view: string }) {
  const [step, setStep] = useState<number | null>(null);
  const [box, setBox] = useState<DOMRect | null>(null);
  const [tipHidden, setTipHidden] = useState(false);

  useEffect(() => { if (!read(DONE_KEY)) setStep(0); }, []);
  useEffect(() => { setTipHidden(Boolean(read(TIP_KEY(view)))); }, [view]);

  useLayoutEffect(() => {
    if (step === null) { setBox(null); return; }
    const target = STEPS[step]?.target;
    const el = target ? document.querySelector(target) : null;
    if (!el) { setBox(null); return; }
    el.scrollIntoView({ block: "nearest" });
    setBox(el.getBoundingClientRect());
  }, [step, view]);

  const finish = () => { write(DONE_KEY, new Date().toISOString()); setStep(null); };

  useEffect(() => {
    if (step === null) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") finish(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [step]);

  const tip = TIPS[view];
  const current = step === null ? null : STEPS[step] ?? null;
  const popStyle = box
    ? { top: Math.min(box.bottom + 12, window.innerHeight - 220), left: Math.max(12, Math.min(box.left, window.innerWidth - 380)) }
    : undefined;

  return (
    <>
      {tip && !tipHidden && step === null && (
        <aside className="cc-guide-tip" role="note">
          <span>{tip}</span>
          <button type="button" aria-label="Dismiss tip" onClick={() => { write(TIP_KEY(view), "1"); setTipHidden(true); }}>×</button>
        </aside>
      )}
      <button type="button" className="cc-guide-help" aria-label="Replay the guided tour" title="Replay the guided tour"
        onClick={() => setStep(0)}>?</button>
      {current && (
        <div className="cc-guide-layer">
          {box && <div className="cc-guide-ring" style={{ top: box.top - 6, left: box.left - 6, width: box.width + 12, height: box.height + 12 }} />}
          <div className={`cc-guide-pop${box ? "" : " is-center"}`} style={popStyle}
            role="dialog" aria-modal="true" aria-labelledby="cc-eng-guide-title">
            <p className="cc-guide-step">Step {step! + 1} of {STEPS.length}</p>
            <h2 id="cc-eng-guide-title">{current.title}</h2>
            <p>{current.body}</p>
            <div className="cc-guide-actions">
              <button type="button" onClick={finish}>Skip tour</button>
              <span>
                {step! > 0 && <button type="button" onClick={() => setStep(step! - 1)}>Back</button>}
                {step! < STEPS.length - 1
                  ? <button type="button" className="is-primary" autoFocus onClick={() => setStep(step! + 1)}>Next</button>
                  : <button type="button" className="is-primary" autoFocus onClick={finish}>Done</button>}
              </span>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
