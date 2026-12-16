// The side panel for the selected node.

import { useState } from "react";
import {
  api,
  describe,
  formatDuration,
  type AgentMailData,
  type AppriseData,
  type DedupData,
  type DiscordData,
  type FilterData,
  type GroupData,
  type HttpData,
  type MonitorData,
  type NodeData,
  type NodeType,
  type NtfyData,
  type QuietHours,
  type SourceData,
  type TargetData,
  type TargetType,
  type TestOutcome,
} from "../api";
import { fields, ops, parseValue, valueText } from "./conditions";
import { convertPreset, defaultQuietHours, randomTopic } from "./presets";

type Props = {
  id: string;
  type: NodeType;
  data: NodeData;
  saved: boolean;
  token?: { prefix: string; createdAt: number };
  onChange: (data: NodeData) => void;
  /** Makes the node another kind of node, keeping its id and connections. */
  onReplace: (type: NodeType, data: NodeData) => void;
  onDelete: () => void;
  onTokenCreated: () => void;
};

export function Inspector(props: Props) {
  return (
    <aside className="inspector">
      {props.type === "source" && <SourceForm {...props} data={props.data as SourceData} />}
      {props.type === "filter" && <FilterForm {...props} data={props.data as FilterData} />}
      {props.type === "dedup" && <DedupForm {...props} data={props.data as DedupData} />}
      {props.type === "group" && <GroupForm {...props} data={props.data as GroupData} />}
      {props.type === "http" && <HttpForm {...props} data={props.data as HttpData} />}
      {props.type === "discord" && <DiscordForm {...props} data={props.data as DiscordData} />}
      {props.type === "ntfy" && <NtfyForm {...props} data={props.data as NtfyData} />}
      {props.type === "agentmail" && <AgentMailForm {...props} data={props.data as AgentMailData} />}
      {props.type === "claude-monitor" && <MonitorForm {...props} data={props.data as MonitorData} />}
      {props.type === "apprise" && <AppriseForm {...props} data={props.data as AppriseData} />}
      <div className="inspector-footer">
        <button className="danger" onClick={props.onDelete}>
          Delete node
        </button>
      </div>
    </aside>
  );
}

