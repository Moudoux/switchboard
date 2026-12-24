// Incoming notifications, live, with each one's deliveries and attempts.

import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import {
  api,
  ApiError,
  describe,
  formatMs,
  formatTime,
  priorityNames,
  sentence,
  subscribe,
  timeAgo,
  type Delivery,
  type GraphResponse,
  type Notification,
  type NotificationDetail,
  type TargetOption,
} from "./api";
import { ask, Callout, EmptyState, Icon, RemoteImage, toast } from "./ui";

const PAGE = 50;
/** The most the server sends in one answer. */
const MAX_PAGE = 200;

type Kind = "ok" | "bad" | "pending" | "held" | "muted";

const statuses = [
  { value: "", label: "Any status" },
  { value: "delivered", label: "Delivered" },
  { value: "pending", label: "Sending or retrying" },
  { value: "failed", label: "Failed" },
  { value: "held", label: "Held for quiet hours" },
  { value: "skipped", label: "Skipped in quiet hours" },
  { value: "duplicate", label: "Duplicate" },
  { value: "unrouted", label: "No route" },
];

function summary(n: Notification): { label: string; kind: Kind } {
  if (n.routing === "received") return { label: "Routing", kind: "pending" };
  if (n.routing === "unrouted") return { label: "No route", kind: "muted" };
  if (n.routing === "duplicate") return { label: "Duplicate", kind: "muted" };
  const { delivered, pending, retrying, held, skipped, failed } = n.deliveries;
  if (pending > held) return { label: retrying ? "Retrying" : "Sending", kind: "pending" };
  if (held > 0) return { label: "Held", kind: "held" };
  if (failed > 0) return { label: delivered ? "Partly failed" : "Failed", kind: "bad" };
  if (delivered === 0 && skipped > 0) return { label: "Skipped", kind: "muted" };
  return { label: "Delivered", kind: "ok" };
}

function deliveryState(d: Delivery): { label: string; kind: Kind } {
  if (d.status === "delivered") return { label: "Delivered", kind: "ok" };
  if (d.status === "failed") return { label: "Failed", kind: "bad" };
  if (d.status === "skipped") return { label: "Skipped", kind: "muted" };
  if (d.status === "sending") return { label: "Sending", kind: "pending" };
  if (d.attempts > 0) return { label: `Attempt ${d.attempts + 1} ${d.nextAttemptAt > Date.now() ? timeAgo(d.nextAttemptAt) : "is due"}`, kind: "pending" };
  if (d.heldUntil && d.heldUntil > Date.now()) return { label: `Held until ${formatTime(d.heldUntil, false)}`, kind: "held" };
  return { label: "Queued", kind: "pending" };
}

function Status({ kind, label }: { kind: Kind; label: string }) {
  return <span className={`status ${kind}`}>{label}</span>;
}

function dayName(ms: number): string {
  const day = new Date(ms).toDateString();
  const today = new Date();
  if (day === today.toDateString()) return "Today";
  today.setDate(today.getDate() - 1);
  if (day === today.toDateString()) return "Yesterday";
  return new Date(ms).toLocaleDateString(undefined, {
    weekday: "long", month: "long", day: "numeric",
    year: new Date(ms).getFullYear() === new Date().getFullYear() ? undefined : "numeric",
  });
}

const selectedInUrl = () => new URLSearchParams(location.search).get("id") ?? undefined;

