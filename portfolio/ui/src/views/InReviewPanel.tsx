// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
// "In review": open GitHub pull requests and the AI-DLC intents and stages they change.
import { useEffect, useState } from "react";
import { api } from "../api";

type Ci = { state: "passing" | "failing" | "running" | "none"; total: number; failing: Array<{ name: string; url: string | null }> };
type Pull = {
  number: number; title: string; url: string; draft: boolean; author: string | null; headRef: string; baseRef: string;
  updatedAt: string | null; touchesAidlc: boolean; intents: string[]; stages: string[]; ci?: Ci | null;
};
type Repo = { repository: { id: string; name: string; url: string | null }; state: string; message: string; fetchedAt: string | null;
  headCi: Ci | null; ciNote: string; pullRequests: Pull[] };

const CI_TEXT: Record<Ci["state"], string> = { passing: "Checks passing", failing: "Checks failing", running: "Checks running", none: "No checks" };
function CiBadge({ ci, label }: { ci: Ci | null | undefined; label?: string }) {
  if (!ci || ci.state === "none") return null;
  return (
    <span className={`cc-ci is-${ci.state}`} title={ci.failing.map(f => f.name).join(", ") || undefined}>
      <span aria-hidden="true">{ci.state === "passing" ? "✓" : ci.state === "failing" ? "✗" : "●"}</span>
      {label ? `${label}: ` : ""}{CI_TEXT[ci.state]}
      {ci.state === "failing" && ci.failing.length > 0 && (
        <span className="cc-ci-list">
          {ci.failing.map(f => f.url
            ? <a key={f.name} href={f.url} target="_blank" rel="noopener noreferrer">{f.name}</a>
            : <span key={f.name}>{f.name}</span>)}
        </span>
      )}
    </span>
  );
}
type Data = { repositories: Repo[]; total: number };

const when = (iso: string | null) => iso ? iso.slice(0, 10) : "";

export function InReviewPanel() {
  const [data, setData] = useState<Data | null>(null);
  useEffect(() => { api<Data>("/api/leadership/pull-requests").then(setData).catch(() => setData({ repositories: [], total: 0 })); }, []);
  if (!data || data.repositories.length === 0) return null;
  return (
    <section className="cc-review" aria-labelledby="cc-review-h">
      <h2 id="cc-review-h">In review <span className="cc-review-count">{data.total}</span></h2>
      <p className="cc-review-note">Open pull requests on connected GitHub repositories. Work here is not merged yet, so it is not counted in delivery progress.</p>
      {data.repositories.map(repo => (
        <div key={repo.repository.id} className="cc-review-repo">
          <h3>{repo.repository.url ? <a href={repo.repository.url} target="_blank" rel="noopener noreferrer">{repo.repository.name}</a> : repo.repository.name}</h3>
          {repo.headCi && <p className="cc-review-note"><CiBadge ci={repo.headCi} label="Default branch" /></p>}
          {repo.ciNote && <p className="cc-review-warn" role="status">{repo.ciNote}</p>}
          {repo.state === "permission_needed" && <p className="cc-review-warn" role="status">{repo.message}</p>}
          {repo.state === "error" && <p className="cc-review-warn" role="status">{repo.message}</p>}
          {repo.state === "pending" && <p className="cc-review-note">Pull requests have not been read yet.</p>}
          {repo.state !== "permission_needed" && repo.pullRequests.length === 0 && repo.state === "ok" && <p className="cc-review-note">No open pull requests.</p>}
          <ul>
            {repo.pullRequests.map(pr => (
              <li key={pr.number}>
                <a href={pr.url} target="_blank" rel="noopener noreferrer">#{pr.number} {pr.title}</a>
                {pr.draft && <span className="cc-review-tag">draft</span>}
                {pr.touchesAidlc && <span className="cc-review-tag is-aidlc">AI-DLC</span>}
                <CiBadge ci={pr.ci} />
                <span className="cc-review-meta">
                  {pr.author ? `${pr.author} · ` : ""}{pr.headRef} → {pr.baseRef}{pr.updatedAt ? ` · updated ${when(pr.updatedAt)}` : ""}
                </span>
                {(pr.intents.length > 0 || pr.stages.length > 0) && (
                  <span className="cc-review-meta">Changes {pr.intents.join(", ") || "AI-DLC records"}{pr.stages.length ? ` · stages: ${pr.stages.join(", ")}` : ""}</span>
                )}
              </li>
            ))}
          </ul>
        </div>
      ))}
    </section>
  );
}