function Name({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  return (
    <label className="field">
      <span>Name</span>
      <input value={value} onChange={(e) => onChange(e.target.value)} />
    </label>
  );
}

// ---- Source -------------------------------------------------------------------------------------

function SourceForm({ id, data, saved, token, onChange, onTokenCreated }: Props & { data: SourceData }) {
  const [newToken, setNewToken] = useState<string>();
  const [error, setError] = useState<string>();
  const example = `curl -X POST ${location.origin}/api/v1/notify \\
  -H "Authorization: Bearer ${newToken ?? "$SWITCHBOARD_TOKEN"}" \\
  -H "Content-Type: application/json" \\
  -d '{"title": "Backup done", "body": "2.1 GB in 4 min", "priority": 3, "tags": ["backup"]}'`;
  return (
    <>
      <h2>Source</h2>
      <p className="muted">Where notifications come in. A project sends to the one endpoint with this source's token.</p>
      <Name value={data.name} onChange={(name) => onChange({ ...data, name })} />
      <IconField value={data.icon ?? ""} onChange={(icon) => onChange({ ...data, icon })} />
      <div className="field">
        <span>Token</span>
        {token ? (
          <div className="mono">
            {token.prefix}… <span className="muted">made {new Date(token.createdAt).toLocaleDateString()}</span>
          </div>
        ) : (
          <div className="muted">None yet</div>
        )}
        <button
          disabled={!saved}
          title={saved ? "" : "Save the graph first"}
          onClick={async () => {
            if (token && !confirm("Make a new token? The old one stops working at once.")) return;
            try {
              const r = await api<{ token: string }>(`/api/sources/${encodeURIComponent(id)}/token`, { method: "POST" });
              setNewToken(r.token);
              setError(undefined);
              onTokenCreated();
            } catch (e) {
              setError(describe(e));
            }
          }}
        >
          {token ? "Make a new token" : "Make a token"}
        </button>
        {!saved && <div className="muted small">Save the graph before making a token.</div>}
        {error && <div className="error">{error}</div>}
      </div>
      {newToken && (
        <div className="callout">
          <strong>Copy this token now.</strong> It isn't shown again.
          <div className="copy-row">
            <code className="mono break">{newToken}</code>
            <button onClick={() => navigator.clipboard.writeText(newToken)}>Copy</button>
          </div>
        </div>
      )}
      <div className="field">
        <span>Sending a notification</span>
        <pre className="code small">{example}</pre>
        <div className="muted small">
          Only <code>title</code> or <code>body</code> is needed. <code>priority</code> is 1–5 (default 3);{" "}
          <code>url</code>, <code>icon</code> (an image URL, in place of the source's icon) and <code>data</code> (any
          JSON object) are optional. Plain text works too: send the body as <code>text/plain</code> with optional{" "}
          <code>Title</code>, <code>Priority</code>, <code>Tags</code>, <code>Url</code> and <code>Icon</code> headers.
        </div>
      </div>
    </>
  );
}

function IconField({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const [broken, setBroken] = useState(false);
  const url = value.trim();
  return (
    <label className="field">
      <span>Icon URL</span>
      <div className="icon-row">
        {url && !broken ? (
          <img className="icon-preview" src={url} alt="" referrerPolicy="no-referrer" onError={() => setBroken(true)} />
        ) : (
          <span className="icon-preview empty" />
        )}
        <input
          className="mono"
          value={value}
          placeholder="https://example.com/icon.png"
          onChange={(e) => {
            setBroken(false);
            onChange(e.target.value);
          }}
        />
      </div>
      <div className={`small ${broken ? "error" : "muted"}`}>
        {broken
          ? "This browser can't load that image."
          : "For notifications that don't send their own icon. Discord and ntfy show it, so it must be reachable from the internet: a PNG or JPEG, square works best."}
      </div>
    </label>
  );
}

// ---- Filter ------------------------------------------------------------------------------------

function FilterForm({ data, onChange }: Props & { data: FilterData }) {
  const set = (patch: Partial<FilterData>) => onChange({ ...data, ...patch });
  const setCondition = (i: number, patch: Partial<FilterData["conditions"][number]>) =>
    set({ conditions: data.conditions.map((c, j) => (j === i ? { ...c, ...patch } : c)) });
  return (
    <>
      <h2>Filter</h2>
      <p className="muted">
        Sends a notification on through <span className="tag-match">match</span> when it passes, and through{" "}
        <span className="tag-else">else</span> when it doesn't.
      </p>
      <Name value={data.name} onChange={(name) => set({ name })} />
      <label className="field">
        <span>Passes when</span>
        <select value={data.mode} onChange={(e) => set({ mode: e.target.value as FilterData["mode"] })}>
          <option value="all">all conditions match</option>
          <option value="any">any condition matches</option>
        </select>
      </label>
      <div className="field">
        <span>Conditions</span>
        {data.conditions.map((c, i) => {
          const needsValue = ops.find((o) => o.op === c.op)?.needsValue ?? true;
          return (
            <div className="condition" key={i}>
              <input
                list="condition-fields"
                value={c.field}
                onChange={(e) => setCondition(i, { field: e.target.value })}
                title="title, body, priority, tags, source, url, or data.<key>"
              />
              <select value={c.op} onChange={(e) => setCondition(i, { op: e.target.value as typeof c.op, value: parseValue(valueText(c.value), e.target.value as typeof c.op) })}>
                {ops.map((o) => (
                  <option key={o.op} value={o.op}>
                    {o.label}
                  </option>
                ))}
              </select>
              {needsValue ? (
                <input value={valueText(c.value)} onChange={(e) => setCondition(i, { value: parseValue(e.target.value, c.op) })} />
              ) : (
                <span />
              )}
              <button className="icon" title="Remove" onClick={() => set({ conditions: data.conditions.filter((_, j) => j !== i) })}>
                ×
              </button>
            </div>
          );
        })}
        <datalist id="condition-fields">
          {fields.map((f) => (
            <option key={f} value={f} />
          ))}
          <option value="data." />
        </datalist>
        <button onClick={() => set({ conditions: [...data.conditions, { field: "tags", op: "contains", value: "" }] })}>
          Add condition
        </button>
        <div className="muted small">
          No conditions passes everything. <code>data.printer.bed</code> reads inside the notification's data. Text
          comparisons ignore case; <code>tags contains x</code> means one of the tags is x.
        </div>
      </div>
    </>
  );
}

// ---- HTTP target -------------------------------------------------------------------------------

function HttpForm({ data, onChange, onReplace }: Props & { data: HttpData }) {
  const set = (patch: Partial<HttpData>) => onChange({ ...data, ...patch });
  const converted = convertPreset(data);
  const kind = ({ discord: "Discord", ntfy: "ntfy", "claude-monitor": "Claude Monitor" } as Record<string, string>)[converted?.type ?? ""];
  return (
    <>
      <h2>HTTP target</h2>
      {converted && kind && (
        <div className="callout">
          This was made from the old {kind} template. A <strong>{kind} target</strong> does the same with simple
          settings, and shows icons.
          <div className="copy-row">
            <button className="primary" onClick={() => onReplace(converted.type, converted.data)}>
              Convert to a {kind} target
            </button>
          </div>
          <div className="muted small">
            Keeps the name, connections, retries and quiet hours, and the {kind === "ntfy" ? "server, topic and token" : kind === "Discord" ? "webhook URL" : "address"}.
            Changes to the template are not carried over.
          </div>
        </div>
      )}
      <p className="muted">
        Sends each notification as a request. The URL, header values and body are templates. If it gives up, the
        notification goes on through <span className="tag-fallback">fallback</span>.
      </p>
      <Name value={data.name} onChange={(name) => set({ name })} />
      <div className="row">
        <label className="field" style={{ flex: "0 0 7rem" }}>
          <span>Method</span>
          <select value={data.method} onChange={(e) => set({ method: e.target.value })}>
            {["POST", "PUT", "PATCH", "GET", "DELETE"].map((m) => (
              <option key={m}>{m}</option>
            ))}
          </select>
        </label>
        <label className="field" style={{ flex: 1 }}>
          <span>URL</span>
          <input className="mono" value={data.url} onChange={(e) => set({ url: e.target.value })} />
        </label>
      </div>
      <div className="field">
        <span>Headers</span>
        {data.headers.map((h, i) => (
          <div className="header-row" key={i}>
            <input
              className="mono"
              placeholder="Name"
              value={h.name}
              onChange={(e) => set({ headers: data.headers.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)) })}
            />
            <input
              className="mono"
              placeholder="Value"
              value={h.value}
              onChange={(e) => set({ headers: data.headers.map((x, j) => (j === i ? { ...x, value: e.target.value } : x)) })}
            />
            <button className="icon" title="Remove" onClick={() => set({ headers: data.headers.filter((_, j) => j !== i) })}>
              ×
            </button>
          </div>
        ))}
        <button onClick={() => set({ headers: [...data.headers, { name: "", value: "" }] })}>Add header</button>
      </div>
      <label className="field">
        <span>Body template</span>
        <textarea className="mono" rows={10} spellCheck={false} value={data.body} onChange={(e) => set({ body: e.target.value })} />
        <details className="muted small">
          <summary>Template help</summary>
          <p>
            Jinja syntax. The notification is <code>n</code>: <code>n.title</code>, <code>n.body</code>,{" "}
            <code>n.text</code> (body, or the title if there's none), <code>n.priority</code>, <code>n.tags</code>,{" "}
            <code>n.url</code>, <code>n.icon</code>, <code>n.data.…</code>, <code>n.source.name</code>,{" "}
            <code>n.receivedAt</code>, <code>n.id</code>.
          </p>
          <p>
            Use <code>{"{{ n.title|tojson }}"}</code> to put text into JSON safely, and{" "}
            <code>{"{{ n|tojson }}"}</code> for everything. A JSON body is sent as <code>application/json</code> unless
            a Content-Type header says otherwise.
          </p>
        </details>
      </label>
      <TargetCommon type="http" data={data} onChange={onChange} />
    </>
  );
}

// ---- Dedupe ------------------------------------------------------------------------------------

function DedupForm({ data, onChange }: Props & { data: DedupData }) {
  const set = (patch: Partial<DedupData>) => onChange({ ...data, ...patch });
  return (
    <>
      <h2>Dedupe</h2>
      <p className="muted">
        Sends a notification on through <span className="tag-match">new</span> the first time its key is seen, and
        through <span className="tag-else">duplicate</span> while the same key passed less than the window ago. Leave{" "}
        <span className="tag-else">duplicate</span> unconnected to drop repeats.
      </p>
      <Name value={data.name} onChange={(name) => set({ name })} />
      <label className="field">
        <span>Key template</span>
        <input className="mono" value={data.key} onChange={(e) => set({ key: e.target.value })} />
        <div className="muted small">
          Notifications with the same key are duplicates. The default is the source, title and body; use{" "}
          <code>{"{{ n.source.id }}|{{ n.data.job }}"}</code> to group by something in the data.
        </div>
      </label>
      <div className="grid-2">
        <Num label="Window (min)" value={Math.max(1, Math.round(data.windowSecs / 60))} min={1} onChange={(v) => set({ windowSecs: v * 60 })} />
      </div>
      <p className="muted small">
        A repeat is let through again once {formatDuration(data.windowSecs)} have passed since the last one that went
        through. "Send again" in the history ignores dedupe.
      </p>
    </>
  );
}

// ---- Group -------------------------------------------------------------------------------------

function GroupForm({ data, onChange }: Props & { data: GroupData }) {
  return (
    <>
      <h2>Group</h2>
      <p className="muted">
        Sends everything that reaches it on to every target and group it connects to, so sources and filters need one
        edge to reach them all. A target's <span className="tag-fallback">fallback</span> can lead to a group too. A
        notification reaching the same target by two paths is still delivered to it once.
      </p>
      <Name value={data.name} onChange={(name) => onChange({ ...data, name })} />
    </>
  );
}

// ---- Discord target ----------------------------------------------------------------------------

function DiscordForm({ data, onChange }: Props & { data: DiscordData }) {
  const set = (patch: Partial<DiscordData>) => onChange({ ...data, ...patch });
  return (
    <>
      <h2>Discord target</h2>
      <p className="muted">
        Posts each notification to a channel as an embed coloured by priority, with the body, link, source and tags.
        If it gives up, the notification goes on through <span className="tag-fallback">fallback</span>.
      </p>
      <Name value={data.name} onChange={(name) => set({ name })} />
      <label className="field">
        <span>Webhook URL</span>
        <input
          className="mono"
          type="password"
          autoComplete="off"
          value={data.webhookUrl}
          placeholder="https://discord.com/api/webhooks/…"
          onChange={(e) => set({ webhookUrl: e.target.value })}
        />
        <div className="muted small">
          In Discord: the channel's settings → Integrations → Webhooks → New Webhook → Copy Webhook URL. Anyone with it
          can post to the channel.
        </div>
      </label>
      <div className="grid-2">
        <label className="field">
          <span>Post as</span>
          <input value={data.username} placeholder="the webhook's name" onChange={(e) => set({ username: e.target.value })} />
        </label>
        <label className="field">
          <span>Icon</span>
          <select value={data.icon} onChange={(e) => set({ icon: e.target.value as DiscordData["icon"] })}>
            <option value="avatar">as the avatar</option>
            <option value="thumbnail">in the embed</option>
            <option value="none">not shown</option>
          </select>
        </label>
        <label className="field">
          <span>Mention</span>
          <input
            className="mono"
            value={data.mention}
            placeholder="@here"
            disabled={data.mentionPriority === null}
            onChange={(e) => set({ mention: e.target.value })}
          />
        </label>
        <label className="field">
          <span>Mention from</span>
          <select
            value={data.mentionPriority ?? ""}
            onChange={(e) => set({ mentionPriority: e.target.value ? Number(e.target.value) : null })}
          >
            <option value="5">priority 5</option>
            <option value="4">priority 4 and 5</option>
            <option value="1">every notification</option>
            <option value="">never</option>
          </select>
        </label>
      </div>
      <div className="muted small">
        <code>@here</code>, <code>@everyone</code>, a role as <code>{"<@&role id>"}</code> or a person as{" "}
        <code>{"<@user id>"}</code>. The icon is the notification's own, or its source's.
      </div>
      <TargetCommon type="discord" data={data} onChange={onChange} />
    </>
  );
}

// ---- ntfy target -------------------------------------------------------------------------------

function NtfyForm({ data, onChange }: Props & { data: NtfyData }) {
  const set = (patch: Partial<NtfyData>) => onChange({ ...data, ...patch });
  const server = data.server.trim().replace(/\/+$/, "");
  return (
    <>
      <h2>ntfy target</h2>
      <p className="muted">
        Pushes each notification to the ntfy app. Priorities 1–5 mean the same in ntfy; the link opens on a tap, and the
        icon is shown on Android. If it gives up, the notification goes on through{" "}
        <span className="tag-fallback">fallback</span>.
      </p>
      <Name value={data.name} onChange={(name) => set({ name })} />
      <label className="field">
        <span>Server</span>
        <input className="mono" value={data.server} placeholder="https://ntfy.sh" onChange={(e) => set({ server: e.target.value })} />
      </label>
      <label className="field">
        <span>Topic</span>
        <div className="copy-row">
          <input className="mono" value={data.topic} onChange={(e) => set({ topic: e.target.value })} />
          <button title="A new random topic" onClick={() => set({ topic: randomTopic() })}>
            New
          </button>
        </div>
        <div className="muted small">
          Subscribe to <code className="break">{server}/{data.topic}</code> in the app. On ntfy.sh anyone who knows a
          topic's name can read it, so keep it unguessable or reserve it.
        </div>
      </label>
      <label className="field">
        <span>Access token</span>
        <input
          className="mono"
          type="password"
          autoComplete="off"
          value={data.token}
          placeholder="none"
          onChange={(e) => set({ token: e.target.value })}
        />
        <div className="muted small">
          A <code>tk_…</code> token, for a reserved topic or a server with access control.
        </div>
      </label>
      <label className="check">
        <input type="checkbox" checked={data.tags} onChange={(e) => set({ tags: e.target.checked })} />
        Send the tags (emoji names such as <code>warning</code> show as emoji)
      </label>
      <label className="check">
        <input type="checkbox" checked={data.markdown} onChange={(e) => set({ markdown: e.target.checked })} />
        The body is Markdown
      </label>
      <TargetCommon type="ntfy" data={data} onChange={onChange} />
    </>
  );
}

// ---- Email target, through AgentMail ------------------------------------------------------------

function AgentMailForm({ id, data, onChange }: Props & { data: AgentMailData }) {
  const set = (patch: Partial<AgentMailData>) => onChange({ ...data, ...patch });
  return (
    <>
      <h2>Email target</h2>
      <p className="muted">
        Emails each notification to any address, from an inbox at <a href="https://www.agentmail.to" target="_blank" rel="noreferrer">AgentMail</a>.
        The title is the subject; the body, link, source, priority and tags are in the message. If it gives up, the
        notification goes on through <span className="tag-fallback">fallback</span>.
      </p>
      <Name value={data.name} onChange={(name) => set({ name })} />
      <div className="field">
        <span>Send to</span>
        {data.to.map((address, i) => (
          <div className="header-row" style={{ gridTemplateColumns: "1fr auto" }} key={i}>
            <input
              className="mono"
              type="email"
              placeholder="you@example.com"
              value={address}
              onChange={(e) => set({ to: data.to.map((x, j) => (j === i ? e.target.value : x)) })}
            />
            <button className="icon" title="Remove" onClick={() => set({ to: data.to.filter((_, j) => j !== i) })}>
              ×
            </button>
          </div>
        ))}
        <button onClick={() => set({ to: [...data.to, ""] })}>Add address</button>
        <div className="muted small">
          They all get the same email and see each other's addresses. Use a target each to keep them apart.
        </div>
      </div>
      <label className="field">
        <span>Send from</span>
        <input
          className="mono"
          type="email"
          value={data.inbox}
          placeholder="your-inbox@agentmail.to"
          onChange={(e) => set({ inbox: e.target.value })}
        />
        <div className="muted small">The address of an inbox in your AgentMail account.</div>
      </label>
      <label className="field">
        <span>API key</span>
        <input
          className="mono"
          type="password"
          autoComplete="off"
          value={data.apiKey}
          placeholder={data.apiKeySet ? "saved; type a new one to replace it" : "am_…"}
          onChange={(e) => set({ apiKey: e.target.value })}
        />
        <div className="muted small">
          From <code>console.agentmail.to</code>. The <code>message_send</code> permission is all it needs. It isn't
          shown again after saving.
        </div>
      </label>
      <label className="field">
        <span>Region</span>
        <select value={data.region} onChange={(e) => set({ region: e.target.value as AgentMailData["region"] })}>
          <option value="us">US (agentmail.to)</option>
          <option value="eu">EU (agentmail.eu)</option>
        </select>
      </label>
      <TargetCommon id={id} type="agentmail" data={data} onChange={onChange} />
    </>
  );
}

// ---- Claude Monitor target ---------------------------------------------------------------------

function MonitorForm({ data, onChange }: Props & { data: MonitorData }) {
  const set = (patch: Partial<MonitorData>) => onChange({ ...data, ...patch });
  return (
    <>
      <h2>Claude Monitor target</h2>
      <p className="muted">
        Shows each notification on the Claude Monitor's screen: the title in a colour by priority, then the body. It
        can't show icons. If it gives up, the notification goes on through{" "}
        <span className="tag-fallback">fallback</span>.
      </p>
      <Name value={data.name} onChange={(name) => set({ name })} />
      <label className="field">
        <span>Board address</span>
        <input className="mono" value={data.url} placeholder="http://192.168.1.51" onChange={(e) => set({ url: e.target.value })} />
        <div className="muted small">
          The IP address shown at the bottom of its screen. Containers can't resolve <code>.local</code> names.
        </div>
      </label>
      <label className="field">
        <span>Text size</span>
        <select value={data.textSize} onChange={(e) => set({ textSize: Number(e.target.value) })}>
          <option value="1">small</option>
          <option value="2">normal</option>
          <option value="3">large</option>
          <option value="4">huge</option>
        </select>
      </label>
      <label className="check">
        <input type="checkbox" checked={data.showSource} onChange={(e) => set({ showSource: e.target.checked })} />
        Show the source under the body
      </label>
      <TargetCommon type="claude-monitor" data={data} onChange={onChange} />
    </>
  );
}

// ---- Apprise target ----------------------------------------------------------------------------

function AppriseForm({ data, onChange }: Props & { data: AppriseData }) {
  const set = (patch: Partial<AppriseData>) => onChange({ ...data, ...patch });
  const stateful = data.key.trim() !== "" || data.urls.length === 0;
  return (
    <>
      <h2>Apprise target</h2>
      <p className="muted">
        Sends through an{" "}
        <a href="https://github.com/caronc/apprise-api" target="_blank" rel="noreferrer">
          Apprise API
        </a>{" "}
        server to any service Apprise supports. Priority 4 is sent as a warning and 5 as a failure; the rest as info.
        If it gives up, the notification goes on through <span className="tag-fallback">fallback</span>.
      </p>
      <Name value={data.name} onChange={(name) => set({ name })} />
      <label className="field">
        <span>Apprise API server</span>
        <input className="mono" value={data.url} onChange={(e) => set({ url: e.target.value })} placeholder="http://apprise:8000" />
      </label>
      <label className="field">
        <span>Send to</span>
        <select
          value={stateful ? "key" : "urls"}
          onChange={(e) => (e.target.value === "key" ? set({ urls: [], key: data.key || "apprise" }) : set({ urls: [""], key: "", tag: "" }))}
        >
          <option value="urls">Apprise URLs listed here</option>
          <option value="key">A configuration saved on the server</option>
        </select>
      </label>
      {stateful ? (
        <div className="row">
          <label className="field" style={{ flex: 1 }}>
            <span>Configuration key</span>
            <input className="mono" value={data.key} onChange={(e) => set({ key: e.target.value })} />
          </label>
          <label className="field" style={{ flex: 1 }}>
            <span>Tag</span>
            <input className="mono" value={data.tag} placeholder="untagged URLs" onChange={(e) => set({ tag: e.target.value })} />
          </label>
        </div>
      ) : (
        <div className="field">
          <span>Apprise URLs</span>
          {data.urls.map((u, i) => (
            <div className="header-row" key={i}>
              <input
                className="mono"
                placeholder="tgram://bottoken/chatid"
                value={u}
                onChange={(e) => set({ urls: data.urls.map((x, j) => (j === i ? e.target.value : x)) })}
              />
              <button className="icon" title="Remove" onClick={() => set({ urls: data.urls.filter((_, j) => j !== i) })}>
                ×
              </button>
            </div>
          ))}
          <button onClick={() => set({ urls: [...data.urls, ""] })}>Add URL</button>
          <div className="muted small">
            One URL per service, such as <code>ntfy://topic</code> or <code>mailto://user:pass@example.com</code>. A
            retry notifies every URL again, so give a service its own target if duplicates matter.
          </div>
        </div>
      )}
      {stateful && (
        <div className="muted small">
          A comma between tags means or, a space means and; <code>all</code> notifies every URL in the configuration.
        </div>
      )}
      <label className="field">
        <span>Title template</span>
        <input className="mono" value={data.title} onChange={(e) => set({ title: e.target.value })} />
      </label>
      <label className="field">
        <span>Body template</span>
        <textarea className="mono" rows={4} spellCheck={false} value={data.body} onChange={(e) => set({ body: e.target.value })} />
      </label>
      <label className="field">
        <span>Format</span>
        <select value={data.format} onChange={(e) => set({ format: e.target.value as AppriseData["format"] })}>
          <option value="text">Text</option>
          <option value="markdown">Markdown</option>
          <option value="html">HTML</option>
        </select>
      </label>
      <div className="field">
        <span>Headers</span>
        {data.headers.map((h, i) => (
          <div className="header-row" key={i}>
            <input
              className="mono"
              placeholder="Name"
              value={h.name}
              onChange={(e) => set({ headers: data.headers.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)) })}
            />
            <input
              className="mono"
              placeholder="Value"
              value={h.value}
              onChange={(e) => set({ headers: data.headers.map((x, j) => (j === i ? { ...x, value: e.target.value } : x)) })}
            />
            <button className="icon" title="Remove" onClick={() => set({ headers: data.headers.filter((_, j) => j !== i) })}>
              ×
            </button>
          </div>
        ))}
        <button onClick={() => set({ headers: [...data.headers, { name: "", value: "" }] })}>Add header</button>
        <div className="muted small">Only needed when the Apprise server sits behind a proxy that wants a login.</div>
      </div>
      <TargetCommon type="apprise" data={data} onChange={onChange} />
    </>
  );
}

