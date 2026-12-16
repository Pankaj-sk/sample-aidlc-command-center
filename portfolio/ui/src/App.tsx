// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
// Replaces portfolio/web/repository-app.js: the router, the render()
// dispatcher, the shell wiring, login(), localForm(), bindForms(), the
// document-level click/change delegation, toast(), sign-out and the five-second
// refresh loop. That module built an HTML string per view and assigned it to
// #content.innerHTML; here each view is a component and React owns the event
// wiring, so there is no esc() and nothing is parsed as markup.
//
// How render()'s steps map:
//   alias canonicalisation      -> canonicalHash(), applied with replaceState
//   lastPortfolio               -> rememberedPortfolio + the derivation below
//   `seq !== generation`        -> useViewData()'s live flag in each view
//   401 -> login()              -> failed() / the session effect
//   nav(view)                   -> <Header> with the navigation preview
//   #content / #breadcrumb / document.title / #connection
//                               -> state-driven chrome
//   bindForms() + delegation    -> onSubmit / onClick inside the views
//   focus restoration, layout memory, lastRefresh
//                               -> rendered()
//
// The navigation preview is always on: repository-app.js created it
// unconditionally at module load, so its header actions, its three-link #nav,
// its breadcrumbs and its connection pill replace the plain chrome, and the
// Command Center controls it carries (the Engineering/Portfolio switcher,
// search and theme) are always mounted.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api, ApiError, publicationLabel, setCsrf, observePublication, observeUnauthorized, type Principal, type Publication, type Session } from "./api";
import { date } from "./format";
import { href, paramsOf, useHash, type HrefValues } from "./router";
import { Modal, useModal } from "./chrome/Modal";
import { Header, Toast, TopBar, useDocumentTitle } from "./chrome/Shell";
import { PortfolioAppProvider, canManageInitiatives, isWorkspaceAdmin, type PortfolioApp, type PortfolioCacheEntry } from "./views/AppContext";
import { useAttentionView, type AttentionRecord } from "./views/AttentionView";
import { GuideView } from "./views/GuideView";
import { HeadingInsertions } from "./views/HeadingInsertions";
import { InitiativeDetailView, InitiativesListView, useInitiativeDialogs, type InitiativeViewProps } from "./views/InitiativesView";
import { IntentCheckpointView } from "./views/IntentCheckpointView";
import { IntentListView } from "./views/IntentListView";
import { intentLayout, intentListHref, intentListState } from "./views/IntentViews";
import { LearningsOptionsView, LearningsView } from "./views/LearningsView";
import { CoachingView } from "./views/CoachingView";
import { InReviewPanel } from "./views/InReviewPanel";
import "./styles/in-review.css";
import "./styles/coaching.css";
import { GuideTour } from "./chrome/GuideTour";
import "./styles/guide.css";
import { LoginView } from "./views/LoginView";
import { ConnectionPill, NavigationPreview, PreviewBreadcrumbs, PreviewPageNav, useNavigationPreview } from "./views/NavigationPreview";
import { OverviewView } from "./views/OverviewView";
import { WorkspaceCards, portfolioHref, portfolioState, type PortfolioIntent, type WorkspaceCardRow } from "./views/PortfolioViews";
import { ProviderConnections } from "./views/ProviderConnections";
import { LocalRepositoryForm, RepositoriesView } from "./views/RepositoriesView";
import { SessionsView } from "./views/SessionsView";
import { UnavailableView } from "./views/RepositoryShared";
import { SpaceView } from "./views/SpacesView";
import { TimelineOptionsView } from "./views/TimelineOptions";
import { WorkspaceNavigation, useWorkspaceNavigation } from "./views/WorkspaceNavigation";
import { WorkspaceDetailView, WorkspacesListView, type InitiativeGroup, type WorkspaceRef, type WorkspaceScoped } from "./views/WorkspacesView";

