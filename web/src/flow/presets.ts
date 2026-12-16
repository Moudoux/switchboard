import type { AgentMailData, AppriseData, DedupData, DiscordData, FilterData, GroupData, HttpData, MonitorData, NtfyData, QuietHours, RetryPolicy, SourceData, TargetData, TargetType } from "../api";

export const defaultRetry: RetryPolicy = {
  maxAttempts: 8,
  initialBackoffSecs: 5,
  maxBackoffSecs: 600,
  giveUpAfterSecs: 6 * 3600,
};

/** Off, but ready to switch on: nights in the browser's time zone, urgent ones still through. */
export const defaultQuietHours = (): QuietHours => ({
  enabled: false,
  start: "22:00",
  end: "07:00",
  days: [0, 1, 2, 3, 4, 5, 6],
  timezone: Intl.DateTimeFormat().resolvedOptions().timeZone ?? "",
  action: "hold",
  minPriority: 5,
});

/** An unguessable ntfy topic. crypto.getRandomValues also works outside a secure context. */
export function randomTopic(): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = crypto.getRandomValues(new Uint8Array(20));
  return "switchboard-" + Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("");
}

export type Preset = {
  type: TargetType;
  label: string;
  description: string;
  make: () => TargetData;
};

const common = (name: string) => ({
  name,
  timeoutSecs: 10,
  retry: { ...defaultRetry },
  quietHours: defaultQuietHours(),
});

export const newDiscord = (): DiscordData => ({
  ...common("Discord"),
  webhookUrl: "",
  username: "Switchboard",
  icon: "avatar",
  mention: "@here",
  mentionPriority: 5,
});

export const newNtfy = (): NtfyData => ({
  ...common("ntfy"),
  server: "https://ntfy.sh",
  // Anyone who knows a topic's name can read it on ntfy.sh, so start with an unguessable one.
  topic: randomTopic(),
  token: "",
  tags: true,
  markdown: false,
});

export const newAgentMail = (): AgentMailData => ({
  ...common("Email"),
  apiKey: "",
  inbox: "",
  to: [""],
  region: "us",
});

export const newMonitor = (): MonitorData => ({
  ...common("Claude Monitor"),
  // The Pi's containers can't resolve .local names; use the board's IP, shown on its screen.
  url: "http://192.168.1.51",
  textSize: 2,
  showSource: true,
  retry: { maxAttempts: 5, initialBackoffSecs: 10, maxBackoffSecs: 120, giveUpAfterSecs: 1800 },
});

// Templates are MiniJinja (Jinja2). The notification is `n`; see the template help in the inspector.
export const newWebhook = (): HttpData => ({
  ...common("Webhook"),
  method: "POST",
  url: "https://",
  headers: [],
  body: "{{ n|tojson }}",
});

export const newApprise = (): AppriseData => ({
  ...common("Apprise"),
  url: "http://apprise:8000",
  urls: [""],
  key: "",
  tag: "",
  title: "{{ n.title or n.source.name }}",
  body: "{{ n.text }}",
  format: "text",
  headers: [],
  timeoutSecs: 30,
});

export const presets: Preset[] = [
  {
    type: "discord",
    label: "Discord",
    description: "A message with an embed, coloured by priority, through a channel webhook",
    make: newDiscord,
  },
  {
    type: "ntfy",
    label: "ntfy",
    description: "Push to the ntfy app on a phone, through ntfy.sh or your own ntfy server",
    make: newNtfy,
  },
  {
    type: "agentmail",
    label: "Email (AgentMail)",
    description: "An email to any address, from a free AgentMail inbox, without a domain of your own",
    make: newAgentMail,
  },
  {
    type: "claude-monitor",
    label: "Claude Monitor",
    description: "Show it on the Claude Monitor's 320×240 screen",
    make: newMonitor,
  },
  {
    type: "apprise",
    label: "Apprise",
    description: "Telegram, email, Pushover and 100+ more, through an Apprise API server",
    make: newApprise,
  },
  {
    type: "http",
    label: "Webhook",
    description: "Any HTTP request, with a URL, headers and body built from templates",
    make: newWebhook,
  },
];

/**
 * A target made from one of the old HTTP presets, as its own kind of target: the address and
 * credentials carried over, with the name, retries and quiet hours. Null when it isn't one.
 */
export function convertPreset(d: HttpData): { type: TargetType; data: TargetData } | null {
  const kept = { name: d.name, timeoutSecs: d.timeoutSecs, retry: d.retry, quietHours: d.quietHours ?? defaultQuietHours() };
  const known = (url: string) => (/^https?:\/\/[^…{]+$/.test(url.trim()) ? url.trim() : "");
  switch (d.preset) {
    case "discord":
      return { type: "discord", data: { ...newDiscord(), ...kept, webhookUrl: known(d.url) } };
    case "ntfy": {
      const topic = /"topic":\s*"([-\w]{1,64})"/.exec(d.body)?.[1];
      const auth = d.headers.find((h) => h.name.toLowerCase() === "authorization")?.value ?? "";
      const token = /^Bearer\s+(\S+)$/.exec(auth.trim())?.[1] ?? "";
      return {
        type: "ntfy",
        data: { ...newNtfy(), ...kept, server: known(d.url) || "https://ntfy.sh", ...(topic ? { topic } : {}), token },
      };
    }
    case "claude-monitor":
      return {
        type: "claude-monitor",
        data: { ...newMonitor(), ...kept, url: known(d.url).replace(/\/display\/?$/, "") || newMonitor().url },
      };
    default:
      return null;
  }
}

export const newSource = (): SourceData => ({ name: "New source", icon: "" });
export const newGroup = (): GroupData => ({ name: "Group" });
export const newDedup = (): DedupData => ({
  name: "Dedupe",
  key: "{{ n.source.id }}|{{ n.title }}|{{ n.body }}",
  windowSecs: 600,
});
export const newFilter = (): FilterData => ({
  name: "Filter",
  mode: "all",
  conditions: [{ field: "priority", op: "gte", value: 4 }],
});