export function Notifications() {
  const [items, setItems] = useState<Notification[]>();
  const [more, setMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [status, setStatus] = useState("");
  const [source, setSource] = useState("");
  const [target, setTarget] = useState("");
  const [query, setQuery] = useState("");
  const [sources, setSources] = useState<{ id: string; name: string }[]>([]);
  const [targets, setTargets] = useState<TargetOption[]>([]);
  const [selected, setSelected] = useState(selectedInUrl);
  const [error, setError] = useState<string>();
  const [connected, setConnected] = useState(true);
  const [tick, setTick] = useState(0);
  const params = useRef({ status, source, query, target });
  params.current = { status, source, query, target };
  const shown = useRef<Notification[]>([]);
  shown.current = items ?? [];
  /** Counts the list's requests, so a slow answer to an old one is ignored. */
  const request = useRef(0);
  const filtered = Boolean(status || source || target || query.trim());

  useEffect(() => {
    api<TargetOption[]>("/api/targets").then(setTargets).catch(() => {});
    api<GraphResponse>("/api/graph")
      .then((r) => setSources(r.graph.nodes.filter((n) => n.type === "source").map((n) => ({ id: n.id, name: n.data.name }))))
      .catch(() => {});
  }, []);

  // The one that's open is in the address, so it can be linked to and Back works.
  useEffect(() => {
    const pop = () => setSelected(selectedInUrl());
    window.addEventListener("popstate", pop);
    return () => window.removeEventListener("popstate", pop);
  }, []);
  const open = useCallback((id: string | undefined, replace = false) => {
    if (id === selectedInUrl()) return;
    history[replace ? "replaceState" : "pushState"](null, "", id ? `/notifications?id=${encodeURIComponent(id)}` : "/notifications");
    setSelected(id);
  }, []);

  // Pages continue after the last row's time and id, since several can share a millisecond.
  const fetchPage = useCallback((limit: number, after?: Notification) => {
    const q = new URLSearchParams({ limit: String(limit) });
    if (after) {
      q.set("before", String(after.receivedAt));
      q.set("beforeId", after.id);
    }
    const { status, source, target, query } = params.current;
    if (status) q.set("status", status);
    if (source) q.set("source", source);
    if (target) q.set("target", target);
    if (query.trim()) q.set("q", query.trim());
    return api<Notification[]>(`/api/notifications?${q}`);
  }, []);

  /** Loads the list again. When it's the same list, what "Load older" added stays. */
  const reload = useCallback(
    async (keep: boolean) => {
      const mine = ++request.current;
      const limit = keep ? Math.min(MAX_PAGE, Math.max(PAGE, shown.current.length)) : PAGE;
      try {
        const page = await fetchPage(limit);
        if (mine !== request.current) return;
        const last = page.at(-1);
        // Without a row in common, more arrived than fits a page, and keeping the rest would hide a gap.
        const ids = new Set(shown.current.map((n) => n.id));
        const older =
          keep && last && page.length === limit && page.some((n) => ids.has(n.id))
            ? shown.current.filter((n) => n.receivedAt < last.receivedAt || (n.receivedAt === last.receivedAt && n.id < last.id))
            : [];
        setItems([...page, ...older]);
        if (!older.length) setMore(page.length === limit);
        setError(undefined);
      } catch (e) {
        if (mine === request.current) setError(describe(e));
      }
    },
    [fetchPage],
  );

  useEffect(() => {
    const t = setTimeout(() => reload(false), query ? 200 : 0);
    return () => clearTimeout(t);
  }, [status, source, query, target, reload]);

  // Live updates: refresh at most twice a second while events arrive, and after a lost connection.
  useEffect(() => {
    let pending: ReturnType<typeof setTimeout> | undefined;
    let lost = false;
    const refresh = () => {
      pending ??= setTimeout(() => {
        pending = undefined;
        reload(true);
        setTick((t) => t + 1);
      }, 500);
    };
    const stop = subscribe(refresh, (up) => {
      setConnected(up);
      if (up && lost) refresh();
      lost = !up;
    });
    return () => {
      stop();
      if (pending) clearTimeout(pending);
    };
  }, [reload]);

  // Keep "5 min ago" true.
  const [, setNow] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);

  async function loadOlder() {
    const list = shown.current;
    if (!list.length) return;
    const mine = ++request.current;
    setLoadingMore(true);
    try {
      const page = await fetchPage(PAGE, list.at(-1));
      if (mine !== request.current) return;
      setItems([...list, ...page]);
      setMore(page.length === PAGE);
    } catch (e) {
      toast(`Couldn't load older notifications: ${describe(e)}`, { kind: "error" });
    } finally {
      setLoadingMore(false);
    }
  }

  function clearFilters() {
    setStatus("");
    setSource("");
    setTarget("");
    setQuery("");
  }

  /** Up and down move through the list. */
  function onListKey(e: KeyboardEvent<HTMLElement>) {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const rows = [...e.currentTarget.querySelectorAll<HTMLButtonElement>(".n-row")];
    const at = rows.indexOf(document.activeElement as HTMLButtonElement);
    const next = rows[at + (e.key === "ArrowDown" ? 1 : -1)];
    if (at < 0 || !next) return;
    e.preventDefault();
    next.focus();
    open(next.dataset.id, true);
  }

  let day = "";
  return (
    <div className={`split ${selected ? "has-detail" : ""}`}>
      <section className="list-pane" aria-label="Notifications">
        <div className="list-filters">
          <div className="search">
            <Icon name="search" />
            <input type="search" aria-label="Search" placeholder="Search titles and bodies" value={query} onChange={(e) => setQuery(e.target.value)} />
          </div>
          <div className="filter-row">
            <select aria-label="Status" className={status ? "set" : ""} value={status} onChange={(e) => setStatus(e.target.value)}>
              {statuses.map((s) => (
                <option key={s.value} value={s.value}>
                  {s.label}
                </option>
              ))}
            </select>
            <select aria-label="Source" className={source ? "set" : ""} value={source} onChange={(e) => setSource(e.target.value)}>
              <option value="">Any source</option>
              {sources.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
            <select aria-label="Target" className={target ? "set" : ""} value={target} onChange={(e) => setTarget(e.target.value)}>
              <option value="">Any target</option>
              {targets.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                  {t.inGraph ? "" : " (removed)"}
                </option>
              ))}
            </select>
          </div>
          {filtered && (
            <div className="filter-note">
              <span>{target ? `Each status shows how it went at ${targets.find((t) => t.id === target)?.name ?? "this target"}.` : "Some notifications are filtered out."}</span>
              <button type="button" className="link" onClick={clearFilters}>
                Clear filters
              </button>
            </div>
          )}
        </div>
        {!connected && <div className="live-lost">Live updates are off. Reconnecting…</div>}
        {error && (
          <div className="pad">
            <Callout kind="error">
              Couldn't load the notifications: {error}
              <div className="callout-actions">
                <button type="button" className="small" onClick={() => reload(true)}>
                  <Icon name="refresh" size={14} /> Try again
                </button>
              </div>
            </Callout>
          </div>
        )}
        {items?.length === 0 &&
          !error &&
          (filtered ? (
            <EmptyState icon="search" title="No matches">
              <p className="muted">No notification fits these filters.</p>
              <button type="button" onClick={clearFilters}>
                Clear filters
              </button>
            </EmptyState>
          ) : (
            <EmptyState icon="bell" title="No notifications yet">
              <p className="muted">They show up here as soon as a source sends one. Each source on the Routing page has an example to try.</p>
            </EmptyState>
          ))}
        <div className="notification-list" onKeyDown={onListKey}>
          {items?.map((n) => {
            const s = summary(n);
            const name = dayName(n.receivedAt);
            const heading = name === day ? null : <h3 className="day-heading">{name}</h3>;
            day = name;
            return (
              <div key={n.id}>
                {heading}
                <button type="button" data-id={n.id} className="n-row" aria-current={selected === n.id || undefined} onClick={() => open(n.id)}>
                  <Priority value={n.priority} />
                  <span className="n-main">
                    <span className="n-top">
                      {n.icon && <RemoteImage key={n.icon} className="n-icon" src={n.icon} />}
                      <span className="n-title">{n.title || n.body}</span>
                      <Status {...s} />
                    </span>
                    {n.title && n.body && <span className="n-body">{n.body}</span>}
                    <span className="n-meta">
                      <span className="n-source">{n.sourceName}</span>
                      <span title={formatTime(n.receivedAt)}>{timeAgo(n.receivedAt)}</span>
                      {n.tags.length > 0 && <span className="n-tags">{n.tags.map((t) => `#${t}`).join(" ")}</span>}
                    </span>
                  </span>
                </button>
              </div>
            );
          })}
        </div>
        {more && (
          <div className="pad">
            <button type="button" className="wide" disabled={loadingMore} onClick={loadOlder}>
              {loadingMore ? "Loading…" : "Load older"}
            </button>
          </div>
        )}
      </section>
      <section className="detail-pane" aria-label="Notification">
        {selected ? (
          <Detail key={selected} id={selected} tick={tick} onSelect={open} />
        ) : (
          items && items.length > 0 && (
            <EmptyState icon="bell" title="Nothing selected">
              <p className="muted">Pick a notification to read it and see where it went.</p>
            </EmptyState>
          )
        )}
      </section>
    </div>
  );
}

