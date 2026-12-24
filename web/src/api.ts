// Typed calls to the switchboard server. Everything goes through `api()`.

export class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
    public details: string[] = [],
  ) {
    super(message);
  }
}

export async function api<T>(path: string, init: RequestInit & { json?: unknown } = {}): Promise<T> {
  const { json, ...rest } = init;
  let res: Response;
  let text: string;
  try {
    res = await fetch(path, {
      ...rest,
      credentials: "same-origin",
      headers: json !== undefined ? { "Content-Type": "application/json", ...rest.headers } : rest.headers,
      body: json !== undefined ? JSON.stringify(json) : rest.body,
    });
    text = await res.text();
  } catch {
    throw new Error("the server can't be reached");
  }
  let body;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    throw new ApiError(res.ok ? "the server's answer couldn't be read" : plainError(res.status, text), res.status);
  }
  if (!res.ok) {
    if (res.status === 401 && !path.startsWith("/api/auth/")) window.dispatchEvent(new Event("signed-out"));
    throw new ApiError(body?.error ?? `HTTP ${res.status}`, res.status, body?.details ?? []);
  }
  return body as T;
}

/** An error answer that isn't the server's usual JSON. */
function plainError(status: number, text: string): string {
  // A proxy in front of the server answers with a page of its own when the server is down.
  if ([502, 503, 504].includes(status)) return `the server can't be reached (HTTP ${status})`;
  if (status === 413) return "it's too large for the server";
  // The web framework's own refusals are one line of plain text.
  const line = text.trim();
  return line && line.length <= 200 && !/[<\n]/.test(line) ? `${line} (HTTP ${status})` : `HTTP ${status}`;
}

// ---- Graph -------------------------------------------------------------------------------------

export type Condition = { field: string; op: Op; value: unknown };
export type Op =
  | "eq" | "ne" | "contains" | "not_contains" | "matches"
  | "gt" | "gte" | "lt" | "lte" | "exists" | "not_exists";

export type SourceData = { name: string; /** The icon URL for notifications that don't bring their own. */ icon?: string };
export type FilterData = { name: string; mode: "all" | "any"; conditions: Condition[] };
export type RetryPolicy = {
  maxAttempts: number;
  initialBackoffSecs: number;
  maxBackoffSecs: number;
  giveUpAfterSecs: number;
};
export type QuietHours = {
  enabled: boolean;
  /** "HH:MM"; an end not after the start runs past midnight. */
  start: string;
  end: string;
  /** Days a quiet period starts on, 0 (Sunday) to 6 (Saturday). */
  days: number[];
  /** IANA name; empty is the server's time zone. */
  timezone: string;
  action: "hold" | "drop";
  /** Notifications with at least this priority go through anyway; null lets nothing through. */
  minPriority: number | null;
};
export type DedupData = { name: string; key: string; windowSecs: number };
export type HttpData = {
  name: string;
  method: string;
  url: string;
  headers: { name: string; value: string }[];
  body: string;
  timeoutSecs: number;
  retry: RetryPolicy;
  quietHours?: QuietHours;
  /** Which preset it was made from, for the icon. The server ignores it. */
  preset?: string;
};
/** What every target has. */
type TargetCommon = {
  name: string;
  timeoutSecs: number;
  retry: RetryPolicy;
  quietHours?: QuietHours;
};
export type DiscordData = TargetCommon & {
  /** The channel webhook; it is a credential. */
  webhookUrl: string;
  /** Empty keeps the webhook's own name. */
  username: string;
  icon: "avatar" | "thumbnail" | "none";
  mention: string;
  /** The lowest priority that mentions; null never does. */
  mentionPriority: number | null;
};
export type NtfyData = TargetCommon & {
  server: string;
  topic: string;
  /** An access token, for reserved topics or servers with access control. */
  token: string;
  tags: boolean;
  markdown: boolean;
};
export type AgentMailData = TargetCommon & {
  /** Write-only: the server never sends a saved key back. Empty keeps the saved one. */
  apiKey: string;
  /** From the server: a key is saved. */
  apiKeySet?: boolean;
  /** The inbox it is sent from, by its email address. */
  inbox: string;
  to: string[];
  region: "us" | "eu";
  /** The most emails in a day, one per recipient; null is no limit, left out is the free plan's 100. */
  dailyLimit?: number | null;
};
/** AgentMail's free plan. */
export const FREE_DAILY_EMAILS = 100;
export const dailyLimitOf = (d: AgentMailData) => (d.dailyLimit === undefined ? FREE_DAILY_EMAILS : d.dailyLimit);
/** Emails sent today by each AgentMail target in the saved graph, by its id. */
export type EmailUsage = { sent: Record<string, number>; /** When the count starts over. */ resetsAt: number };
export type MonitorData = TargetCommon & {
  /** The board's address. */
  url: string;
  textSize: number;
  showSource: boolean;
};
export type AppriseData = {
  name: string;
  /** The Apprise API server. */
  url: string;
  /** Apprise URLs (stateless), used when `key` is empty. */
  urls: string[];
  /** A configuration saved on the Apprise server (stateful). */
  key: string;
  tag: string;
  title: string;
  body: string;
  format: "text" | "markdown" | "html";
  headers: { name: string; value: string }[];
  timeoutSecs: number;
  retry: RetryPolicy;
  quietHours?: QuietHours;
};
export type TargetData = HttpData | DiscordData | NtfyData | AgentMailData | MonitorData | AppriseData;

