// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
// Who did a thing, and a link to where it lives on the repository host. Both
// come from the API's `actor` and `links` fields, which the server only sends
// for repositories the reader may open. Attribution is for display: nothing
// here decides what a reader can see.
import { useState } from "react";
import { date } from "../format";

/** An `actor` as the API sends it. `email` is present for administrators only. */
export interface ActorInfo { name: string; login?: string; avatarUrl?: string; commit: string; time: string; email?: string }
/** A `links` object as the API sends it; every member is optional. */
export interface RecordLinks { line?: string; file?: string; commit?: string; compare?: string; repository?: string; branch?: string }

const initials = (actor: ActorInfo) => (actor.login || actor.name || "?").replace(/[^A-Za-z0-9 ]/g, " ").trim().split(/\s+/)
  .slice(0, 2).map(part => part[0]?.toUpperCase() ?? "").join("") || "?";

/** The avatar, or initials when there is none or the image cannot load (an enterprise host, or a blocked address). */
export function ActorChip({ actor }: { actor?: ActorInfo | null }) {
  const [broken, setBroken] = useState(false);
  if (!actor) return null;
  const shown = actor.login || actor.name;
  return (
    <span className="actor-chip" title={`${actor.name}${actor.login ? " (@" + actor.login + ")" : ""} · commit ${actor.commit.slice(0, 8)} · ${date(actor.time)}`}>
      {actor.avatarUrl && !broken
        ? <img className="actor-avatar" src={actor.avatarUrl} alt="" width={18} height={18} referrerPolicy="no-referrer" loading="lazy" onError={() => setBroken(true)} />
        : <span className="actor-avatar actor-initials" aria-hidden="true">{initials(actor)}</span>}
      <span className="actor-name">{shown}</span>
    </span>
  );
}

/** The "Open on GitHub" icon link. `what` names the record so a screen reader hears more than "link". */
export function GithubLink({ href, what, label = "Open on GitHub" }: { href?: string | null; what?: string; label?: string }) {
  if (!href) return null;
  const name = what ? `${label}: ${what}` : label;
  return (
    <a className="github-link" href={href} target="_blank" rel="noopener noreferrer" aria-label={name} title={label}>
      <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
        <path d="M9 2.5h4.5V7M13.5 2.5 7.5 8.5M12 9.5v3a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1h3" />
      </svg>
    </a>
  );
}
