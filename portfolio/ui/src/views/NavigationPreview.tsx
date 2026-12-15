// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
// Ported from portfolio/web/navigation-preview.js, the opt-in "Layout A"
// navigation concept: application actions in the header, the preview's own
// three-link page navigation, contextual breadcrumbs, and the Intents/Sessions
// section tabs.
//
// That module built five HTML strings and parsed each one into the live
// document. All five are gone:
//
//   1. the `tools` div (.preview-header-actions: the attention action and the
//      settings menu) -> <NavigationPreview>, which renders that subtree;
//   2. the #connection pill -> <ConnectionPill>, fed by the derived
//      ConnectionSummary the hook computes from the overview payload;
//   3. the #nav link list -> <PreviewPageNav>;
//   4. the .breadcrumbs trail -> <PreviewBreadcrumbs>;
//   5. the detached .preview-context-tabs nav -> <PreviewContextTabs>.
//
// Nothing here parses markup, so a workspace name, a repository sync error or
// an intent title can no longer carry tags into the header or the breadcrumbs.
// The esc() helper is deliberately not reimplemented: JSX interpolation
// produces text nodes, so escaping is React's job and doing it by hand would
// double-encode (&amp;lt; where the reader should see <).
//
// Reuse, not duplication:
//   - inWorkspaceArea comes from ../chrome/Shell and href from ../router; both
//     were injected into or copied around the vanilla module.
//   - the three Command Center widgets are the components already ported in
//     ../chrome/CommandCenterControls. The vanilla spliced them into the header
//     by hand (switcher after .brand, search before `tools`, theme switch
//     before .preview-utilities inside it), which is why that module exported
//     useCommandCenterControls instead of only its composite: NavigationPreview
//     calls that hook and places ViewSwitch and GlobalSearch as siblings of the
//     actions div, with ThemeSwitch inside it between the attention action and
//     .preview-utilities — the three slots the splices targeted.
//   - GlobalSearch's onCloseMenus is this module's closeMenus. That callback is
//     what the vanilla `tools.querySelectorAll("details[open]")` sweep became,
//     so the sweep is not reimplemented; one `openMenu` value is the state the
//     sweep used to recompute from the DOM, and it also covers the old capture
//     "toggle" listener that closed every other menu when one opened.
//   - PreviewContextTabs resolves the workspace in scope through
//     useWorkspaceNavigation() from ./WorkspaceNavigation, which is the value
//     renderContext() received as its third argument. A parent that already
//     resolved one with workspaceFor() can pass it instead.
//
// Classes, ids, element order, aria attributes and text are byte-identical, so
// portfolio/web/navigation-preview.css and command-center-controls.css keep
// applying. Two shared pieces are therefore NOT reused: Shell's <Nav> would add
// a .nav-glyph span and a second Engineering link beside the ViewSwitch, and
// WorkspaceSectionTabs is a different nav with different classes. Both are
// hand-rolled here instead, and the local Icon carries the stroke attributes
// the vanilla icon() helper wrote, which the Icon in CommandCenterControls
// (a filled path, no stroke) does not.
//
// data-attention-count and data-header-menu="settings" stay: both are selectors
// in portfolio/scripts/preview-navigation.mjs, which reads the badge's text and
// drives the menu through its <summary>. data-preview-connect is gone — it was
// only read back by this module to hide its own link, which is a `hidden` prop
// now, and no script, stylesheet or other module selects on it. The unused
// icons.settings entry is not carried over; the menu's summary is the ⚙ glyph.
//
// The factory's renderNavigation/renderContext/reset trio is a hook plus the
// five slot components. reset() is "no authenticated session": an empty
// principalKey hides the actions, closes the menus and discards the overview,
// including a response still in flight for the previous principal.
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Session } from "../api";
import {
  GlobalSearch, ThemeSwitch, ViewSwitch, useCommandCenterControls,
} from "../chrome/CommandCenterControls";
import { inWorkspaceArea } from "../chrome/Shell";
import { href, useHash, type HrefValues } from "../router";
import { useWorkspaceNavigation } from "./WorkspaceNavigation";
import type { WorkspaceRef } from "./WorkspacesView";

/** The injected fetch wrapper; api() from ../api satisfies this. */
export type NavigationPreviewApi = <T>(path: string, options?: RequestInit) => Promise<T>;

