// Sign-in with passkeys or single sign-on (OpenID Connect), and enrolment. There are no passwords.

import { useState } from "react";
import { browserSupportsWebAuthn, startAuthentication, startRegistration } from "@simplewebauthn/browser";
import { api, sentence } from "./api";
import { Callout, CopyButton, Field, Icon } from "./ui";

type Options = { ceremony: string; options: { publicKey: any } };

export async function signIn() {
  const { ceremony, options } = await api<Options>("/api/auth/login/start", { method: "POST" });
  const credential = await startAuthentication({ optionsJSON: options.publicKey });
  await api("/api/auth/login/finish", { method: "POST", json: { ceremony, credential } });
}

/** Registers a passkey: signed in, or with the token from an enrolment link. */
export async function registerPasskey(name: string, enrollToken?: string) {
  const { ceremony, options } = await api<Options>("/api/auth/register/start", {
    method: "POST",
    json: { name, enrollToken },
  });
  const credential = await startRegistration({ optionsJSON: options.publicKey });
  await api("/api/auth/register/finish", { method: "POST", json: { ceremony, credential } });
}

export type SsoPurpose = "signIn" | "link" | "enroll";

/** Goes to the single sign-on provider. The server sends the browser back to the GUI afterwards. */
export async function startSso(purpose: SsoPurpose, enrollToken?: string) {
  const { url } = await api<{ url: string }>("/api/auth/oidc/start", {
    method: "POST",
    json: { purpose, enrollToken },
  });
  location.assign(url);
}

/** The outcome of a single sign-on, which the server puts in `?sso=` when it sends the browser back. */
export function takeSsoResult(): string | undefined {
  const params = new URLSearchParams(location.search);
  const code = params.get("sso");
  if (!code) return undefined;
  params.delete("sso");
  const rest = params.toString();
  history.replaceState(null, "", location.pathname + (rest ? `?${rest}` : "") + location.hash);
  return code;
}

export function describeSso(code: string): { ok: boolean; text: string } {
  switch (code) {
    case "linked":
      return { ok: true, text: "The account is linked. You can sign in with it from now on." };
    case "unlinked":
      return {
        ok: false,
        text:
          "That account isn't linked to Switchboard yet. Sign in another way and link it under Settings, or run switchboard enroll on the server for a link.",
      };
    case "not-allowed":
      return {
        ok: false,
        text: "That account isn't in a group that may use Switchboard.",
      };
    case "denied":
      return { ok: false, text: "The single sign-on provider didn't sign you in." };
    case "expired":
      return { ok: false, text: "That took too long, or the sign-in was already used. Try again." };
    case "signed-out":
      return { ok: false, text: "You were signed out before the account was linked. Sign in and try again." };
    default:
      return { ok: false, text: "Single sign-on didn't work. The server log has the details." };
  }
}

export function describeError(e: unknown): string {
  if (e instanceof Error) {
    if (e.name === "NotAllowedError") return "The passkey prompt was closed or timed out. Try again when you're ready.";
    if (e.name === "InvalidStateError") return "This device already has a passkey for Switchboard.";
    if (e.name === "SecurityError") return "Passkeys only work over HTTPS with a trusted certificate, or on localhost.";
    return sentence(e.message);
  }
  return String(e);
}

/** Shown instead of the sign-in page when the server didn't say who's signed in. */
export function Unreachable({ onRetry }: { onRetry: () => void }) {
  return (
    <Shell title="Can't reach Switchboard">
      <p className="muted">The server isn't answering. It may be restarting, or your device may be offline.</p>
      <button type="button" className="primary wide" onClick={onRetry}>
        <Icon name="refresh" /> Try again
      </button>
    </Shell>
  );
}

export function Brand() {
  return (
    <div className="brand">
      <svg className="brand-mark" viewBox="0 0 32 32" aria-hidden>
        <rect width="32" height="32" rx="7" />
        <path d="M9 10h6v4H9zm0 8h6v4H9zm8-4h6v4h-6z" />
      </svg>
      <span>Switchboard</span>
    </div>
  );
}

function Shell({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="auth-screen">
      <div className="auth-card">
        <Brand />
        <h1>{title}</h1>
        {children}
      </div>
    </div>
  );
}

export type AuthStatus = {
  signedIn: boolean;
  hasPasskeys: boolean;
  hasIdentities: boolean;
  passkeyLogin: boolean;
  /** Single sign-on, when the server has a provider set up. */
  sso: { label: string; autoRegister: boolean } | null;
};