export type GroupData = { name: string };

export const targetTypes = ["http", "discord", "ntfy", "agentmail", "claude-monitor", "apprise"] as const;
export type TargetType = (typeof targetTypes)[number];
export type NodeType = "source" | "filter" | "dedup" | "group" | TargetType;
export type NodeData = SourceData | FilterData | DedupData | GroupData | TargetData;
export const isTarget = (type: string | undefined): type is TargetType => targetTypes.includes(type as TargetType);
/** A target, or a group of them: what a group or a fallback edge may lead to. */
export const delivers = (type: string | undefined) => isTarget(type) || type === "group";
export type GraphNode = {
  id: string;
  type: NodeType;
  position: { x: number; y: number };
  data: NodeData;
};
export type GraphEdge = { id: string; source: string; target: string; sourceHandle?: string | null };
export type Graph = { nodes: GraphNode[]; edges: GraphEdge[] };

export type GraphResponse = {
  version: number;
  graph: Graph;
  tokens: Record<string, { prefix: string; createdAt: number }>;
};

// ---- Notifications ----------------------------------------------------------------------------

export type Notification = {
  id: string;
  sourceId: string;
  sourceName: string;
  receivedAt: number;
  title: string | null;
  body: string | null;
  priority: number;
  tags: string[];
  url: string | null;
  icon: string | null;
  data: Record<string, unknown>;
  routing: "received" | "routed" | "unrouted" | "duplicate";
  /** Why routing turned out as it did, such as a dedupe node's verdict. */
  notes: { text: string; notificationId?: string }[];
  /** Counts for the target filtered on, when there is one. */
  deliveries: { delivered: number; pending: number; retrying: number; held: number; skipped: number; failed: number };
};

export type TargetOption = { id: string; name: string; inGraph: boolean };

export type Attempt = {
  startedAt: number;
  durationMs: number;
  ok: boolean;
  httpStatus: number | null;
  error: string | null;
  response: string | null;
};

export type Delivery = {
  id: string;
  targetId: string;
  targetName: string;
  parentId: string | null;
  status: "pending" | "sending" | "delivered" | "failed" | "skipped";
  attempts: number;
  nextAttemptAt: number;
  /** When quiet hours held it back, the time they end. */
  heldUntil: number | null;
  lastError: string | null;
  createdAt: number;
  finishedAt: number | null;
  tries: Attempt[];
};

export type NotificationDetail = Notification & { deliveryList: Delivery[] };

export type TestOutcome = {
  ok: boolean;
  httpStatus: number | null;
  error: string | null;
  response: string | null;
  durationMs: number;
  request: { method: string; url: string; headers: [string, string][]; body: string } | null;
};

// ---- Helpers ----------------------------------------------------------------------------------

/** An error as one line for the GUI, with the server's details when it sent some. */
export function describe(e: unknown): string {
  if (e instanceof ApiError) return e.details.length ? `${e.message}: ${e.details.join("; ")}` : e.message;
  return e instanceof Error ? e.message : String(e);
}

/** The server's messages start in lower case, to follow a colon. This makes one stand on its own. */
export const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

export function timeAgo(ms: number): string {
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 0) return `in ${roughDuration(-s)}`;
  if (s < 10) return "just now";
  return `${roughDuration(s)} ago`;
}

function roughDuration(s: number): string {
  if (s < 60) return `${s} s`;
  const minutes = Math.round(s / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.round(s / 3600);
  if (hours < 24) return `${hours} h`;
  const days = Math.round(s / 86400);
  return days === 1 ? "1 day" : `${days} days`;
}

/** A length of time in full, such as "10 min" or "1 h 30 min". */
export function formatDuration(s: number): string {
  const parts = [
    [Math.floor(s / 86400), "d"],
    [Math.floor((s % 86400) / 3600), "h"],
    [Math.floor((s % 3600) / 60), "min"],
    [s % 60, "s"],
  ].filter(([n]) => n);
  return parts.map(([n, unit]) => `${n} ${unit}`).join(" ") || "0 s";
}

/** How long a request took: "412 ms" or "10.2 s". */
export const formatMs = (ms: number) => (ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`);

/** A date and time to the second unless told otherwise, with the year only when it isn't this one. */
export function formatTime(ms: number, seconds = true): string {
  const d = new Date(ms);
  return d.toLocaleString(undefined, {
    year: d.getFullYear() === new Date().getFullYear() ? undefined : "numeric",
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: seconds ? "2-digit" : undefined,
  });
}

export function formatDate(ms: number): string {
  return new Date(ms).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

export const priorityNames: Record<number, string> = { 1: "Lowest", 2: "Low", 3: "Normal", 4: "High", 5: "Urgent" };

/**
 * Calls `onEvent` for every server event, reconnecting by itself, and `onConnected` as the
 * connection comes and goes. Returns a function that stops it.
 */
export function subscribe(
  onEvent: (e: { kind: string; notificationId: string }) => void,
  onConnected: (connected: boolean) => void,
): () => void {
  const source = new EventSource("/api/events");
  source.onopen = () => onConnected(true);
  source.onerror = () => onConnected(false);
  source.onmessage = (m) => {
    try {
      onEvent(JSON.parse(m.data));
    } catch {
      /* ignore a malformed event */
    }
  };
  return () => source.close();
}