/**
 * intentListHref() from ./IntentViews. It was a factory argument in the
 * vanilla app and stays injected: only the single-argument call this module
 * makes is part of the contract.
 */
export type IntentListHref = (query: URLSearchParams) => string;

/** One repository of GET /api/leadership, as the connection pill reads it. */
export interface PreviewRepository {
  enabled: boolean;
  status: { state: string; lastSynced: string | null };
}

/** The slice of GET /api/leadership this module reads. */
export interface PreviewOverview {
  summary: { needsAttention: number };
  repositories: PreviewRepository[];
}

/** The connection pill's three written values, previously set on #connection. */
export interface ConnectionSummary {
  label: string;
  /** The dot's extra class: "warning" when a followed repository failed. */
  state: "" | "warning";
  title: string;
}

/** What applySummary() wrote onto the attention action and its badge. */
export interface AttentionBadge {
  /** The count, or null while the badge keeps the markup's `hidden` flag. */
  count: number | null;
  /** The link's aria-label, absent before the first response as the markup was. */
  label?: string;
  /** Carries the is-clear styling: a loaded overview with nothing outstanding. */
  clear: boolean;
}

/** The two hrefs the section tabs point at. */
export interface IntentSectionTargets {
  intents: string;
  sessions: string;
}

export interface NavigationPreviewOptions {
  api: NavigationPreviewApi;
  /** null or unauthenticated is the old reset(). */
  session: Session | null;
  view: string;
  query: URLSearchParams;
  intentListHref: IntentListHref;
}

/** Everything the factory held in its closure, for the five slot components. */
export interface NavigationPreviewState {
  /** Identity of the signed-in principal; empty hides the header actions. */
  principalKey: string;
  attention: AttentionBadge;
  /** Null until the first overview arrives, as the untouched pill was. */
  connection: ConnectionSummary | null;
  /** Whether the "Connect organization" entry applies to this principal. */
  canConnect: boolean;
  openMenu: string | null;
  setOpenMenu: (menu: string | null) => void;
  /** closeMenus(), and what GlobalSearch's onCloseMenus is wired to. */
  closeMenus: () => void;
  /** refreshSummary(true), for the #refresh button and the old refresh(). */
  refresh: () => void;
  /** The last intent list visited, which the Sessions tab returns to. */
  rememberedIntents: string;
  sectionTargets: IntentSectionTargets;
}

/** The preview's own page navigation, which replaced the eight-link default. */
const LINKS: Array<[string, string]> = [
  ["portfolio", "Home"], ["learnings", "Learnings"], ["coaching", "Coaching"], ["workspaces", "Workspaces"],
];
/** The views the settings menu shows as active. */
const SETTINGS_VIEWS = ["repositories", "connect", "guide"];
/** The views that carry the Intents/Sessions section tabs. */
const SECTION_TAB_VIEWS = ["intents", "sessions"];
/** The query keys carried across a section tab change. */
const SCOPE_KEYS = ["repository", "space", "workspace"];
/** The sentinel intentListHref() returns when no list state is remembered. */
const NO_INTENT_STATE = "#view=intents";
/** The one header menu. data-header-menu is the browser check's selector. */
const SETTINGS_MENU = "settings";
const CACHE_MS = 15_000;
const DAY_MS = 86_400_000;

/** The parent crumb for the views outside the workspace area. */
const PARENTS: Record<string, [string, string | null]> = {
  repositories: ["Settings", null],
  connect: ["Settings", null],
  guide: ["Help", null],
};

/** The breadcrumb leaf, where a view has a name of its own. */
const NAMES: Record<string, string> = {
  portfolio: "Home", workspaces: "All workspaces", intents: "All intents",
  initiatives: "All initiatives", workspace: "Workspace details", sessions: "Sessions",
  repositories: "Connections",
};

/** The two leaves that read differently inside a single workspace. */
const SCOPED_NAMES: Record<string, string> = { intents: "Intents", initiatives: "Linked initiatives" };

type IconName = "attention" | "help" | "repositories" | "connect" | "intents" | "sessions";

