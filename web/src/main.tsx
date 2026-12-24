import { StrictMode, useCallback, useEffect, useState, type MouseEvent } from "react";
import { createRoot } from "react-dom/client";
import { api, describe } from "./api";
import { type AuthStatus, Brand, Enroll, SignIn, takeSsoResult, Unreachable } from "./auth";
import { FlowEditor } from "./flow/FlowEditor";
import { Notifications } from "./Notifications";
import { Settings } from "./Settings";
import { ask, Icon, type IconName, Overlays, toast } from "./ui";
import "./styles.css";

type Page = "routing" | "notifications" | "settings";
const pages: { page: Page; path: string; label: string; icon: IconName }[] = [
  { page: "routing", path: "/", label: "Routing", icon: "routing" },
  { page: "notifications", path: "/notifications", label: "Notifications", icon: "bell" },
  { page: "settings", path: "/settings", label: "Settings", icon: "settings" },
];

const currentPage = (): Page => pages.find((p) => p.path === location.pathname)?.page ?? "routing";

// Read once, at load: the server's verdict on a single sign-on it just sent the browser back from.
const ssoResult = takeSsoResult();

function App() {
  const [status, setStatus] = useState<AuthStatus>();
  const [unreachable, setUnreachable] = useState(false);
  const [page, setPage] = useState<Page>(currentPage);
  const [dirty, setDirty] = useState(false);
  // The editor stays loaded once it's been opened, so unsaved changes survive a look at another
  // page, or a session that ran out.
  const [editorOpen, setEditorOpen] = useState(false);
  const enrollToken = location.pathname === "/enroll" ? location.hash.slice(1) : "";

  const check = useCallback(() => {
    api<AuthStatus>("/api/auth/status")
      .then((s) => {
        setStatus(s);
        setUnreachable(false);
      })
      .catch(() => setUnreachable(true));
  }, []);
  useEffect(check, [check]);
  useEffect(() => {
    const out = () => setStatus((s) => (s ? { ...s, signedIn: false } : s));
    const pop = () => setPage(currentPage());
    window.addEventListener("signed-out", out);
    window.addEventListener("popstate", pop);
    return () => {
      window.removeEventListener("signed-out", out);
      window.removeEventListener("popstate", pop);
    };
  }, []);

  const signedIn = Boolean(status?.signedIn) && !enrollToken;
  useEffect(() => {
    if (signedIn && page === "routing") setEditorOpen(true);
  }, [signedIn, page]);
  useEffect(() => {
    const label = pages.find((p) => p.page === page)!.label;
    document.title = signedIn ? `${dirty ? "• " : ""}${label} · Switchboard` : "Switchboard";
  }, [page, signedIn, dirty]);

  if (!status) return unreachable ? <Unreachable onRetry={check} /> : null;
  if (enrollToken) return unreachable ? <Unreachable onRetry={check} /> : <Enroll token={enrollToken} sso={status.sso} onDone={check} />;

  const go = (e: MouseEvent, p: (typeof pages)[number]) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    if (location.pathname + location.search !== p.path) history.pushState(null, "", p.path);
    setPage(p.page);
  };

  async function signOut() {
    const yes =
      !dirty ||
      (await ask({
        title: "Sign out without saving?",
        body: "The routing has unsaved changes, which will be lost.",
        action: "Sign out",
        danger: true,
      }));
    if (!yes) return;
    try {
      await api("/api/auth/logout", { method: "POST" });
      setEditorOpen(false);
      setDirty(false);
      setStatus((s) => s && { ...s, signedIn: false });
      check();
    } catch (e) {
      toast(`Couldn't sign out: ${describe(e)}`, { kind: "error" });
    }
  }

  return (
    <>
      {!signedIn && (
        <div className="auth-layer">
          {unreachable ? (
            <Unreachable onRetry={check} />
          ) : (
            <SignIn status={status} ssoResult={ssoResult} unsaved={editorOpen && dirty} onDone={check} />
          )}
        </div>
      )}
      {(signedIn || editorOpen) && (
        <div className="app" inert={!signedIn}>
          <header className="topbar">
            <Brand />
            <nav>
              {pages.map((p) => (
                <a
                  key={p.page}
                  href={p.path}
                  className="tab"
                  aria-current={page === p.page ? "page" : undefined}
                  title={p.label}
                  onClick={(e) => go(e, p)}
                >
                  <Icon name={p.icon} />
                  <span className="tab-label">{p.label}</span>
                  {p.page === "routing" && dirty && <span className="tab-dot" title="Unsaved changes" />}
                </a>
              ))}
            </nav>
            <div className="spacer" />
            <button type="button" className="ghost" title="Sign out" aria-label="Sign out" onClick={signOut}>
              <Icon name="signOut" /> <span className="wide-only">Sign out</span>
            </button>
          </header>
          <main>
            {editorOpen && (
              <div className={`page ${page === "routing" ? "" : "away"}`} inert={page !== "routing"}>
                <FlowEditor active={signedIn && page === "routing"} onDirty={setDirty} />
              </div>
            )}
            {signedIn && page === "notifications" && <Notifications />}
            {signedIn && page === "settings" && <Settings sso={status.sso} ssoResult={ssoResult} />}
          </main>
        </div>
      )}
    </>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
    <Overlays />
  </StrictMode>,
);
