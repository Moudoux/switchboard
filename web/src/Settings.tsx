import { useCallback, useEffect, useState, type ReactNode } from "react";
import { api, describe, formatDate, formatTime, sentence, timeAgo } from "./api";
import { type AuthStatus, describeError, describeSso, guessDeviceName, registerPasskey, startSso } from "./auth";
import { ask, Callout, Icon, type IconName, toast } from "./ui";

type Passkey = { id: string; name: string; createdAt: number; lastUsedAt: number | null };
type Identity = {
  id: number;
  issuer: string;
  subject: string;
  label: string;
  createdAt: number;
  lastUsedAt: number | null;
  /** From the provider that's set up now; others can't sign in. */
  active: boolean;
};

export function Settings({ sso, ssoResult }: { sso: AuthStatus["sso"]; ssoResult?: string }) {
  const [keys, setKeys] = useState<Passkey[]>();
  const [identities, setIdentities] = useState<Identity[]>([]);
  const [name, setName] = useState(guessDeviceName());
  const [result, setResult] = useState(ssoResult ? describeSso(ssoResult) : undefined);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    try {
      const [k, i] = await Promise.all([api<Passkey[]>("/api/passkeys"), api<Identity[]>("/api/sso/identities")]);
      setKeys(k);
      setIdentities(i);
      setError(undefined);
    } catch (e) {
      setError(`Couldn't load the settings: ${describe(e)}`);
    }
  }, []);
  useEffect(() => void load(), [load]);

  async function remove(path: string, done: string) {
    try {
      await api(path, { method: "DELETE" });
      toast(done);
    } catch (e) {
      toast(sentence(describe(e)), { kind: "error" });
    }
    await load();
  }

  return (
    <div className="settings-page">
      <div className="settings">
        <h1>Settings</h1>
        {error && <Callout kind="error">{error}</Callout>}
        {result && <Callout kind={result.ok ? "ok" : "error"}>{result.text}</Callout>}

        <section className="card">
          <header>
            <h2>Passkeys</h2>
            <p className="muted">Sign in with your fingerprint, face or device PIN. Switchboard has no passwords.</p>
          </header>
          {keys?.length === 0 && <p className="placeholder">No passkeys yet.</p>}
          <ul className="credentials">
            {keys?.map((k) => (
              <Credential
                key={k.id}
                icon="key"
                name={k.name}
                createdAt={k.createdAt}
                verb="Added"
                lastUsedAt={k.lastUsedAt}
                action="Remove"
                onAction={async () => {
                  const yes = await ask({
                    title: `Remove the passkey "${k.name}"?`,
                    body: "It can't be used to sign in to Switchboard any more. You may also want to delete it from the device or password manager it's saved in.",
                    action: "Remove passkey",
                    danger: true,
                  });
                  if (yes) await remove(`/api/passkeys/${encodeURIComponent(k.id)}`, "Passkey removed.");
                }}
              />
            ))}
          </ul>
          <form
            className="add-row"
            onSubmit={async (e) => {
              e.preventDefault();
              setBusy(true);
              try {
                await registerPasskey(name.trim());
                toast("Passkey added.");
                await load();
              } catch (err) {
                toast(describeError(err), { kind: "error" });
              } finally {
                setBusy(false);
              }
            }}
          >
            <label>
              <span className="field-label">Name for a new passkey</span>
              <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Such as the device it's on" />
            </label>
            <button type="submit" className="primary" disabled={busy || !name.trim()}>
              <Icon name="plus" /> {busy ? "Waiting for passkey…" : "Add passkey"}
            </button>
          </form>
          <p className="help">
            To set up a device you can't sign in on yet, run <code>switchboard enroll</code> on the server and open the
            link it prints on that device.
          </p>
        </section>

        {(sso || identities.length > 0) && (
          <section className="card">
            <header>
              <h2>Single sign-on</h2>
              <p className="muted">
                {sso?.autoRegister
                  ? "Everyone your provider lets through can sign in, and is added here the first time. To keep someone out, take away their access at the provider: an account you unlink is added again when it signs in."
                  : "Only accounts linked here can sign in. They're recognised by their user id at the provider, not by email address."}
              </p>
            </header>
            {identities.length === 0 && <p className="placeholder">No accounts linked yet.</p>}
            <ul className="credentials">
              {identities.map((i) => (
                <Credential
                  key={i.id}
                  icon="user"
                  name={i.label}
                  title={`User id (sub): ${i.subject}`}
                  detail={
                    <>
                      {i.issuer}
                      {!i.active && <span className="warn-text"> · not the current provider, so it can't sign in</span>}
                    </>
                  }
                  createdAt={i.createdAt}
                  verb="Linked"
                  lastUsedAt={i.lastUsedAt}
                  action="Unlink"
                  onAction={async () => {
                    const yes = await ask({
                      title: `Unlink "${i.label}"?`,
                      body: sso?.autoRegister && i.active
                        ? "It's linked again the next time it signs in. To keep it out, take away its access at the provider."
                        : "It can't sign in to Switchboard any more, unless it's linked again.",
                      action: "Unlink account",
                      danger: true,
                    });
                    if (yes) await remove(`/api/sso/identities/${i.id}`, "Account unlinked.");
                  }}
                />
              ))}
            </ul>
            {sso && (
              <button
                type="button"
                onClick={() => {
                  setResult(undefined);
                  startSso("link").catch((e) => toast(describeError(e), { kind: "error" }));
                }}
              >
                <Icon name="plus" /> Link an account
              </button>
            )}
          </section>
        )}
      </div>
    </div>
  );
}

function Credential({ icon, name, title, detail, verb, createdAt, lastUsedAt, action, onAction }: {
  icon: IconName;
  name: string;
  title?: string;
  detail?: ReactNode;
  verb: string;
  createdAt: number;
  lastUsedAt: number | null;
  action: string;
  onAction: () => void;
}) {
  return (
    <li>
      <span className="credential-icon">
        <Icon name={icon} />
      </span>
      <div>
        <strong title={title}>{name}</strong>
        {detail && <div className="credential-detail">{detail}</div>}
        <div className="credential-detail">
          <span title={formatTime(createdAt)}>
            {verb} {formatDate(createdAt)}
          </span>
          {" · "}
          {lastUsedAt ? <span title={formatTime(lastUsedAt)}>last used {timeAgo(lastUsedAt)}</span> : "never used"}
        </div>
      </div>
      <button type="button" className="small danger" onClick={onAction}>
        {action}
      </button>
    </li>
  );
}