const ICONS: Record<IconName, ReactNode> = {
  attention: <><path d="m12 3 9 9-9 9-9-9Z" /><path d="M12 8v5m0 3h.01" /></>,
  help: <><circle cx="12" cy="12" r="9" /><path d="M9.5 9a2.5 2.5 0 0 1 5 .5c0 1.5-2.5 2-2.5 3.5m0 3h.01" /></>,
  repositories: <><rect x="4" y="3" width="15" height="18" rx="2" /><path d="M8 3v18m3-13h4m-4 4h4" /></>,
  connect: <path d="m10 13 4-4m-6 7-1 1a4 4 0 0 1-6-6l4-4a4 4 0 0 1 6 0m2 1 1-1a4 4 0 0 1 6 6l-4 4a4 4 0 0 1-6 0" />,
  intents: <><rect x="4" y="4" width="16" height="16" rx="2" /><path d="M8 9h8m-8 6h8" /></>,
  sessions: <><circle cx="12" cy="12" r="8" /><path d="M12 7v5l3 2" /></>,
};

/** Replaces the icon() HTML-string helper, stroke attributes included. */
function Icon({ name }: { name: IconName }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {ICONS[name]}
    </svg>
  );
}

/** The settings panel, in order: view, icon, title, note. */
const MENU_LINKS: Array<[string, IconName, string, string]> = [
  ["repositories", "repositories", "Connections", "Manage repositories and organizations"],
  ["connect", "connect", "Connect organization", "GitHub, GitLab, Bitbucket, and more"],
  ["guide", "help", "About the data", "Sources, freshness, and audit coverage"],
];

/**
 * The connection label, dot state and tooltip applySummary() derived from the
 * overview payload and then wrote into #connection. Unchanged branch order, so
 * a sync error still outranks a syncing repository.
 */
