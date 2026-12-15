// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
// The page chrome that used to live as static markup in portfolio/web/index.html
// and be mutated imperatively by render() (#nav, #breadcrumb, #connection,
// #workspace-mode, #profile-name, #profile-role, #publication, #toast).
// All of it is state-driven here.
import { useEffect, type ReactNode } from "react";
import { href } from "../router";
import type { Session } from "../api";

export const BREADCRUMBS: Record<string, string> = {
  portfolio: "Portfolio home", learnings: "Learnings", coaching: "Interview coaching", "learning-options": "Learning layout options",
  intents: "Intents", workspaces: "Workspaces", workspace: "Workspace", space: "Native space",
  initiatives: "Initiatives", initiative: "Initiative", attention: "Needs attention",
  sessions: "Sessions", intent: "Intent checkpoint", repositories: "Repositories",
  connect: "Repository connections", guide: "About the data",
};

const NAV = [
  ["portfolio", "Home", "◇"],
  ["learnings", "Learnings", "✦"],
  ["coaching", "Coaching", "◎"],
  ["workspaces", "Workspaces", "◈"],
] as const;

// Verbatim from the views set in workspace-navigation.js. Two things read it:
// the top nav's active state, and whether the workspace sidebar renders. An
// omission here silently strips the sidebar from a page, which is how "intent"
// went missing from the first version of this list.
const WORKSPACE_AREA = new Set([
  "workspaces", "workspace", "space", "intents", "intent", "sessions",
  "initiatives", "initiative", "attention",
]);

export const inWorkspaceArea = (view: string): boolean => WORKSPACE_AREA.has(view);

export function Nav({ view, portfolioHref, engineeringLink }: {
  view: string; portfolioHref: string; engineeringLink?: string;
}) {
  const current = inWorkspaceArea(view) ? "workspaces" : view;
  return (
    <nav id="nav" aria-label="Portfolio page navigation">
      {NAV.map(([key, text, glyph]) => (
        <a
          key={key}
          className={`nav-item ${current === key ? "active" : ""}`}
          // On the attention view the header's attention control is the current
          // page, so Workspaces keeps its active look without the aria-current.
          aria-current={current === key && view !== "attention" ? "page" : undefined}
          href={key === "portfolio" ? portfolioHref : href(key)}
        >
          <span className="nav-glyph" aria-hidden="true">{glyph}</span>{text}
        </a>
      ))}
      {engineeringLink ? (
        <a className="nav-item engineering-link" href={engineeringLink} title="Engineering · live local workspaces">
          Engineering ↗
        </a>
      ) : null}
    </nav>
  );
}

/**
 * The .app-header chrome. Two optional slots, because the vanilla app always
 * replaced or extended the static markup here:
 *   - `nav` stands in for the default <Nav> as the #nav element. The
 *     navigation preview, which repository-app.js always created, writes its
 *     own three-link #nav (PreviewPageNav), and login() emptied it.
 *   - `children` render inside .app-header after the profile block, where the
 *     preview appended its header actions (NavigationPreview: the view
 *     switcher with the Engineering link, the global search and the actions).
 */
export function Header({ view, session, portfolioHref, nav, children }: {
  view: string; session: Session | null; portfolioHref: string; nav?: ReactNode; children?: ReactNode;
}) {
  return (
    <header className="cc-app-chrome">
      <div className="app-header">
        <a className="brand" href={portfolioHref} aria-label="AIDLC dashboard home">
          <span className="brand-mark" aria-hidden="true">AI</span>
          <span>
            AI-DLC Command Center
            <small id="workspace-mode">Portfolio view · committed audits</small>
          </span>
        </a>
        <div className="sr-only">
          <span id="profile-name">{session?.principal?.name ?? "Local workspace"}</span>
          <span id="profile-role">{session?.principal?.role ?? "Loading"}</span>
        </div>
        {children}
      </div>
      {nav === undefined ? <Nav view={view} portfolioHref={portfolioHref} engineeringLink={session?.links?.engineering} /> : nav}
    </header>
  );
}

/**
 * The topbar. `breadcrumbs` and `connectionPill` each stand in for a whole
 * element the vanilla app replaced outright: the preview rewrote the
 * .breadcrumbs trail (PreviewBreadcrumbs) and the #connection pill
 * (ConnectionPill), so neither can nest inside the defaults drawn here.
 */
export function TopBar({ view, connection, breadcrumbs, connectionPill, onRefresh, onSignOut, showSignOut }: {
  view: string; connection?: ReactNode; breadcrumbs?: ReactNode; connectionPill?: ReactNode;
  onRefresh: () => void; onSignOut: () => void; showSignOut: boolean;
}) {
  return (
    <header className="topbar">
      {breadcrumbs ?? (
        <div className="breadcrumbs">
          <span>Portfolio</span><span>/</span>
          <strong id="breadcrumb">{BREADCRUMBS[view] ?? "Portfolio home"}</strong>
        </div>
      )}
      <div className="top-actions">
        {connectionPill ?? <span id="connection" className="connection"><span className="dot"></span>{connection}</span>}
        <button id="refresh" className="icon-button" onClick={onRefresh} aria-label="Refresh dashboard" title="Refresh dashboard">↻</button>
        <button id="signout" className="ghost" hidden={!showSignOut} onClick={onSignOut}>Sign out</button>
      </div>
    </header>
  );
}

/**
 * The toast. toast() only ever removed the `visible` class when its timer ran
 * out, so the last message stays in the element while hidden; pass `visible`
 * to reproduce that. Without it, visibility follows the message.
 */
export function Toast({ message, visible }: { message: string | null; visible?: boolean }) {
  const shown = visible ?? !!message;
  return <div id="toast" className={shown ? "visible" : ""} role="status" aria-live="polite">{message}</div>;
}

/** Keeps document.title in step with the view, as render() used to do by hand. */
export function useDocumentTitle(view: string) {
  useEffect(() => {
    document.title = `${BREADCRUMBS[view] ?? "Portfolio home"} · AIDLC`;
  }, [view]);
}