function Priority({ value }: { value: number }) {
  return <span className={`prio prio-${value}`} role="img" aria-label={`Priority ${value}`} title={`Priority ${value}: ${priorityNames[value]?.toLowerCase()}`} />;
}

const isHttp = (url: string) => /^https?:\/\//i.test(url.trim());

function Detail({ id, tick, onSelect }: { id: string; tick: number; onSelect: (id: string | undefined) => void }) {
  const [n, setN] = useState<NotificationDetail>();
  const [error, setError] = useState<{ text: string; gone: boolean }>();
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    try {
      setN(await api<NotificationDetail>(`/api/notifications/${encodeURIComponent(id)}`));
      setError(undefined);
    } catch (e) {
      setError({ text: describe(e), gone: e instanceof ApiError && e.status === 404 });
    }
  }, [id]);
  useEffect(() => void load(), [load, tick]);

  const back = (
    <button type="button" className="ghost back" onClick={() => onSelect(undefined)}>
      <Icon name="back" /> All notifications
    </button>
  );
  if (error && !n)
    return (
      <div className="detail">
        {back}
        <Callout kind="error">
          {error.gone ? (
            "This notification has been deleted."
          ) : (
            <>
              Couldn't open this notification: {error.text}.{" "}
              <button type="button" className="link" onClick={() => void load()}>
                Try again
              </button>
            </>
          )}
        </Callout>
      </div>
    );
  if (!n) return null;

  const roots = n.deliveryList.filter((d) => !d.parentId);
  const childrenOf = (d: Delivery) => n.deliveryList.filter((c) => c.parentId === d.id);

  async function sendAgain() {
    const yes = await ask({
      title: "Send this notification again?",
      body: "It goes through the routing as it's saved now, and every matching target gets it once more. Dedupe nodes and quiet hours are ignored.",
      action: "Send again",
    });
    if (!yes) return;
    setBusy(true);
    try {
      const { deliveries } = await api<{ deliveries: number }>(`/api/notifications/${encodeURIComponent(id)}/redeliver`, { method: "POST" });
      if (deliveries) toast(`Sending it to ${deliveries === 1 ? "1 target" : `${deliveries} targets`}.`);
      else toast("No target matches it now, so it wasn't sent.", { kind: "info" });
      await load();
    } catch (e) {
      toast(`Couldn't send it again: ${describe(e)}`, { kind: "error" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <article className="detail">
      {back}
      <header className="detail-head">
        {n.icon && <RemoteImage key={n.icon} className="n-icon large" src={n.icon} />}
        <div>
          <h1>{n.title || "Untitled notification"}</h1>
          <div className="detail-meta">
            <span>{n.sourceName}</span>
            <span title={timeAgo(n.receivedAt)}>{formatTime(n.receivedAt)}</span>
            <span className="with-dot">
              <Priority value={n.priority} /> {priorityNames[n.priority]} priority
            </span>
          </div>
        </div>
      </header>
      {n.body && <p className="detail-body">{n.body}</p>}
      {n.url &&
        (isHttp(n.url) ? (
          <a className="detail-link" href={n.url} target="_blank" rel="noreferrer">
            <Icon name="external" size={14} /> <span>{n.url}</span>
          </a>
        ) : (
          <code className="detail-link">{n.url}</code>
        ))}
      {n.tags.length > 0 && (
        <div className="tags">
          {n.tags.map((t, i) => (
            <span className="tag" key={i}>
              {t}
            </span>
          ))}
        </div>
      )}
      {Object.keys(n.data).length > 0 && (
        <details className="data">
          <summary>
            <Icon name="chevron" size={14} /> Data
          </summary>
          <pre className="code">{JSON.stringify(n.data, null, 2)}</pre>
        </details>
      )}

      <div className="detail-section">
        <h2>Where it went</h2>
        <button type="button" disabled={busy || n.routing === "received"} onClick={sendAgain}>
          <Icon name="send" /> Send again
        </button>
      </div>
      {n.routing === "received" && <p className="muted">It just arrived and is being routed.</p>}
      {n.routing === "unrouted" && (
        <Callout>No target matched when it arrived, so it was only stored. Change the routing, then use Send again.</Callout>
      )}
      {n.notes.map((note, i) => (
        <Callout key={i}>
          {note.text}.{" "}
          {note.notificationId && (
            <button type="button" className="link" onClick={() => onSelect(note.notificationId)}>
              Show the original
            </button>
          )}
        </Callout>
      ))}
      <div className="deliveries">
        {roots.map((d) => (
          <DeliveryCard key={d.id} d={d} childrenOf={childrenOf} onChange={load} />
        ))}
      </div>
    </article>
  );
}

function DeliveryCard({ d, childrenOf, onChange }: { d: Delivery; childrenOf: (d: Delivery) => Delivery[]; onChange: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const fallbacks = childrenOf(d);
  const state = deliveryState(d);
  const action = { failed: "Try again", delivered: "Send again", skipped: "Send now", pending: "", sending: "" }[d.status];

  async function retry() {
    setBusy(true);
    try {
      await api(`/api/deliveries/${encodeURIComponent(d.id)}/retry`, { method: "POST" });
      toast(`Sending it to ${d.targetName}.`);
      await onChange();
    } catch (e) {
      toast(`Couldn't send it: ${describe(e)}`, { kind: "error" });
    } finally {
      setBusy(false);
    }
  }

  // The last attempt's answer already says why it failed; anything else needs saying, such as a daily limit.
  const reason = d.status !== "delivered" && d.lastError !== d.tries.at(-1)?.error ? d.lastError : null;
  return (
    <div className="delivery">
      <div className="delivery-card">
        <div className="delivery-head">
          <strong>{d.targetName}</strong>
          <Status {...state} />
          <span className="spacer" />
          {action && (
            <button type="button" className="small" disabled={busy} onClick={retry}>
              {action}
            </button>
          )}
        </div>
        {reason && <div className="delivery-reason">{sentence(reason)}</div>}
        {d.tries.length > 0 && (
          <ol className="attempts">
            {d.tries.map((a, i) => (
              <li key={i} className={a.ok ? "ok" : "bad"}>
                <Icon name={a.ok ? "check" : "close"} size={14} />
                <span className="attempt-time">{formatTime(a.startedAt)}</span>
                <span className="attempt-result">{a.httpStatus ? `HTTP ${a.httpStatus}` : sentence(a.error ?? (a.ok ? "Sent" : "Failed"))}</span>
                <span className="attempt-duration">{formatMs(a.durationMs)}</span>
                {a.response && !a.ok && <pre className="attempt-response">{a.response}</pre>}
              </li>
            ))}
          </ol>
        )}
      </div>
      {fallbacks.length > 0 && (
        <div className="fallbacks">
          <div className="fallback-label">It gave up, so its fallback took over</div>
          {fallbacks.map((k) => (
            <DeliveryCard key={k.id} d={k} childrenOf={childrenOf} onChange={onChange} />
          ))}
        </div>
      )}
    </div>
  );
}