export function connectionSummary(overview: PreviewOverview): ConnectionSummary {
  const active = overview.repositories.filter(repository => repository.enabled);
  const errors = active.filter(repository => repository.status.state === "error").length;
  let label = "Repositories awaiting sync";
  let title = "Repository sync checks Git. Audit freshness is shown for each intent.";
  let state: ConnectionSummary["state"] = "";
  if (!overview.repositories.length) label = "No repositories connected";
  else if (!active.length) label = "Repository sync paused";
  else if (errors) {
    label = `${errors} sync${errors === 1 ? "" : "s"} need${errors === 1 ? "s" : ""} attention`;
    state = "warning";
  } else if (active.some(repository => repository.status.state === "syncing")) {
    label = "Syncing repositories…";
  } else if (active.every(r => r.status.lastSynced && Number.isFinite(Date.parse(r.status.lastSynced)))) {
    const oldest = new Date(Math.min(...active.map(r => Date.parse(r.status.lastSynced ?? ""))));
    const recent = Date.now() - oldest.getTime() < DAY_MS;
    label = "Repos synced " + oldest.toLocaleString([], recent
      ? { hour: "numeric", minute: "2-digit" }
      : { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
    title = `Oldest successful sync across ${active.length} followed repositories: ${oldest.toLocaleString()}. Audit freshness is shown for each intent.`;
  }
  return { label, state, title };
}

/**
 * The factory closure: the overview request with its 15-second cache, shared
 * pending promise and epoch guard; which header menu is open; and the last
 * intent list visited. Call it once in the parent and pass the result to the
 * slot components, so the five pieces share one request as the factory did.
 */
export function useNavigationPreview(
  { api, session, view, query, intentListHref }: NavigationPreviewOptions,
): NavigationPreviewState {
  const { hash } = useHash();
  const principalKey = session?.authenticated ? JSON.stringify(session.principal) : "";
  const [overview, setOverview] = useState<PreviewOverview | null>(null);
  // The catch branch hid the badge and reset the link's label without touching
  // the pill or the is-clear class, so a failure is its own flag rather than a
  // cleared overview.
  const [failed, setFailed] = useState(false);
  const [openMenu, setOpenMenu] = useState<string | null>(null);
  const [rememberedIntents, setRememberedIntents] = useState(NO_INTENT_STATE);

  // Mirrors of the closure variables the awaited response read back: the epoch
  // that discards a reply for a previous principal, the cache stamp, the shared
  // promise, and the cached payload the cache check consulted.
  const epoch = useRef(0);
  const checkedAt = useRef(0);
  const pending = useRef<Promise<void> | null>(null);
  const cached = useRef<PreviewOverview | null>(null);

  const search = query.toString();

  // document.body.classList.add("navigation-preview") at module scope. The
  // concept is opt-in, so the class leaves with the component that opted in.
  useEffect(() => {
    document.body.classList.add("navigation-preview");
    return () => { document.body.classList.remove("navigation-preview"); };
  }, []);

  const load = useCallback((force: boolean) => {
    if (!principalKey) return;
    if (pending.current || (!force && cached.current && Date.now() - checkedAt.current < CACHE_MS)) return;
    const requested = epoch.current;
    pending.current = api<PreviewOverview>("/api/leadership").then(
      data => {
        if (requested !== epoch.current) return;
        cached.current = data;
        checkedAt.current = Date.now();
        setOverview(data);
        setFailed(false);
      },
      () => {
        if (requested !== epoch.current) return;
        setFailed(true);
      },
    ).finally(() => { if (requested === epoch.current) pending.current = null; });
  }, [api, principalKey]);

  // The principalKey branch of renderNavigation, which also covers reset(): a
  // new or absent principal bumps the epoch so a reply in flight is dropped,
  // forgets the cached overview and closes the menus.
  useEffect(() => {
    epoch.current++;
    pending.current = null;
    cached.current = null;
    checkedAt.current = 0;
    setOverview(null);
    setFailed(false);
    setOpenMenu(null);
  }, [principalKey]);

  // renderNavigation ended in an unforced refreshSummary() on every render, so
  // a view change rechecks and the cache decides whether that costs a request.
  useEffect(() => { load(false); }, [load, view]);

  // `if (currentView !== view) closeMenus()`.
  useEffect(() => { setOpenMenu(null); }, [view]);

  // `if (view === "intents") rememberedIntents = intentListHref(query)`. An
  // effect writes it after the render that showed the list, which is when the
  // old assignment ran, so the Sessions tab on the next view reads the same
  // value. `search` stands in for `query`, which the parent rebuilds on every
  // render: equal search strings describe equivalent params.
  useEffect(() => {
    if (view !== "intents") return;
    const next = intentListHref(query);
    setRememberedIntents(current => (current === next ? current : next));
  }, [view, search, intentListHref]);

  const closeMenus = useCallback(() => { setOpenMenu(null); }, []);
  const refresh = useCallback(() => { load(true); }, [load]);

  const count = overview && !failed ? Number(overview.summary.needsAttention) : Number.NaN;
  const attention: AttentionBadge = {
    count: Number.isFinite(count) ? count : null,
    label: Number.isFinite(count) ? `Needs attention, ${count} intents`
      : overview || failed ? "Needs attention" : undefined,
    // Read from the overview, not from `count`: a failed refresh left the
    // previous response's clear state on the link.
    clear: overview ? Number(overview.summary.needsAttention) === 0 : false,
  };

  const connection = useMemo(() => (overview ? connectionSummary(overview) : null), [overview]);

  const sectionTargets = useMemo<IntentSectionTargets>(() => {
    const scope: HrefValues = {};
    for (const key of SCOPE_KEYS) {
      const value = query.get(key);
      if (value) scope[key] = value;
    }
    return {
      intents: view === "intents" ? intentListHref(query)
        : rememberedIntents === NO_INTENT_STATE ? href("intents", scope) : rememberedIntents,
      // Was location.hash: staying on the current page keeps its filters.
      sessions: view === "sessions" ? hash : href("sessions", scope),
    };
  }, [view, search, hash, rememberedIntents, intentListHref]);

  return {
    principalKey,
    attention,
    connection,
    canConnect: session?.principal.role === "admin" && session.principal.projects.includes("*"),
    openMenu,
    setOpenMenu,
    closeMenus,
    refresh,
    rememberedIntents,
    sectionTargets,
  };
}

export interface NavigationPreviewProps {
  api: NavigationPreviewApi;
  /** Drives the three Command Center widgets; null is the old reset(). */
  session: Session | null;
  state: NavigationPreviewState;
  view: string;
}

/**
 * The header slice: the actions div the factory created and appended to
 * .app-header, with the view switcher and the global search beside it and the
 * theme switch inside it, in the order the vanilla splices produced.
 *
 * There is no component equivalent of header.append(tools), so a parent renders
 * this inside .app-header. Shell's <Header> draws that element and takes no
 * children, so placing this fragment needs a header that accepts one; the
 * fragment itself is the port. The visually hidden .sr-only block the vanilla
 * left between the switcher and the search is absolutely positioned and out of
 * the flex flow, so it makes no layout difference which side of it this lands.
 */
export function NavigationPreview({ api, session, state, view }: NavigationPreviewProps) {
  const controls = useCommandCenterControls(session);
  const summary = useRef<HTMLElement>(null);
  const menuRef = useRef<HTMLDetailsElement>(null);
  const { attention, closeMenus, openMenu } = state;
  const open = openMenu === SETTINGS_MENU;

  // A click anywhere outside a menu closed every open one.
  useEffect(() => {
    const dismiss = (event: MouseEvent) => {
      const target = event.target;
      if (target instanceof Element && target.closest(".preview-menu")) return;
      closeMenus();
    };
    document.addEventListener("click", dismiss);
    return () => document.removeEventListener("click", dismiss);
  }, [closeMenus]);

  // Escape closed the open menu and returned focus to its summary.
  useEffect(() => {
    const dismiss = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      // <details> opens natively before onToggle records it in state, so an
      // Escape pressed straight after opening saw openMenu as null and was
      // ignored. Ask the element itself, and close it directly: if the state
      // was already null, clearing it again would not re-render it shut.
      const menu = menuRef.current;
      if (!openMenu && !menu?.open) return;
      if (menu) menu.open = false;
      closeMenus();
      summary.current?.focus();
      event.preventDefault();
    };
    document.addEventListener("keydown", dismiss);
    return () => document.removeEventListener("keydown", dismiss);
  }, [closeMenus, openMenu]);

  return (
    <>
      <ViewSwitch
        engineeringHref={controls.engineeringHref}
        portfolioHref={controls.portfolioHref}
        hidden={!controls.principalKey}
      />
      <GlobalSearch api={api} principalKey={controls.principalKey} onCloseMenus={closeMenus} />
      <div className="preview-header-actions" hidden={!state.principalKey}>
        <a
          className={`preview-attention${view === "attention" ? " active" : ""}${attention.clear ? " is-clear" : ""}`}
          href={href("attention")}
          aria-label={attention.label}
          aria-current={view === "attention" ? "page" : undefined}
        >
          <Icon name="attention" /><span>Needs attention</span>
          <strong data-attention-count="" hidden={attention.count === null}>
            {attention.count === null ? "" : attention.count.toLocaleString()}
          </strong>
        </a>
        <ThemeSwitch value={controls.theme} onChange={controls.chooseTheme} />
        <div className="preview-utilities">
          <details
            className={`preview-menu${SETTINGS_VIEWS.includes(view) ? " active" : ""}`}
            data-header-menu={SETTINGS_MENU}
            ref={menuRef}
            open={open}
            onToggle={event => state.setOpenMenu(event.currentTarget.open ? SETTINGS_MENU : null)}
          >
            <summary ref={summary} aria-label="Connections & settings" title="Connections & settings">⚙</summary>
            <nav className="preview-menu-panel" aria-label="Settings">
              <p className="preview-menu-title">SETTINGS</p>
              {MENU_LINKS.map(([key, icon, title, note]) => (
                <a
                  key={key}
                  href={href(key)}
                  // The loop compared each link's own hash with href(view).
                  aria-current={href(key) === href(view) ? "page" : undefined}
                  hidden={key === "connect" && !state.canConnect}
                >
                  <Icon name={icon} /><span><strong>{title}</strong><small>{note}</small></span>
                </a>
              ))}
            </nav>
          </details>
        </div>
      </div>
    </>
  );
}

export interface PreviewPageNavProps {
  view: string;
  /** Where Home points: the portfolio hash the view arrived with. */
  portfolioHref: string;
}

/**
 * The #nav contents, which the vanilla rebuilt as a string and compared with
 * the live markup before writing. Renders the element too, so it stands in for
 * Shell's <Nav> in the preview layout: that one adds a .nav-glyph span per
 * link and an Engineering link, and this concept carries neither — Engineering
 * is the ViewSwitch in the header.
 */
export function PreviewPageNav({ view, portfolioHref }: PreviewPageNavProps) {
  const active = inWorkspaceArea(view) ? "workspaces"
    : view === "timeline-options" ? "portfolio"
      : view === "learning-options" ? "learnings" : view;
  return (
    <nav id="nav" aria-label="Portfolio page navigation">
      {LINKS.map(([key, label]) => (
        <a
          key={key}
          className={`nav-item ${active === key ? "active" : ""}`}
          // On the attention view the header's .preview-attention control is the
          // current page, so Workspaces keeps its active look without the aria-current.
          aria-current={active === key && view !== "attention" ? "page" : undefined}
          href={key === "portfolio" ? portfolioHref : href(key)}
        >
          {label}
        </a>
      ))}
    </nav>
  );
}

export interface PreviewBreadcrumbsProps {
  view: string;
  /** The remembered portfolio hash, which renderNavigation kept for this trail. */
  portfolioHref: string;
  /** The workspace in scope, as renderContext's third argument. */
  workspace?: WorkspaceRef | null;
  /** The page's own h1, read out of #content for views with no name of their own. */
  title?: string;
}

/**
 * The .breadcrumbs trail. Renders the container as well, so it stands in for
 * the one Shell's <TopBar> draws; it cannot nest inside it, because the
 * vanilla replaced that element's contents outright.
 */
export function PreviewBreadcrumbs({ view, portfolioHref, workspace = null, title = "" }: PreviewBreadcrumbsProps) {
  const crumbs: ReactNode[] = [<a key="portfolio" href={portfolioHref}>Portfolio</a>];
  if (inWorkspaceArea(view) && view !== "workspaces") {
    crumbs.push(<a key="workspaces" href={href("workspaces")}>Workspaces</a>);
    if (workspace) {
      crumbs.push(<a key="workspace" href={href("intents", { workspace: workspace.id })}>{workspace.name}</a>);
    }
    if (view === "initiative") crumbs.push(<a key="initiatives" href={href("initiatives")}>All initiatives</a>);
    if (view === "intent") {
      crumbs.push(<a key="intents" href={href("intents", { workspace: workspace?.id })}>Intents</a>);
    }
  }
  const parent = PARENTS[view];
  if (parent) {
    const [label, url] = parent;
    crumbs.push(url ? <a key="parent" href={url}>{label}</a> : <span key="parent">{label}</span>);
  }
  const name = (workspace ? SCOPED_NAMES[view] : undefined) ?? NAMES[view];
  crumbs.push(<strong key="leaf" id="breadcrumb">{name || title}</strong>);

  return (
    <div className="breadcrumbs">
      {crumbs.map((crumb, index) => (
        // The parts were joined on a separator, so it goes between, not after,
        // and a Fragment adds no element of its own to the trail.
        <Fragment key={index}>
          {index ? <span aria-hidden="true">/</span> : null}{crumb}
        </Fragment>
      ))}
    </div>
  );
}

export interface PreviewContextTabsProps {
  state: NavigationPreviewState;
  view: string;
  /**
   * Overrides the workspace this resolves from useWorkspaceNavigation(), for a
   * parent that already has one from workspaceFor().
   */
  workspace?: WorkspaceRef | null;
}

/**
 * The Intents/Sessions tabs renderContext() built as a string, parsed into a
 * detached nav and inserted after `#content .page-heading`. Render it directly
 * after the page's own PageHeading, where that insertion put it. Renders
 * nothing outside the two section views or when a workspace is in scope, which
 * is where the vanilla condition stopped — a scoped page gets
 * WorkspaceSectionTabs from ./WorkspaceNavigation instead.
 */
export function PreviewContextTabs({ state, view, workspace }: PreviewContextTabsProps) {
  const context = useWorkspaceNavigation();
  const current = workspace === undefined ? context?.workspace ?? null : workspace;
  if (!SECTION_TAB_VIEWS.includes(view) || current) return null;
  const { intents, sessions } = state.sectionTargets;
  return (
    <nav className="preview-context-tabs" aria-label="Intent section">
      <a href={intents} aria-current={view === "intents" ? "page" : undefined}>
        <Icon name="intents" />Intents
      </a>
      <a href={sessions} aria-current={view === "sessions" ? "page" : undefined}>
        <Icon name="sessions" />Sessions
      </a>
    </nav>
  );
}

export interface ConnectionPillProps {
  connection: ConnectionSummary | null;
  /** What the pill reads before the first overview arrives, as the markup did. */
  children?: ReactNode;
}

/**
 * The #connection pill. Like the breadcrumbs, this renders the whole element
 * and stands in for the one Shell's <TopBar> draws: the vanilla replaced that
 * element's contents and set its title, and TopBar's own dot carries neither
 * the warning state nor a tooltip.
 */
export function ConnectionPill({ connection, children }: ConnectionPillProps) {
  return (
    <span id="connection" className="connection" title={connection?.title}>
      <span className={`dot ${connection?.state ?? ""}`}></span>
      {connection ? connection.label : children}
    </span>
  );
}
