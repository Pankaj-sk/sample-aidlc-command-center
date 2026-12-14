// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
// The sign-in card, ported from login() in portfolio/web/repository-app.js.
// The resets login() ran before drawing it (connector, timeline options,
// workspace navigation, initiatives, navigation preview; the emptied #nav and
// the hidden Sign out button) are App's: it remounts the views and passes no
// session to the chrome while this is shown.
//
// With --sso-config the card also lists the configured identity providers, and with\n// --github-sign-in a Sign in with GitHub link to /api/github-signin/start.
// Each is a plain link: /api/sso/start redirects to the provider, and a failed
// sign-in comes back as #ssoError=<message>.
import { useEffect, useState } from "react";
import { api, post, type Session } from "../api";
import { paramsOf } from "../router";

// Read before App canonicalises the hash, and only once, so a later sign-out
// does not show an old error again.
let pendingSsoError = typeof location === "undefined" ? "" : paramsOf(location.hash).get("ssoError") ?? "";
const takeSsoError = () => { const message = pendingSsoError; pendingSsoError = ""; return message; };

type SignInOptions = { sso: { id: string; label: string }[]; github: string | null; tokens: boolean };

export function LoginView({ onSignedIn }: { onSignedIn: () => void }) {
  const [error, setError] = useState("");
  const [ssoError] = useState(takeSsoError);
  const [options, setOptions] = useState<SignInOptions>({ sso: [], github: null, tokens: true });
  useEffect(() => {
    let live = true;
    api<Session>("/api/session").then(
      session => { if (live && (session.sso || session.githubSignIn)) setOptions({ sso: session.sso ?? [], github: session.githubSignIn?.label ?? null, tokens: session.tokens !== false }); },
      () => {},
    );
    return () => { live = false; };
  }, []);
  return (
    <section className="card login">
      <p className="eyebrow">AIDLC DASHBOARD</p>
      <h1>Open Portfolio</h1>
      {(options.sso.length > 0 || options.github) && (
        <div className="sso-options">
          <p className="subtitle">Sign in with your organization account.</p>
          {options.sso.map(provider => (
            <a key={provider.id} className="primary" href={`/api/sso/start?provider=${encodeURIComponent(provider.id)}`}>{provider.label}</a>
          ))}
          <p className="form-error" id="sso-error" role="alert">{ssoError}</p>
        </div>
      )}
      {options.tokens && (
        <form
          id="login-form"
          onSubmit={event => {
            event.preventDefault();
            const input = event.currentTarget.querySelector<HTMLInputElement>("#access-token");
            void (async () => {
              try {
                await post("/api/session", { token: input?.value ?? "" });
                onSignedIn();
              } catch (failure) {
                setError(failure instanceof Error ? failure.message : "Request failed.");
              }
            })();
          }}
        >
          <p className="subtitle">{options.sso.length > 0 || options.github ? "Or use" : "Use"} the access token issued by your dashboard administrator.</p>
          <div className="field">
            <label htmlFor="access-token">Access token</label>
            <input id="access-token" type="password" required autoComplete="off" />
          </div>
          <button className="primary">Sign in</button>
          <p className="form-error" id="login-error">{error}</p>
        </form>
      )}
    </section>
  );
}