// Verbatim from render() in the previous repository-app.js. These are live
// bookmark targets, so dropping any of them silently breaks saved links.
const ALIASES: Record<string, string> = {
  github: "connect", sources: "repositories", work: "intents", workflow: "intent",
  reports: "portfolio", activity: "sessions", spaces: "workspaces",
  "visual-options": "portfolio", "intent-options": "intents",
};

export function resolveView(params: URLSearchParams): string {
  const requested = params.get("view") || "portfolio";
  // Old bookmarks used "initiative" for a workflow; new group ids are
  // namespaced, so a 64-char digest here means an intent checkpoint.
  if (requested === "initiative" && /^[a-f0-9]{64}$/.test(params.get("id") || "")) return "intent";
  return ALIASES[requested] ?? requested;
}

const LAYOUT_KEY = "aidlc.portfolio.layout";

/** Was preferredLayout(). */
function preferredLayout(): string {
  try { return localStorage.getItem(LAYOUT_KEY) || "map"; } catch { return "map"; }
}

/**
 * The hash render() settled on before drawing: "github" and "intent-options"
 * were rewritten to their canonical targets, and the portfolio home always
 * carries its full state, with the remembered layout when the hash names none.
 */
export function canonicalHash(hash: string): string {
  const params = paramsOf(hash);
  const requested = params.get("view") || "portfolio";
  if (requested === "github") return href("connect", { provider: "github" });
  if (requested === "intent-options") return intentListHref(params);
  if (resolveView(params) === "portfolio") {
    const layout = params.get("layout") || params.get("option") || preferredLayout();
    return portfolioHref(params, { layout });
  }
  return hash;
}

/** Views this module renders itself; they report rendered() once their data is on screen. */
const OWN_VIEWS = new Set(["portfolio", "intents", "attention", "sessions", "intent", "repositories", "guide"]);
/** Views the refresh loop leaves alone, or only refreshes the header summary for. */
const STABLE_VIEWS = ["connect", "github", "guide", "commit"];
const SUMMARY_ONLY_VIEWS = ["timeline-options", "learning-options", "learnings", "coaching"];

type Connection = { text: string; dot: boolean };
const CONNECTING: Connection = { text: "Connecting", dot: true };
const COMMITTED: Connection = { text: "Committed checkpoints", dot: true };
// textContent assignments: they replaced the dot as well.
const NEEDS_ATTENTION: Connection = { text: "Connection needs attention", dot: false };
const UNAVAILABLE: Connection = { text: "Connection unavailable · view retained", dot: false };

/** Reports the workspace in scope out of the sidebar's context, for the breadcrumbs. */
function WorkspaceReporter({ onWorkspace }: { onWorkspace: (workspace: WorkspaceRef | null) => void }) {
  const workspace = useWorkspaceNavigation()?.workspace ?? null;
  useEffect(() => { onWorkspace(workspace); }, [workspace, onWorkspace]);
  return null;
}

/** The `#content h1` text the breadcrumbs fall back to, kept current as the page changes. */
function useContentTitle(): string {
  const [title, setTitle] = useState("");
  useEffect(() => {
    const content = document.getElementById("content");
    if (!content) return;
    const read = () => setTitle(content.querySelector("h1")?.textContent || "");
    read();
    const observer = new MutationObserver(read);
    observer.observe(content, { childList: true, subtree: true, characterData: true });
    return () => observer.disconnect();
  }, []);
  return title;
}