// ---- What every target has: retries, quiet hours and a test --------------------------------------

function TargetCommon({ id, type, data, onChange }: { /** For a test with the saved API key. */ id?: string; type: TargetType; data: TargetData; onChange: (d: TargetData) => void }) {
  const set = (patch: Partial<TargetData>) => onChange({ ...data, ...patch } as TargetData);
  const setRetry = (patch: Partial<TargetData["retry"]>) => set({ retry: { ...data.retry, ...patch } });
  const quiet = data.quietHours ?? defaultQuietHours();
  const setQuiet = (patch: Partial<QuietHours>) => set({ quietHours: { ...quiet, ...patch } });
  const [test, setTest] = useState<TestOutcome | { failed: string }>();
  const [testing, setTesting] = useState(false);
  const [testIcon, setTestIcon] = useState("");
  const showsIcons = type === "discord" || type === "ntfy" || type === "http";
  return (
    <>
      <h3>Retries</h3>
      <div className="grid-2">
        <Num label="Attempts in total" value={data.retry.maxAttempts} min={1} onChange={(v) => setRetry({ maxAttempts: v })} />
        <Num label="Timeout (s)" value={data.timeoutSecs} min={1} onChange={(v) => set({ timeoutSecs: v })} />
        <Num label="First wait (s)" value={data.retry.initialBackoffSecs} min={0} onChange={(v) => setRetry({ initialBackoffSecs: v })} />
        <Num label="Longest wait (s)" value={data.retry.maxBackoffSecs} min={1} onChange={(v) => setRetry({ maxBackoffSecs: v })} />
        <Num label="Give up after (min)" value={Math.round(data.retry.giveUpAfterSecs / 60)} min={1} onChange={(v) => setRetry({ giveUpAfterSecs: v * 60 })} />
      </div>
      <p className="muted small">
        The wait doubles after each failure, up to the longest wait, and honours a Retry-After header. Network errors,
        timeouts, 408, 429 and 5xx are retried
        {type === "apprise" ? ", and so is Apprise's 424" : type === "agentmail" ? ", and so is AgentMail's 409" : ""}; other 4xx answers
        give up at once.
      </p>
      <h3>Quiet hours</h3>
      <label className="check">
        <input type="checkbox" checked={quiet.enabled} onChange={(e) => setQuiet({ enabled: e.target.checked })} />
        Keep quiet at set times
      </label>
      {quiet.enabled && (
        <>
          <div className="grid-2">
            <label className="field">
              <span>From</span>
              <input type="time" value={quiet.start} onChange={(e) => setQuiet({ start: e.target.value })} />
            </label>
            <label className="field">
              <span>Until</span>
              <input type="time" value={quiet.end} onChange={(e) => setQuiet({ end: e.target.value })} />
            </label>
          </div>
          <div className="field">
            <span>Starting on</span>
            <div className="days">
              {["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].map((label, day) => (
                <button
                  key={day}
                  className={quiet.days.includes(day) ? "day on" : "day"}
                  onClick={() =>
                    setQuiet({
                      days: quiet.days.includes(day) ? quiet.days.filter((d) => d !== day) : [...quiet.days, day].sort(),
                    })
                  }
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
          <label className="field">
            <span>Time zone</span>
            <input className="mono" value={quiet.timezone} placeholder="the server's" onChange={(e) => setQuiet({ timezone: e.target.value })} />
          </label>
          <div className="grid-2">
            <label className="field">
              <span>Meanwhile</span>
              <select value={quiet.action} onChange={(e) => setQuiet({ action: e.target.value as QuietHours["action"] })}>
                <option value="hold">hold them until the end</option>
                <option value="drop">drop them</option>
              </select>
            </label>
            <label className="field">
              <span>Still send</span>
              <select
                value={quiet.minPriority ?? ""}
                onChange={(e) => setQuiet({ minPriority: e.target.value ? Number(e.target.value) : null })}
              >
                <option value="5">priority 5</option>
                <option value="4">priority 4 and 5</option>
                <option value="">nothing</option>
              </select>
            </label>
          </div>
          <p className="muted small">
            An end before the start runs past midnight. Held notifications are sent when quiet hours end, and their
            give-up time counts from then. Fallbacks have their own quiet hours.
          </p>
        </>
      )}
      <h3>Test</h3>
      {showsIcons && (
        <label className="field">
          <span>Icon for the test</span>
          <input className="mono" value={testIcon} placeholder="none" onChange={(e) => setTestIcon(e.target.value)} />
        </label>
      )}
      <button
        disabled={testing}
        onClick={async () => {
          setTesting(true);
          try {
            const notification = {
              title: "Test notification",
              body: "Sent from Switchboard's GUI.",
              priority: 3,
              tags: ["test"],
              ...(showsIcons && testIcon.trim() ? { icon: testIcon.trim() } : {}),
            };
            setTest(await api<TestOutcome>("/api/test", { method: "POST", json: { id, type, target: data, notification } }));
          } catch (e) {
            setTest({ failed: describe(e) });
          } finally {
            setTesting(false);
          }
        }}
      >
        {testing ? "Sending…" : "Send a test notification"}
      </button>
      <div className="muted small">Sends one request now with these settings, saved or not. No retries, no quiet hours.</div>
      {test && "failed" in test && <div className="error">{test.failed}</div>}
      {test && !("failed" in test) && (
        <div className={`test-result ${test.ok ? "ok" : "bad"}`}>
          <div>
            <strong>{test.ok ? "Delivered" : "Failed"}</strong>
            {test.httpStatus && ` · HTTP ${test.httpStatus}`} · {test.durationMs} ms
          </div>
          {test.error && <div>{test.error}</div>}
          {test.request && (
            <details>
              <summary>Request sent</summary>
              <pre className="code small">
                {test.request.method} {test.request.url}
                {"\n"}
                {test.request.headers.map(([k, v]) => `${k}: ${v}\n`).join("")}
                {"\n"}
                {test.request.body}
              </pre>
            </details>
          )}
          {test.response && (
            <details>
              <summary>Response</summary>
              <pre className="code small">{test.response}</pre>
            </details>
          )}
        </div>
      )}
    </>
  );
}

function Num({ label, value, min, onChange }: { label: string; value: number; min: number; onChange: (v: number) => void }) {
  return (
    <label className="field">
      <span>{label}</span>
      <input type="number" min={min} value={value} onChange={(e) => onChange(Math.max(min, Number(e.target.value) || min))} />
    </label>
  );
}
