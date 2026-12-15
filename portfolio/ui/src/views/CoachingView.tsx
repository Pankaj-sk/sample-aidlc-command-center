// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
// Interview coaching: evidence from your own AI-DLC work, grouped by what
// interviewers ask about in repo-based and AI-assisted rounds. No scoring.
import { useEffect, useState } from "react";
import { api } from "../api";

type Item = { type: string; stage: string | null; at: string | null; detail: string | null; ref: { shard: string; line: number } };
type Signal = { id: string; name: string; why: string; prompts: string[]; count: number; items: Item[]; stages: string[] };
type Intent = {
  id: string; repository: { id: string; name: string }; intent: { id: string; title: string };
  signals: Signal[]; strongest: string | null; gaps: string[]; totalEvidence: number;
  story: { situation: string; actions: string[]; result: string } | null;
};
type Data = { signals: Array<{ id: string; name: string }>; intents: Intent[] };

const readable = (type: string) => type.toLowerCase().replace(/_/g, " ");

export function CoachingView() {
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);

  useEffect(() => {
    api<Data>("/api/leadership/coaching").then(d => { setData(d); setSelected(d.intents[0]?.id ?? null); })
      .catch(e => setError(e instanceof Error ? e.message : String(e)));
  }, []);

  if (error) return <section className="cc-coach"><p role="alert">Could not load coaching: {error}</p></section>;
  if (!data) return <section className="cc-coach"><p>Loading your coaching evidence…</p></section>;
  if (data.intents.length === 0) return (
    <section className="cc-coach">
      <h1>Interview coaching</h1>
      <p>No committed AI-DLC work yet. Once an intent's records are committed and synced, its evidence appears here.</p>
    </section>
  );

  const intent = data.intents.find(i => i.id === selected) ?? data.intents[0];
  const name = (id: string | null) => data.signals.find(s => s.id === id)?.name ?? "—";

  return (
    <section className="cc-coach">
      <header className="cc-coach-head">
        <h1>Interview coaching</h1>
        <p>Talk about work you actually did. Each signal is something interviewers probe in repo-based and AI-assisted rounds, backed by moments from your committed AI-DLC records. Nothing here is scored.</p>
        <label className="cc-coach-pick">
          Intent
          <select value={intent.id} onChange={e => { setSelected(e.target.value); setOpen(null); }}>
            {data.intents.map(i => <option key={i.id} value={i.id}>{i.intent.title} · {i.repository.name}</option>)}
          </select>
        </label>
      </header>

      <div className="cc-coach-summary">
        <div><span>Evidence moments</span><strong>{intent.totalEvidence}</strong></div>
        <div><span>Strongest</span><strong>{name(intent.strongest)}</strong></div>
        <div><span>Gaps to prepare</span><strong>{intent.gaps.length ? intent.gaps.map(name).join(", ") : "None"}</strong></div>
      </div>

      {intent.story && (
        <article className="cc-coach-story" aria-label="Story outline">
          <h2>Your story outline (situation, actions, result)</h2>
          <p><b>Situation.</b> {intent.story.situation}</p>
          <ul>{intent.story.actions.map(a => <li key={a}>{a}</li>)}</ul>
          <p><b>Result.</b> <em>{intent.story.result}</em></p>
        </article>
      )}

      <div className="cc-coach-grid">
        {intent.signals.map(signal => (
          <article key={signal.id} className={`cc-coach-card${signal.count === 0 ? " is-gap" : ""}`}>
            <header>
              <h3>{signal.name}</h3>
              <span className="cc-coach-count" aria-label={`${signal.count} moments`}>{signal.count}</span>
            </header>
            <p className="cc-coach-why">{signal.why}</p>
            <p className="cc-coach-label">Questions you may be asked</p>
            <ul className="cc-coach-prompts">{signal.prompts.map(p => <li key={p}>{p}</li>)}</ul>
            {signal.count === 0 ? (
              <p className="cc-coach-gap">No recorded moments yet. Prepare an example from other work, or capture one next time.</p>
            ) : (
              <>
                <button type="button" aria-expanded={open === signal.id}
                  onClick={() => setOpen(open === signal.id ? null : signal.id)}>
                  {open === signal.id ? "Hide evidence" : `Show evidence (${signal.count})`}
                </button>
                {open === signal.id && (
                  <ol className="cc-coach-items">
                    {signal.items.map((item, i) => (
                      <li key={i}>
                        <span className="cc-coach-meta">{readable(item.type)}{item.stage ? ` · ${item.stage}` : ""}{item.at ? ` · ${item.at.slice(0, 10)}` : ""}</span>
                        {item.detail && <span className="cc-coach-detail">{item.detail}</span>}
                        <code>{item.ref.shard.split("/").slice(-1)[0]}:{item.ref.line}</code>
                      </li>
                    ))}
                    {signal.count > signal.items.length && <li className="cc-coach-more">…and {signal.count - signal.items.length} more</li>}
                  </ol>
                )}
              </>
            )}
          </article>
        ))}
      </div>
    </section>
  );
}