function ViewContent({ app, initiativeProps, onLoaded }: { app: PortfolioApp; initiativeProps: InitiativeViewProps; onLoaded: () => void }) {
  const { view, params, navigate, openModal, closeModal, toast, session, dialogs, reload } = app;
  // The views that load their own data: the refresh loop re-fetches them in
  // place through refreshKey, and they report back once data is on screen.
  const refresh = { refreshKey: reload, onLoaded };
  const link = (id: string) => dialogs.openLinker(id);
  switch (view) {
    case "portfolio": return <><OverviewView /><InReviewPanel /></>;
    case "intents": return <IntentListView />;
    case "attention": return <IntentListView attention />;
    case "sessions": return <SessionsView />;
    case "intent": return <IntentCheckpointView />;
    case "repositories": return <RepositoriesView />;
    case "guide": return <GuideView />;
    case "initiatives":
      return <><InitiativesListView {...initiativeProps} {...refresh} /><HeadingInsertions onLink={link} linkButton={false} /></>;
    case "initiative": return <InitiativeDetailView {...initiativeProps} {...refresh} />;
    case "learnings": return <LearningsView params={params} navigate={navigate} onOpenModal={openModal} onCloseModal={closeModal} />;
    case "coaching": return <CoachingView />;
    case "learning-options": return <LearningsOptionsView params={params} navigate={navigate} onOpenModal={openModal} onCloseModal={closeModal} />;
    case "workspaces":
      return (
        <WorkspacesListView query={params} navigate={navigate} canConnectOrganization={isWorkspaceAdmin(session)} {...refresh}
          renderCards={(workspaces: WorkspaceCardRow[], intents: PortfolioIntent[], query: URLSearchParams, groups: InitiativeGroup[]) => <WorkspaceCards workspaces={workspaces} intents={intents} params={query} initiativeGroups={groups} />} />
      );
    case "workspace": return <><WorkspaceDetailView query={params} {...refresh} /><HeadingInsertions onLink={link} linkButton /></>;
    case "space": return <><SpaceView params={params} {...refresh} /><HeadingInsertions onLink={link} linkButton /></>;
    case "timeline-options": return <TimelineOptionsView params={params} navigate={navigate} onOpenModal={openModal} onCloseModal={closeModal} />;
    case "connect": return <ProviderConnections params={params} workspaceAdmin={isWorkspaceAdmin(session)} navigate={navigate} toast={toast} onOpenGit={app.openLocalForm} />;
    // `views[view] || overview`: an unknown view draws the portfolio home.
    default: return <OverviewView />;
  }
}

