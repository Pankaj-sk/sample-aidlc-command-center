// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
// First-time guide: a short tour that points at each part of the screen, a
// replay button, and a dismissible tip per page. State lives in localStorage
// only, so the guide never touches workflow records.
import { useEffect, useLayoutEffect, useState } from "react";

type Step = { title: string; body: string; target?: string };

const STEPS: Step[] = [
  { title: "Welcome to AI-DLC Command Center",
    body: "This dashboard reads the AI-DLC records your team commits to GitHub and shows where every piece of work stands. It never changes your repositories. This tour takes about a minute." },
  { title: "Engineering and Portfolio", target: 'nav[aria-label="Application view"]',
    body: "Engineering is your live, local view of the workspace on this machine, including work not yet committed. Portfolio is the team view built from committed records on each repository's tracked branch." },
  { title: "Needs attention", target: 'a[href*="view=attention"]',
    body: "Work waiting on a person: an approval, an unanswered question or a blocker. Start here each day." },
  { title: "Home", target: '#nav a[href*="view=portfolio"]',
    body: "Delivery progress across every repository you can see. Switch between the map and the lifecycle board to see each intent by phase." },
  { title: "Learnings", target: '#nav a[href*="view=learnings"]',
    body: "Rules the team kept, practices it agreed, and the agent's notes on trade-offs and open questions, each linked to the committed file." },
  { title: "Coaching", target: '#nav a[href*="view=coaching"]',
    body: "Prepare for interviews about work you have done. Your own records are grouped by what interviewers probe in repo-based and AI-assisted rounds, with likely questions and the evidence behind each answer." },
  { title: "Workspaces", target: '#nav a[href*="view=workspaces"]',
    body: "The repositories connected to this dashboard and how fresh their data is. Portfolio only shows committed and pushed work, so commit your aidlc/ folder to see it here." },
  { title: "Refresh and help", target: 'button[aria-label="Refresh dashboard"]',
    body: "Data syncs every minute. Use refresh to reload now. You can replay this tour any time with the ? button at the bottom right." }
];

const TIPS: Record<string, string> = {
  portfolio: "Tip: each card is one intent. Amber means it is waiting on a decision. Open a card to see its stages, decisions and evidence.",
  learnings: "Tip: choose a category, then select an entry to read it with the exact committed line it came from.",
  coaching: "Tip: pick an intent, read the likely questions on each card, then open the evidence and practise answering out loud. Prepare your gaps from other work.",
  workspaces: "Tip: a repository only reports here after its aidlc/ records are committed on the tracked branch.",
  attention: "Tip: these are the items waiting on a person. Open one to see exactly what is needed and where."
};

const DONE_KEY = "cc-guide-done-v1";
const TIP_KEY = (view: string) => `cc-guide-tip-${view}-v1`;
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
    const target = STEPS[step].target;
    const el = target ? document.querySelector(target) : null;
    if (!el) { setBox(null); return; }
    el.scrollIntoView({ block: "nearest" });
    setBox(el.getBoundingClientRect());
  }, [step, view]);

  useEffect(() => {
    if (step === null) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") finish(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [step]);

  const finish = () => { write(DONE_KEY, new Date().toISOString()); setStep(null); };
  const tip = TIPS[view];
  const current = step === null ? null : STEPS[step];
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
            role="dialog" aria-modal="true" aria-labelledby="cc-guide-title">
            <p className="cc-guide-step">Step {step! + 1} of {STEPS.length}</p>
            <h2 id="cc-guide-title">{current.title}</h2>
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