function SsoButton({ label, purpose, enrollToken, onError }: {
  label: string;
  purpose: SsoPurpose;
  enrollToken?: string;
  onError: (message: string | undefined) => void;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      className="primary wide"
      disabled={busy}
      onClick={async () => {
        setBusy(true);
        onError(undefined);
        try {
          await startSso(purpose, enrollToken);
        } catch (e) {
          onError(describeError(e));
          setBusy(false);
        }
      }}
    >
      <Icon name="user" /> {busy ? "Opening sign-in…" : label}
    </button>
  );
}

const enrollCommand = "docker exec -it switchboard switchboard enroll";

export function SignIn({ status, ssoResult, unsaved, onDone }: {
  status: AuthStatus;
  ssoResult?: string;
  /** The session ran out with changes in the editor, which are still there. */
  unsaved: boolean;
  onDone: () => void;
}) {
  const [error, setError] = useState<string | undefined>(ssoResult && describeSso(ssoResult).text);
  const [busy, setBusy] = useState(false);
  const passkeys = status.passkeyLogin && status.hasPasskeys;
  if (!status.hasPasskeys && !status.hasIdentities && !status.sso?.autoRegister) {
    return (
      <Shell title="Welcome">
        <p>There's no way to sign in yet. Run this on the server:</p>
        <div className="code-block">
          <pre>{enrollCommand}</pre>
          <CopyButton text={enrollCommand} />
        </div>
        <p className="muted">
          It prints a link that works once. Open it here to add your first passkey{status.sso ? " or link single sign-on" : ""}.
        </p>
      </Shell>
    );
  }
  return (
    <Shell title={unsaved ? "Sign in again" : "Sign in"}>
      {unsaved && (
        <Callout>
          Your session ran out. Your unsaved routing changes are still here{passkeys ? "; sign in with a passkey to keep them" : ""}.
        </Callout>
      )}
      {error && <Callout kind="error">{error}</Callout>}
      {status.sso && <SsoButton label={status.sso.label} purpose="signIn" onError={setError} />}
      {passkeys && !browserSupportsWebAuthn() && (
        <Callout kind="warn">This browser can't use passkeys here. Open Switchboard over HTTPS in an up-to-date browser.</Callout>
      )}
      {passkeys && browserSupportsWebAuthn() && (
        <button
          type="button"
          className={status.sso ? "wide" : "primary wide"}
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            setError(undefined);
            try {
              await signIn();
              onDone();
            } catch (e) {
              setError(describeError(e));
            } finally {
              setBusy(false);
            }
          }}
        >
          <Icon name="key" /> {busy ? "Waiting for passkey…" : "Sign in with a passkey"}
        </button>
      )}
      {!passkeys && !status.sso && (
        <p className="muted">
          Signing in with a passkey is turned off. Run <code>switchboard enroll</code> on the server for a link that works
          once.
        </p>
      )}
    </Shell>
  );
}

export function Enroll({ token, sso, onDone }: { token: string; sso: AuthStatus["sso"]; onDone: () => void }) {
  const [name, setName] = useState(guessDeviceName());
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  return (
    <Shell title="Set up sign-in">
      <p className="muted">
        {sso ? "Link your single sign-on account, or add a passkey on this device." : "Add a passkey on this device."} This
        link works once.
      </p>
      {error && <Callout kind="error">{error}</Callout>}
      {sso && (
        <>
          <SsoButton label={sso.label} purpose="enroll" enrollToken={token} onError={setError} />
          <div className="or">or</div>
        </>
      )}
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError(undefined);
          try {
            await registerPasskey(name.trim(), token);
            history.replaceState(null, "", "/");
            onDone();
          } catch (err) {
            setError(describeError(err));
          } finally {
            setBusy(false);
          }
        }}
      >
        <Field label="Name for this passkey" help="So you can tell your passkeys apart later.">
          <input value={name} onChange={(e) => setName(e.target.value)} autoFocus />
        </Field>
        <button type="submit" className={sso ? "wide" : "primary wide"} disabled={busy || !name.trim()}>
          <Icon name="key" /> {busy ? "Waiting for passkey…" : "Add passkey"}
        </button>
      </form>
    </Shell>
  );
}

export function guessDeviceName(): string {
  const ua = navigator.userAgent;
  const os = /Android/.test(ua) ? "Android" : /iPhone|iPad/.test(ua) ? "iOS" : /Mac/.test(ua) ? "Mac" : /Linux/.test(ua) ? "Linux" : /Windows/.test(ua) ? "Windows" : "Device";
  const browser = /Firefox\//.test(ua) ? "Firefox" : /Edg\//.test(ua) ? "Edge" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "";
  return browser ? `${os} · ${browser}` : os;
}