export function App() {
  const { hash, navigate, replace, nonce } = useHash();
  const canonical = canonicalHash(hash);
  const params = useMemo(() => paramsOf(canonical), [canonical]);
  const view = resolveView(params);
  const modal = useModal();

  const [phase, setPhase] = useState<"loading" | "login" | "ready">("loading");
  const [session, setSession] = useState<Session | null>(null);
  // #profile-name / #profile-role were only written while signed in, so they
  // keep the last principal through a sign-out.
  const [profile, setProfile] = useState<Principal | null>(null);
  const [publication, setPublication] = useState<Publication | undefined>(undefined);
  const [toast, setToast] = useState<{ message: string | null; visible: boolean }>({ message: null, visible: false });
  const [connection, setConnection] = useState<Connection>(CONNECTING);
  const [mountKey, setMountKey] = useState(0);
  const [reload, setReload] = useState(0);
  const [viewError, setViewError] = useState<{ message: string; key: string } | null>(null);
  const [detail, setDetail] = useState<WorkspaceScoped | null>(null);
  const [crumbWorkspace, setCrumbWorkspace] = useState<WorkspaceRef | null>(null);
  const [rememberedPortfolio, setRememberedPortfolio] = useState("#view=portfolio");
  const title = useContentTitle();

  const toastTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const lastRefresh = useRef(0);
  const portfolioCache = useRef<PortfolioCacheEntry | null>(null);
  // What was focused when the current render started, for focus restoration.
  const focused = useRef<{ portfolioView?: string; intentLayout?: string }>({});
  const captureFocus = useCallback(() => {
    const active = document.activeElement;
    focused.current = active instanceof HTMLElement
      ? { portfolioView: active.dataset.portfolioView, intentLayout: active.dataset.intentLayout } : {};
  }, []);

  const ready = phase === "ready" && session?.authenticated ? session : null;
  const renderKey = `${canonical}|${mountKey}|${nonce}|${reload}`;
  const renderKeyRef = useRef(renderKey);
  renderKeyRef.current = renderKey;

  // The alias canonicalisation: history.replaceState, so no hashchange.
  useEffect(() => { if (location.hash !== canonical) replace(canonical); }, [canonical, replace]);

  // lastPortfolio: the canonical portfolio hash while on it, the portfolio an
  // intent was opened from, otherwise the last one remembered.
  const lastPortfolio = view === "portfolio" ? canonical
    : view === "intent" && params.get("from") === "portfolio" ? portfolioHref(params) : rememberedPortfolio;
  useEffect(() => { setRememberedPortfolio(lastPortfolio); }, [lastPortfolio]);

  useDocumentTitle(view);
  // api() only wrote #publication when a response carried a publication.
  useEffect(() => observePublication(p => { if (p) setPublication(p); }), []);

  const showToast = useCallback((message: string) => {
    setToast({ message, visible: true });
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(current => ({ ...current, visible: false })), 5000);
  }, []);

  /** login(): forget the views' state and show the sign-in card. */
  const enterLogin = useCallback(() => {
    setCsrf(undefined);
    setMountKey(k => k + 1);
    setPhase("login");
  }, []);

  // A 401 from any request, the self-loading views' included, does what
  // failed() does for one: forget the session and show the sign-in card.
  useEffect(() => observeUnauthorized(() => { setSession(null); enterLogin(); }), [enterLogin]);

  // `if (!session?.authenticated) session = await api("/api/session")`.
  useEffect(() => {
    if (phase !== "loading") return;
    let live = true;
    api<Session>("/api/session").then(
      next => {
        if (!live) return;
        setCsrf(next.csrf);
        setSession(next);
        if (next.authenticated) { setProfile(next.principal); setPhase("ready"); } else enterLogin();
      },
      () => {
        if (!live) return;
        setConnection(NEEDS_ATTENTION);
        enterLogin();
      },
    );
    return () => { live = false; };
  }, [phase, enterLogin]);

  const reloadView = useCallback(() => { captureFocus(); setReload(n => n + 1); }, [captureFocus]);
  /** data-action="refresh": portfolioCache = null; workspaceNavigation.reset(); render(). */
  const refreshViews = useCallback(() => {
    portfolioCache.current = null;
    captureFocus();
    setMountKey(k => k + 1);
    setPhase(current => (current === "ready" ? current : "loading"));
  }, [captureFocus]);

  /** The self-loading views' report: only the lastRefresh stamp of rendered(), no focus restoration. */
  const stampRefresh = useCallback(() => { lastRefresh.current = Date.now(); }, []);

  const rendered = useCallback((renderedView: string) => {
    lastRefresh.current = Date.now();
    setConnection(COMMITTED);
    const current = paramsOf(location.hash);
    if (renderedView === "portfolio") {
      const layout = portfolioState(current).layout;
      try { localStorage.setItem(LAYOUT_KEY, layout); } catch {}
      if (focused.current.portfolioView) document.querySelector<HTMLElement>(`[data-portfolio-view="${layout}"]`)?.focus({ preventScroll: true });
    }
    if (["intents", "attention"].includes(renderedView) && focused.current.intentLayout) {
      document.querySelector<HTMLElement>(`.intent-view-switch [data-intent-layout="${intentLayout(current)}"]`)?.focus({ preventScroll: true });
    }
    focused.current = {};
  }, []);

  const failed = useCallback((error: unknown) => {
    setConnection(NEEDS_ATTENTION);
    if (error instanceof ApiError && error.status === 401) {
      setSession(null);
      enterLogin();
      return;
    }
    setViewError({ message: error instanceof Error ? error.message : "Request failed.", key: renderKeyRef.current });
  }, [enterLogin]);

  // The views this module does not render itself have no rendered() call of
  // their own; render() ran its post-render steps once per navigation.
  useEffect(() => {
    if (ready && !OWN_VIEWS.has(view)) rendered(view);
  }, [renderKey, ready, view, rendered]);

  // hashchange: render(), then scroll to the top. The focus capture is the
  // start of that render().
  useEffect(() => {
    const onHash = () => { captureFocus(); scrollTo({ top: 0 }); };
    const onPop = () => captureFocus();
    addEventListener("hashchange", onHash);
    addEventListener("popstate", onPop);
    return () => { removeEventListener("hashchange", onHash); removeEventListener("popstate", onPop); };
  }, [captureFocus]);

  const preview = useNavigationPreview({ api, session: ready, view, query: params, intentListHref });

  const onChanged = useCallback((removedId?: string) => {
    portfolioCache.current = null;
    setMountKey(k => k + 1);
    setRememberedPortfolio(current => {
      const remembered = new URLSearchParams(current.slice(1));
      return removedId && remembered.get("initiative") === removedId ? portfolioHref(remembered, { initiative: "" }) : current;
    });
  }, []);

  const initiativeProps: InitiativeViewProps = {
    query: params, navigate, canManage: !!ready && canManageInitiatives(ready),
    onOpenModal: modal.open, onCloseModal: modal.close, toast: showToast, onChanged,
  };
  const dialogs = useInitiativeDialogs(initiativeProps);

  // The attention dialog's "Open intent" link carries the list or portfolio
  // state the reader is in, read from the hash when the dialog opens.
  const attentionHref = useCallback((record: AttentionRecord) => {
    const p = paramsOf(location.hash), current = p.get("view");
    const state: HrefValues = current === "portfolio" ? { ...portfolioState(p), from: "portfolio" }
      : current === "intents" || current === "attention" ? { ...intentListState(p), from: current } : {};
    return href("intent", { ...state, id: record.intentId });
  }, []);
  const attention = useAttentionView({ api, intentHref: attentionHref, onOpenModal: modal.open, onCloseModal: modal.close });

  /** Was localForm(). */
  const openLocalForm = useCallback(() => {
    if (!ready) return;
    let busy = false, live = true;
    const footer = (): ReactNode => (
      <><button className="secondary" onClick={modal.close}>Cancel</button><button className="primary" form="local-form" disabled={busy}>Connect repository</button></>
    );
    const body = (
      <LocalRepositoryForm
        principal={ready.principal}
        onBusy={next => { busy = next; if (live) show(); }}
        onGone={() => { live = false; }}
        onConnected={() => {
          modal.close();
          navigate("repositories");
          showToast("Repository connected. Reading committed AIDLC audits.");
        }}
      />
    );
    function show() {
      modal.open({ title: "Connect a Git repository", description: "Read committed AIDLC audits from a local repository or a Git URL.", body, footer: footer() });
    }
    show();
  }, [ready, modal.open, modal.close, navigate, showToast]);

  const signOut = useCallback(async () => {
    // String(): the header value fetch() would have coerced session.csrf to.
    await api("/api/session", { method: "DELETE", headers: { "X-CSRF-Token": String(session?.csrf) } });
    setSession(null);
    portfolioCache.current = null;
    setRememberedPortfolio("#view=portfolio");
    setPhase("loading");
  }, [session]);

  const onRefresh = useCallback(() => {
    refreshViews();
    // navigation-preview.js's own #refresh listener: refreshSummary(true).
    preview.refresh();
  }, [refreshViews, preview.refresh]);

  // The five-second loop at the bottom of repository-app.js.
  const live = useRef({ session, preview, phase });
  live.current = { session, preview, phase };
  useEffect(() => {
    const timer = setInterval(async () => {
      const dialog = document.getElementById("modal");
      if (document.hidden || (dialog instanceof HTMLDialogElement && dialog.open) || document.querySelector("details[open]:not(.workspace-nav-details)") ||
        (matchMedia("(max-width: 800px)").matches && document.querySelector(".workspace-nav-details[open]")) ||
        ["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName ?? "")) return;
      if (Date.now() - lastRefresh.current < 5000) return;
      try {
        const latest = await api<Session>("/api/session");
        const previous = live.current.session;
        const permissionsChanged = JSON.stringify(latest.principal) !== JSON.stringify(previous?.principal);
        setCsrf(latest.csrf);
        if (JSON.stringify(latest) !== JSON.stringify(previous)) setSession(latest);
        if (!latest.authenticated) { enterLogin(); return; }
        if (permissionsChanged) {
          setProfile(latest.principal);
          setMountKey(k => k + 1);
          setPhase("ready");
          return;
        }
        // Keep the reader's selection, focus, and scroll stable until the user refreshes or changes a filter.
        const requested = paramsOf(location.hash).get("view") ?? "";
        if (SUMMARY_ONLY_VIEWS.includes(requested)) { live.current.preview.refresh(); return; }
        if (STABLE_VIEWS.includes(requested)) return;
        if (live.current.phase === "ready") reloadView();
      } catch {
        setConnection(UNAVAILABLE);
      }
    }, 5000);
    return () => clearInterval(timer);
  }, [enterLogin, reloadView]);

  const app: PortfolioApp | null = ready ? {
    session: ready, view, params, navigate, toast: showToast, openModal: modal.open, closeModal: modal.close,
    reload, reloadView, refresh: refreshViews, rendered, failed, preview, openAttention: attention.open,
    dialogs, openLocalForm, portfolioCache, setDetail,
  } : null;

  let content: ReactNode;
  if (phase === "login") {
    content = <LoginView onSignedIn={() => { setSession(null); setPhase("loading"); }} />;
  } else if (!app) {
    content = <div className="loading">Loading your workspace…</div>;
  } else if (viewError && viewError.key === renderKey) {
    content = <UnavailableView message={viewError.message} onRetry={refreshViews} />;
  } else {
    content = (
      <PortfolioAppProvider value={app}>
        <WorkspaceNavigation key={`${mountKey}:${nonce}`} view={view} query={params} principal={app.session.principal}
          intent={view === "intent" ? detail : null}>
          <WorkspaceReporter onWorkspace={setCrumbWorkspace} />
          <ViewContent app={app} initiativeProps={initiativeProps} onLoaded={stampRefresh} />
        </WorkspaceNavigation>
      </PortfolioAppProvider>
    );
  }

  const pill = connection.dot
    ? <ConnectionPill connection={ready ? preview.connection : null}>{connection.text}</ConnectionPill>
    : <span id="connection" className="connection">{connection.text}</span>;

  return (
    <>
      {/* The app routes on the hash, so following href="#content" read as an
          empty view and sent the reader to the portfolio home. Move focus to
          the content instead and leave the URL alone. */}
      <a className="skip-link" href="#content" onClick={event => {
        event.preventDefault();
        const content = document.getElementById("content");
        content?.focus();
        content?.scrollIntoView();
      }}>Skip to content</a>
      <Header
        view={view}
        session={profile ? { authenticated: true, principal: profile } : null}
        portfolioHref={lastPortfolio}
        nav={ready ? <PreviewPageNav view={view} portfolioHref={lastPortfolio} /> : <nav id="nav" aria-label="Portfolio page navigation"></nav>}
      >
        <NavigationPreview api={api} session={ready} state={preview} view={view} />
      </Header>
      {ready && <GuideTour view={view} />}
      <div className="main">
        <TopBar
          view={view}
          breadcrumbs={ready ? <PreviewBreadcrumbs view={view} portfolioHref={lastPortfolio} workspace={crumbWorkspace} title={title} /> : (
            <div className="breadcrumbs"><span>Portfolio</span><span>/</span><strong id="breadcrumb">Home</strong></div>
          )}
          connectionPill={pill}
          onRefresh={onRefresh}
          onSignOut={() => { void signOut(); }}
          showSignOut={!!ready && ready.mode !== "local"}
        />
        <main id="content" tabIndex={-1} aria-live="polite">{content}</main>
        <footer>
          <span>AIDLC Dashboard <span className="muted">· Committed checkpoints.</span></span>
          <span id="publication">{publicationLabel(publication, date)}</span>
        </footer>
      </div>
      <Modal request={modal.request} onClose={modal.close} />
      <Toast message={toast.message} visible={toast.visible} />
    </>
  );
}
