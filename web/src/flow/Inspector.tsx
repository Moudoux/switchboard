// The side panel for the selected node: what it needs first, then what can stay as it is, folded up.

import { useContext, useState, type ReactNode } from "react";
import {
  api,
  dailyLimitOf,
  describe,
  FREE_DAILY_EMAILS,
  formatDate,
  formatDuration,
  formatMs,
  isTarget,
  priorityNames,
  sentence,
  type AgentMailData,
  type AppriseData,
  type Condition,
  type DedupData,
  type DiscordData,
  type FilterData,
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
import {
  ask,
  Callout,
  CopyButton,
  DurationField,
  Field,
  FieldSet,
  Icon,
  IconButton,
  NumberInput,
  RemoteImage,
  SecretInput,
  Section,
  Segmented,
  Switch,
} from "../ui";
import { fields, needsValue, opsFor, parseValue, valueText, withField } from "./conditions";
import { kindOf } from "./kinds";
import { EmailCount, EmailUsageContext } from "./nodes";
import { convertPreset, defaultQuietHours, randomTopic } from "./presets";
import type { Problem } from "./problems";

type Props = {
  id: string;
  type: NodeType;
  data: NodeData;
  /** The node is in the saved graph, so the server knows it. */
  saved: boolean;
  token?: { prefix: string; createdAt: number };
  problems: Problem[];
  sourceNames: string[];
  onChange: (data: NodeData) => void;
  /** Makes the node another kind of node, keeping its id and connections. */
  onReplace: (type: NodeType, data: NodeData) => void;
  onDuplicate: () => void;
  onDelete: () => void;
  onClose: () => void;
  /** Saves the whole graph; false when that didn't work. */
  onSave: () => Promise<boolean>;
  onTokenCreated: () => Promise<void>;
};

const about: Record<NodeType, ReactNode> = {
  source: "A project that sends notifications. It uses this source's token to send.",
  filter: (
    <>
      Sends a notification out through <Out name="match" /> when it passes, and <Out name="else" /> when it doesn't.
    </>
  ),
  dedup: (
    <>
      Sends the first of its kind out through <Out name="new" />, and repeats through <Out name="duplicate" />. Leave{" "}
      <Out name="duplicate" /> unconnected to drop repeats.
    </>
  ),
  group: "Passes everything on to every target and group it's connected to. A target reached twice still gets a notification once.",
  discord: "Posts to a Discord channel, coloured by priority, with the link, source and tags.",
  ntfy: "Sends a push notification to the ntfy app.",
  agentmail: (
    <>
      Sends an email from an inbox at <ExternalLink href="https://www.agentmail.to">AgentMail</ExternalLink>. The title
      becomes the subject.
    </>
  ),
  "claude-monitor": "Shows the title and body on the Claude Monitor's screen, coloured by priority.",
  apprise: (
    <>
      Sends through an <ExternalLink href="https://github.com/caronc/apprise-api">Apprise API</ExternalLink> server to
      any service it supports.
    </>
  ),
  http: "Sends an HTTP request that you build from templates.",
};

function Out({ name }: { name: "match" | "else" | "new" | "duplicate" | "fallback" }) {
  const kind = name === "match" || name === "new" ? "yes" : name === "fallback" ? "fallback" : "no";
  return <span className={`out-name out-${kind}`}>{name}</span>;
}

function ExternalLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noreferrer">
      {children}
    </a>
  );
}

export function Inspector(props: Props) {
  const { type, data, problems, onChange } = props;
  const kind = kindOf(type);
  return (
    <aside className={`inspector kind-${type}`} aria-label={`${kind.label} settings`}>
      <header className="inspector-head">
        <span className="kind-icon large">
          <Icon name={kind.icon} size={18} />
        </span>
        <h2>{kind.label}</h2>
        <IconButton icon="close" label="Close (Esc)" onClick={props.onClose} />
      </header>
      <div className="inspector-body">
        <p className="about">{about[type]}</p>
        {problems.length > 0 && (
          <Callout kind={problems.some((p) => p.level === "error") ? "warn" : "info"}>
            {problems.length === 1 ? (
              problems[0].text
            ) : (
              <ul>
                {problems.map((p, i) => (
                  <li key={i}>{p.text}</li>
                ))}
              </ul>
            )}
          </Callout>
        )}
        <Field label="Name">
          <input value={data.name} onChange={(e) => onChange({ ...data, name: e.target.value } as NodeData)} />
        </Field>
        {type === "source" && <SourceForm {...props} data={data as SourceData} />}
        {type === "filter" && <FilterForm {...props} data={data as FilterData} />}
        {type === "dedup" && <DedupForm {...props} data={data as DedupData} />}
        {type === "http" && <HttpForm {...props} data={data as HttpData} />}
        {type === "discord" && <DiscordForm {...props} data={data as DiscordData} />}
        {type === "ntfy" && <NtfyForm {...props} data={data as NtfyData} />}
        {type === "agentmail" && <AgentMailForm {...props} data={data as AgentMailData} />}
        {type === "claude-monitor" && <MonitorForm {...props} data={data as MonitorData} />}
        {type === "apprise" && <AppriseForm {...props} data={data as AppriseData} />}
        {isTarget(type) && <TargetSections id={props.id} type={type} data={data as TargetData} onChange={onChange} />}
      </div>
      <footer className="inspector-foot">
        <button type="button" className="ghost" onClick={props.onDuplicate}>
          <Icon name="copy" /> Duplicate
        </button>
        <button type="button" className="ghost danger" onClick={props.onDelete}>
          <Icon name="trash" /> Delete
        </button>
      </footer>
    </aside>
  );
}

// ---- Source -------------------------------------------------------------------------------------

function SourceForm({ id, data, saved, token, onChange, onSave, onTokenCreated }: Props & { data: SourceData }) {
  const [newToken, setNewToken] = useState<string>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [format, setFormat] = useState<"json" | "text">("json");
  const auth = `-H "Authorization: Bearer ${newToken ?? "$SWITCHBOARD_TOKEN"}"`;
  const example =
    format === "json"
      ? `curl ${location.origin}/api/v1/notify \\
  ${auth} \\
  -H "Content-Type: application/json" \\
  -d '{
    "title": "Backup done",
    "body": "2.1 GB in 4 min",
    "priority": 3,
    "tags": ["backup"]
  }'`
      : `curl ${location.origin}/api/v1/notify \\
  ${auth} \\
  -H "Content-Type: text/plain" \\
  -H "Title: Backup done" \\
  -H "Priority: 3" \\
  -H "Tags: backup" \\
  -d "2.1 GB in 4 min"`;

  async function makeToken() {
    if (
      token &&
      !(await ask({
        title: "Replace this source's token?",
        body: "The current token stops working at once. Projects that use it need the new one before they can send again.",
        action: "Replace token",
        danger: true,
      }))
    )
      return;
    setBusy(true);
    setError(undefined);
    try {
      if (!saved && !(await onSave())) {
        setError("The routing has to be saved first. See what's stopping it above the canvas.");
        return;
      }
      const r = await api<{ token: string }>(`/api/sources/${encodeURIComponent(id)}/token`, { method: "POST" });
      setNewToken(r.token);
      onTokenCreated().catch(() => {});
    } catch (e) {
      setError(sentence(describe(e)));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <IconField value={data.icon ?? ""} onChange={(icon) => onChange({ ...data, icon })} />
      <FieldSet
        label="Token"
        help={!token && !saved ? "This saves the routing too, because the server has to know the source first." : undefined}
      >
        {newToken ? (
          <div className="new-token">
            <strong>Copy this token now. It won't be shown again.</strong>
            <code>{newToken}</code>
            <CopyButton text={newToken} label="Copy token" primary />
          </div>
        ) : token ? (
          <div className="token-row">
            <span>
              <code>{token.prefix}…</code> <span className="muted">made {formatDate(token.createdAt)}</span>
            </span>
            <button type="button" className="small" disabled={busy} onClick={makeToken}>
              Replace
            </button>
          </div>
        ) : (
          <button type="button" className="primary" disabled={busy} onClick={makeToken}>
            <Icon name="key" /> {busy ? "Making a token…" : saved ? "Make a token" : "Save and make a token"}
          </button>
        )}
        {error && <div className="error-text">{error}</div>}
      </FieldSet>
      <FieldSet label="How to send">
        <div className="code-block">
          <div className="code-head">
            <Segmented
              label="Format"
              value={format}
              options={[
                { value: "json", label: "JSON" },
                { value: "text", label: "Plain text" },
              ]}
              onChange={setFormat}
            />
            <CopyButton text={example} />
          </div>
          <pre>{example}</pre>
        </div>
      </FieldSet>
      <Section title="All fields">
        <dl className="definitions">
          <dt>title, body</dt>
          <dd>At least one of them.</dd>
          <dt>priority</dt>
          <dd>1 (lowest) to 5 (urgent). 3 if left out.</dd>
          <dt>tags</dt>
          <dd>A list of words, or separated by commas in plain text.</dd>
          <dt>url</dt>
          <dd>A link to open from the notification.</dd>
          <dt>icon</dt>
          <dd>An image URL, instead of this source's icon.</dd>
          <dt>data</dt>
          <dd>Any JSON object, for filters and templates. JSON only.</dd>
        </dl>
        <p className="help">In plain text, everything but the body is a header, such as Title or Priority.</p>
      </Section>
    </>
  );
}

function IconField({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const url = value.trim();
  return (
    <Field
      label="Icon URL (optional)"
      help="Shown by Discord and ntfy, which must be able to reach it. A square PNG or JPEG works best."
    >
      <span className="icon-row">
        <span className="icon-preview">
          <Icon name="source" />
          {url && <RemoteImage key={url} className="kind-image" src={url} />}
        </span>
        <input className="mono" value={value} placeholder="https://example.com/icon.png" onChange={(e) => onChange(e.target.value)} />
      </span>
    </Field>
  );
}

// ---- Filter ------------------------------------------------------------------------------------

function FilterForm({ data, sourceNames, onChange }: Props & { data: FilterData }) {
  const set = (patch: Partial<FilterData>) => onChange({ ...data, ...patch });
  const setCondition = (i: number, c: Condition) => set({ conditions: data.conditions.map((x, j) => (j === i ? c : x)) });
  return (
    <FieldSet label="Conditions" help="Upper and lower case count as the same, except in a regex.">
      {data.conditions.length > 1 && (
        <Segmented
          label="Passes when"
          value={data.mode}
          options={[
            { value: "all", label: "All must match" },
            { value: "any", label: "Any can match" },
          ]}
          onChange={(mode) => set({ mode })}
        />
      )}
      {data.conditions.length === 0 && <p className="placeholder">No conditions, so everything passes.</p>}
      {data.conditions.map((c, i) => (
        <ConditionRow
          key={i}
          condition={c}
          sourceNames={sourceNames}
          onChange={(next) => setCondition(i, next)}
          onRemove={() => set({ conditions: data.conditions.filter((_, j) => j !== i) })}
        />
      ))}
      <button
        type="button"
        className="small add"
        onClick={() => set({ conditions: [...data.conditions, { field: "tags", op: "contains", value: "" }] })}
      >
        <Icon name="plus" size={14} /> Add condition
      </button>
    </FieldSet>
  );
}

function ConditionRow({ condition: c, sourceNames, onChange, onRemove }: {
  condition: Condition;
  sourceNames: string[];
  onChange: (c: Condition) => void;
  onRemove: () => void;
}) {
  const inData = !fields.some((f) => f.value === c.field);
  const value = valueText(c.value);
  return (
    <div className="condition">
      <div className="condition-row">
        <select aria-label="Field" value={inData ? "data." : c.field} onChange={(e) => onChange(withField(c, e.target.value))}>
          {fields.map((f) => (
            <option key={f.value} value={f.value}>
              {f.label}
            </option>
          ))}
          <option value="data.">Data field</option>
        </select>
        <select
          aria-label="Comparison"
          value={c.op}
          onChange={(e) => {
            const op = e.target.value as Condition["op"];
            onChange({ ...c, op, value: parseValue(value, op) });
          }}
        >
          {opsFor(c).map((o) => (
            <option key={o.op} value={o.op}>
              {o.label}
            </option>
          ))}
        </select>
        <IconButton icon="close" label="Remove condition" onClick={onRemove} />
      </div>
      {inData && (
        <label className="prefixed">
          <span>data.</span>
          <input
            className="mono"
            aria-label="Path in the notification's data"
            value={c.field.replace(/^data\./, "")}
            placeholder="printer.bed"
            spellCheck={false}
            onChange={(e) => onChange({ ...c, field: `data.${e.target.value.trim()}` })}
          />
        </label>
      )}
      {needsValue(c.op) &&
        (c.field === "priority" && (value in priorityNames || value === "") ? (
          <select aria-label="Value" value={value} onChange={(e) => onChange({ ...c, value: Number(e.target.value) })}>
            {value === "" && <option value="">Pick a priority</option>}
            <PriorityOptions />
          </select>
        ) : (
          <>
            <input
              aria-label="Value"
              className={c.op === "matches" ? "mono" : ""}
              list={c.field === "source" ? "source-names" : undefined}
              value={value}
              placeholder={
                c.field === "tags" ? "one tag, such as backup" : c.op === "matches" ? "^backup .* failed$" : c.field === "source" ? "a source's name" : "value"
              }
              onChange={(e) => onChange({ ...c, value: parseValue(e.target.value, c.op) })}
            />
            {c.field === "source" && (
              <datalist id="source-names">
                {[...new Set(sourceNames)].map((n) => (
                  <option key={n} value={n} />
                ))}
              </datalist>
            )}
          </>
        ))}
    </div>
  );
}

function PriorityOptions() {
  return [5, 4, 3, 2, 1].map((p) => (
    <option key={p} value={p}>
      {p} · {priorityNames[p]}
    </option>
  ));
}

// ---- Dedupe ------------------------------------------------------------------------------------

function DedupForm({ data, onChange }: Props & { data: DedupData }) {
  const set = (patch: Partial<DedupData>) => onChange({ ...data, ...patch });
  return (
    <>
      <DurationField
        label="Let the same one through once every"
        value={data.windowSecs}
        onChange={(windowSecs) => set({ windowSecs })}
      />
      <Field
        label="What counts as the same"
        help={
          <>
            Notifications that give the same text here are repeats. As it starts out, that's the same source, title and
            body. To go by something in the data, use <code>{"{{ n.source.id }}|{{ n.data.job }}"}</code>.
          </>
        }
      >
        <textarea className="mono" rows={3} spellCheck={false} value={data.key} onChange={(e) => set({ key: e.target.value })} />
      </Field>
      <TemplateHelp />
    </>
  );
}

// ---- Discord target ----------------------------------------------------------------------------

function DiscordForm({ data, onChange }: Props & { data: DiscordData }) {
  const set = (patch: Partial<DiscordData>) => onChange({ ...data, ...patch });
  return (
    <>
      <Field
        label="Webhook URL"
        help="In Discord, open the channel's settings, then Integrations → Webhooks → New Webhook → Copy Webhook URL. Anyone who has it can post to the channel."
      >
        <SecretInput value={data.webhookUrl} placeholder="https://discord.com/api/webhooks/…" onChange={(webhookUrl) => set({ webhookUrl })} />
      </Field>
      <div className="columns">
        <Field label="Mention someone">
          <select
            value={data.mentionPriority ?? ""}
            onChange={(e) => set({ mentionPriority: e.target.value ? Number(e.target.value) : null })}
          >
            <option value="5">When urgent (5)</option>
            <option value="4">When high or urgent (4–5)</option>
            {data.mentionPriority === 3 && <option value="3">From normal (3–5)</option>}
            {data.mentionPriority === 2 && <option value="2">From low (2–5)</option>}
            <option value="1">Every time</option>
            <option value="">Never</option>
          </select>
        </Field>
        <Field label="Who">
          <input
            className="mono"
            value={data.mention}
            placeholder="@here"
            disabled={data.mentionPriority === null}
            onChange={(e) => set({ mention: e.target.value })}
          />
        </Field>
      </div>
      {data.mentionPriority !== null && (
        <p className="help">
          <code>@here</code>, <code>@everyone</code>, a role as <code>{"<@&role id>"}</code> or a person as{" "}
          <code>{"<@user id>"}</code>.
        </p>
      )}
      <div className="columns">
        <Field label="Post as">
          <input value={data.username} placeholder="the webhook's name" onChange={(e) => set({ username: e.target.value })} />
        </Field>
        <Field label="Show the icon">
          <select value={data.icon} onChange={(e) => set({ icon: e.target.value as DiscordData["icon"] })}>
            <option value="avatar">As the avatar</option>
            <option value="thumbnail">In the message</option>
            <option value="none">Don't show it</option>
          </select>
        </Field>
      </div>
    </>
  );
}

// ---- ntfy target -------------------------------------------------------------------------------

function NtfyForm({ data, onChange }: Props & { data: NtfyData }) {
  const set = (patch: Partial<NtfyData>) => onChange({ ...data, ...patch });
  const address = `${data.server.trim().replace(/\/+$/, "")}/${data.topic.trim()}`;
  return (
    <>
      <Field label="Server">
        <input className="mono" value={data.server} placeholder="https://ntfy.sh" onChange={(e) => set({ server: e.target.value })} />
      </Field>
      <Field label="Topic" help="On ntfy.sh, anyone who knows a topic's name can read it, so keep it hard to guess.">
        <span className="input-with-button">
          <input className="mono" value={data.topic} spellCheck={false} onChange={(e) => set({ topic: e.target.value })} />
          <IconButton icon="refresh" label="New random topic" onClick={() => set({ topic: randomTopic() })} />
        </span>
      </Field>
      <div className="copy-line">
        <span>
          Subscribe in the app to
          <code>{address}</code>
        </span>
        <CopyButton text={address} />
      </div>
      <Field label="Access token (optional)" help="For a reserved topic, or a server that needs signing in.">
        <SecretInput value={data.token} placeholder="tk_…" onChange={(token) => set({ token })} />
      </Field>
      <Switch
        checked={data.tags}
        onChange={(tags) => set({ tags })}
        label="Send the tags"
        help="Tags that are emoji names, such as warning, show as emoji."
      />
      <Switch checked={data.markdown} onChange={(markdown) => set({ markdown })} label="Show the body as Markdown" />
    </>
  );
}

// ---- Email target, through AgentMail ------------------------------------------------------------

function AgentMailForm({ id, data, onChange }: Props & { data: AgentMailData }) {
  const resetsAt = useContext(EmailUsageContext)?.resetsAt;
  const limit = dailyLimitOf(data);
  const set = (patch: Partial<AgentMailData>) => onChange({ ...data, ...patch });
  return (
    <>
      <FieldSet
        label="Send to"
        help={data.to.length > 1 ? "They get the same email and see each other's addresses. Use one target each to keep them apart." : undefined}
      >
        {data.to.map((address, i) => (
          <div className="list-row" key={i}>
            <input
              type="email"
              aria-label={`Address ${i + 1}`}
              placeholder="you@example.com"
              value={address}
              onChange={(e) => set({ to: data.to.map((x, j) => (j === i ? e.target.value : x)) })}
            />
            {data.to.length > 1 && (
              <IconButton icon="close" label="Remove address" onClick={() => set({ to: data.to.filter((_, j) => j !== i) })} />
            )}
          </div>
        ))}
        <button type="button" className="small add" onClick={() => set({ to: [...data.to, ""] })}>
          <Icon name="plus" size={14} /> Add address
        </button>
      </FieldSet>
      <Field label="Send from" help="The address of an inbox in your AgentMail account.">
        <input
          type="email"
          value={data.inbox}
          placeholder={`your-inbox@agentmail.${data.region === "eu" ? "eu" : "to"}`}
          onChange={(e) => set({ inbox: e.target.value })}
        />
      </Field>
      <Field
        label="API key"
        help={
          <>
            Make one in the <ExternalLink href="https://console.agentmail.to">AgentMail console</ExternalLink>. It only
            needs the <code>message_send</code> permission. It isn't shown again after saving.
          </>
        }
      >
        <SecretInput
          value={data.apiKey}
          placeholder={data.apiKeySet ? "Saved. Type to replace it" : "am_…"}
          onChange={(apiKey) => set({ apiKey })}
        />
      </Field>
      <Field label="Region">
        <select value={data.region} onChange={(e) => set({ region: e.target.value as AgentMailData["region"] })}>
          <option value="us">US (agentmail.to)</option>
          <option value="eu">EU (agentmail.eu)</option>
        </select>
      </Field>
      <FieldSet
        label="Emails a day"
        help={
          <>
            {limit !== null && (
              <>
                At the limit, notifications go to whatever <Out name="fallback" /> is connected to, or fail if nothing is.{" "}
              </>
            )}
            Each address counts as one email, tests count too, and targets with the same API key count together.
            {resetsAt !== undefined &&
              ` The count restarts at ${new Date(resetsAt).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })} (midnight UTC).`}
          </>
        }
      >
        <EmailCount id={id} data={data} />
        <div>
          <Switch
            checked={limit !== null}
            onChange={(on) => set({ dailyLimit: on ? FREE_DAILY_EMAILS : null })}
            label="Stop at a daily limit"
            help="AgentMail's free plan allows 100."
          />
        </div>
        {limit !== null && <NumberInput label="Daily limit" value={limit} min={1} onChange={(dailyLimit) => set({ dailyLimit })} />}
      </FieldSet>
    </>
  );
}

// ---- Claude Monitor target ---------------------------------------------------------------------

function MonitorForm({ data, onChange }: Props & { data: MonitorData }) {
  const set = (patch: Partial<MonitorData>) => onChange({ ...data, ...patch });
  return (
    <>
      <Field
        label="Board address"
        help={
          <>
            Use the IP address at the bottom of its screen. Names ending in <code>.local</code> don't work from a
            container.
          </>
        }
      >
        <input className="mono" value={data.url} placeholder="http://192.168.1.51" onChange={(e) => set({ url: e.target.value })} />
      </Field>
      <Field label="Text size">
        <select value={data.textSize} onChange={(e) => set({ textSize: Number(e.target.value) })}>
          <option value="1">Small</option>
          <option value="2">Normal</option>
          <option value="3">Large</option>
          <option value="4">Huge</option>
        </select>
      </Field>
      <Switch checked={data.showSource} onChange={(showSource) => set({ showSource })} label="Show the source under the body" />
    </>
  );
}

// ---- Apprise target ----------------------------------------------------------------------------

function AppriseForm({ data, onChange }: Props & { data: AppriseData }) {
  const set = (patch: Partial<AppriseData>) => onChange({ ...data, ...patch });
  const stateful = data.key.trim() !== "" || data.urls.length === 0;
  return (
    <>
      <Field label="Apprise API server">
        <input className="mono" value={data.url} onChange={(e) => set({ url: e.target.value })} placeholder="http://apprise:8000" />
      </Field>
      <FieldSet label="Send to">
        <Segmented
          label="Send to"
          value={stateful ? "key" : "urls"}
          options={[
            { value: "urls", label: "URLs listed here" },
            { value: "key", label: "Saved configuration" },
          ]}
          onChange={(v) => (v === "key" ? set({ urls: [], key: data.key || "apprise" }) : set({ urls: [""], key: "", tag: "" }))}
        />
      </FieldSet>
      {stateful ? (
        <>
          <div className="columns">
            <Field label="Configuration key">
              <input className="mono" value={data.key} onChange={(e) => set({ key: e.target.value })} />
            </Field>
            <Field label="Tag (optional)">
              <input className="mono" value={data.tag} placeholder="untagged URLs" onChange={(e) => set({ tag: e.target.value })} />
            </Field>
          </div>
          <p className="help">
            Put a comma between tags for either of them, or a space for both. <code>all</code> notifies every URL in the
            configuration.
          </p>
        </>
      ) : (
        <FieldSet
          label="Apprise URLs"
          help={
            <>
              One for each service, such as <code>tgram://bottoken/chatid</code>. A retry notifies all of them again, so
              give a service its own target if repeats matter.
            </>
          }
        >
          {data.urls.map((u, i) => (
            <div className="list-row" key={i}>
              <input
                className="mono"
                aria-label={`Apprise URL ${i + 1}`}
                placeholder="tgram://bottoken/chatid"
                value={u}
                onChange={(e) => set({ urls: data.urls.map((x, j) => (j === i ? e.target.value : x)) })}
              />
              {data.urls.length > 1 && (
                <IconButton icon="close" label="Remove URL" onClick={() => set({ urls: data.urls.filter((_, j) => j !== i) })} />
              )}
            </div>
          ))}
          <button type="button" className="small add" onClick={() => set({ urls: [...data.urls, ""] })}>
            <Icon name="plus" size={14} /> Add URL
          </button>
        </FieldSet>
      )}
      <Section title="Message" summary={{ text: "Plain text", markdown: "Markdown", html: "HTML" }[data.format]}>
        <Field label="Title">
          <input className="mono" value={data.title} onChange={(e) => set({ title: e.target.value })} />
        </Field>
        <Field label="Body">
          <textarea className="mono" rows={4} spellCheck={false} value={data.body} onChange={(e) => set({ body: e.target.value })} />
        </Field>
        <Field label="Format">
          <select value={data.format} onChange={(e) => set({ format: e.target.value as AppriseData["format"] })}>
            <option value="text">Plain text</option>
            <option value="markdown">Markdown</option>
            <option value="html">HTML</option>
          </select>
        </Field>
        <p className="help">Priority 4 is sent as a warning, 5 as a failure, and the rest as info.</p>
        <TemplateHelp />
      </Section>
      <Section title="Headers" summary={data.headers.length || "None"}>
        <Headers headers={data.headers} onChange={(headers) => set({ headers })} />
        <p className="help">Only needed when the Apprise server is behind a proxy that wants a login.</p>
      </Section>
    </>
  );
}

// ---- HTTP target -------------------------------------------------------------------------------

function HttpForm({ data, onChange, onReplace }: Props & { data: HttpData }) {
  const set = (patch: Partial<HttpData>) => onChange({ ...data, ...patch });
  const converted = convertPreset(data);
  const kind = converted && kindOf(converted.type).label;
  return (
    <>
      {converted && (
        <Callout>
          This was made from the old {kind} template. A {kind} target does the same with simpler settings.
          <p className="help">
            Its name, connections, retries, quiet hours and{" "}
            {converted.type === "ntfy" ? "server, topic and token" : converted.type === "discord" ? "webhook URL" : "address"} are
            kept. Changes you made to the template aren't.
          </p>
          <div className="callout-actions">
            <button type="button" className="small primary" onClick={() => onReplace(converted.type, converted.data)}>
              Convert to {kind}
            </button>
          </div>
        </Callout>
      )}
      <div className="columns method-url">
        <Field label="Method">
          <select value={data.method} onChange={(e) => set({ method: e.target.value })}>
            {["POST", "PUT", "PATCH", "GET", "DELETE"].map((m) => (
              <option key={m}>{m}</option>
            ))}
          </select>
        </Field>
        <Field label="URL">
          <input className="mono" value={data.url} spellCheck={false} onChange={(e) => set({ url: e.target.value })} />
        </Field>
      </div>
      <FieldSet label="Headers">
        <Headers headers={data.headers} onChange={(headers) => set({ headers })} />
      </FieldSet>
      <Field label="Body" help="Valid JSON is sent as application/json, unless a Content-Type header says otherwise.">
        <textarea className="mono" rows={8} spellCheck={false} value={data.body} onChange={(e) => set({ body: e.target.value })} />
      </Field>
      <TemplateHelp />
    </>
  );
}

function Headers({ headers, onChange }: { headers: HttpData["headers"]; onChange: (h: HttpData["headers"]) => void }) {
  const change = (i: number, patch: Partial<HttpData["headers"][number]>) => onChange(headers.map((h, j) => (j === i ? { ...h, ...patch } : h)));
  return (
    <>
      {headers.map((h, i) => (
        <div className="list-row" key={i}>
          <input className="mono" aria-label="Header name" placeholder="Name" value={h.name} onChange={(e) => change(i, { name: e.target.value })} />
          <input className="mono" aria-label="Header value" placeholder="Value" value={h.value} onChange={(e) => change(i, { value: e.target.value })} />
          <IconButton icon="close" label="Remove header" onClick={() => onChange(headers.filter((_, j) => j !== i))} />
        </div>
      ))}
      <button type="button" className="small add" onClick={() => onChange([...headers, { name: "", value: "" }])}>
        <Icon name="plus" size={14} /> Add header
      </button>
    </>
  );
}

function TemplateHelp() {
  const variables: [string, string][] = [
    ["n.title, n.body", "The text, or nothing"],
    ["n.text", "The body, or the title if there's no body"],
    ["n.priority", "1 to 5"],
    ["n.tags", "A list"],
    ["n.url, n.icon", "The link and the icon's URL, or nothing"],
    ["n.data.…", "Anything in the data"],
    ["n.source.name", "The source's name"],
    ["n.source.id", "The source's id"],
    ["n.receivedAt", "When it arrived"],
    ["n.id", "The notification's id"],
  ];
  return (
    <Section title="Template help">
      <p className="help">
        Templates use Jinja. Put a value in with <code>{"{{ n.title }}"}</code>.
      </p>
      <dl className="definitions">
        {variables.map(([name, meaning]) => (
          <div key={name}>
            <dt>{name}</dt>
            <dd>{meaning}</dd>
          </div>
        ))}
      </dl>
      <p className="help">
        Inside JSON, use <code>{"{{ n.title|tojson }}"}</code>, which adds the quotes. <code>{"{{ n|tojson }}"}</code> is
        the whole notification.
      </p>
    </Section>
  );
}

// ---- What every target has: a test, quiet hours and retries --------------------------------------

type TargetProps = { id: string; type: TargetType; data: TargetData; onChange: (d: TargetData) => void };

function TargetSections({ id, type, data, onChange }: TargetProps) {
  const set = (patch: Partial<TargetData>) => onChange({ ...data, ...patch } as TargetData);
  const setRetry = (patch: Partial<TargetData["retry"]>) => set({ retry: { ...data.retry, ...patch } });
  const { retry } = data;
  const alsoRetried = type === "apprise" ? ", as is Apprise's 424" : type === "agentmail" ? ", as is AgentMail's 409" : "";
  return (
    <>
      <TestTarget id={id} type={type} data={data} />
      <div className="sections">
        <QuietHoursSection value={data.quietHours ?? defaultQuietHours()} onChange={(quietHours) => set({ quietHours })} />
        <Section
          title="Retries"
          summary={retry.maxAttempts === 1 ? "Off" : `${retry.maxAttempts} attempts in ${formatDuration(retry.giveUpAfterSecs)}`}
        >
          <div className="columns">
            <FieldSet label="Attempts in total">
              <NumberInput label="Attempts in total" value={retry.maxAttempts} min={1} onChange={(maxAttempts) => setRetry({ maxAttempts })} />
            </FieldSet>
            <DurationField label="Give up after" value={retry.giveUpAfterSecs} onChange={(giveUpAfterSecs) => setRetry({ giveUpAfterSecs })} />
            <DurationField label="First wait" value={retry.initialBackoffSecs} min={0} onChange={(initialBackoffSecs) => setRetry({ initialBackoffSecs })} />
            <DurationField label="Longest wait" value={retry.maxBackoffSecs} onChange={(maxBackoffSecs) => setRetry({ maxBackoffSecs })} />
            <DurationField label="Wait for an answer" value={data.timeoutSecs} onChange={(timeoutSecs) => set({ timeoutSecs })} />
          </div>
          <p className="help">
            The wait doubles after each failure. Network errors, timeouts and HTTP 408, 425, 429 and 5xx are tried
            again{alsoRetried}. Other 4xx answers give up at once.
          </p>
          <p className="help">
            When it gives up, the notification goes to whatever its <Out name="fallback" /> dot is connected to.
          </p>
        </Section>
      </div>
    </>
  );
}

const weekdays = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

function QuietHoursSection({ value: quiet, onChange }: { value: QuietHours; onChange: (q: QuietHours) => void }) {
  const set = (patch: Partial<QuietHours>) => onChange({ ...quiet, ...patch });
  return (
    <Section title="Quiet hours" summary={quiet.enabled ? `${quiet.start}–${quiet.end}` : "Off"}>
      <Switch checked={quiet.enabled} onChange={(enabled) => set({ enabled })} label="Keep quiet at set times" />
      {quiet.enabled && (
        <>
          <div className="columns">
            <Field label="From">
              <input type="time" value={quiet.start} onChange={(e) => set({ start: e.target.value })} />
            </Field>
            <Field label={quiet.end <= quiet.start ? "Until (next day)" : "Until"}>
              <input type="time" value={quiet.end} onChange={(e) => set({ end: e.target.value })} />
            </Field>
          </div>
          <FieldSet label="Starting on">
            <div className="days">
              {[1, 2, 3, 4, 5, 6, 0].map((day) => {
                const on = quiet.days.includes(day);
                return (
                  <button
                    key={day}
                    type="button"
                    className={`day ${on ? "on" : ""}`}
                    aria-pressed={on}
                    aria-label={weekdays[day]}
                    title={weekdays[day]}
                    onClick={() => set({ days: on ? quiet.days.filter((d) => d !== day) : [...quiet.days, day].sort() })}
                  >
                    {weekdays[day].slice(0, 2)}
                  </button>
                );
              })}
            </div>
          </FieldSet>
          <div className="columns">
            <Field label="During quiet hours">
              <select value={quiet.action} onChange={(e) => set({ action: e.target.value as QuietHours["action"] })}>
                <option value="hold">Hold until after</option>
                <option value="drop">Drop them</option>
              </select>
            </Field>
            <Field label="Still let through">
              <select
                value={quiet.minPriority ?? ""}
                onChange={(e) => set({ minPriority: e.target.value ? Number(e.target.value) : null })}
              >
                <option value="5">Urgent (5)</option>
                <option value="4">High and urgent (4–5)</option>
                {quiet.minPriority !== null && quiet.minPriority < 4 && (
                  <option value={quiet.minPriority}>Priority {quiet.minPriority} and up</option>
                )}
                <option value="">Nothing</option>
              </select>
            </Field>
          </div>
          <Field label="Time zone">
            <input className="mono" value={quiet.timezone} placeholder="The server's" onChange={(e) => set({ timezone: e.target.value })} />
          </Field>
          <p className="help">Fallback targets follow their own quiet hours, not these.</p>
        </>
      )}
    </Section>
  );
}

function TestTarget({ id, type, data }: Omit<TargetProps, "onChange">) {
  const [outcome, setOutcome] = useState<TestOutcome | { failed: string }>();
  const [testing, setTesting] = useState(false);
  const [priority, setPriority] = useState(3);
  const [icon, setIcon] = useState("");
  const showsIcons = type === "discord" || type === "ntfy" || type === "http";

  async function send() {
    setTesting(true);
    setOutcome(undefined);
    try {
      const notification = {
        title: "Test notification",
        body: "Sent from Switchboard's GUI.",
        priority,
        tags: ["test"],
        ...(showsIcons && icon.trim() ? { icon: icon.trim() } : {}),
      };
      setOutcome(await api<TestOutcome>("/api/test", { method: "POST", json: { id, type, target: data, notification } }));
    } catch (e) {
      setOutcome({ failed: sentence(describe(e)) });
    } finally {
      setTesting(false);
    }
  }

  return (
    <section className="test">
      <h3>Try it</h3>
      <p className="help">Sends one notification now with these settings, saved or not. Quiet hours and retries don't apply.</p>
      <div className="test-row">
        <select aria-label="Priority of the test" value={priority} onChange={(e) => setPriority(Number(e.target.value))}>
          <PriorityOptions />
        </select>
        <button type="button" disabled={testing} onClick={send}>
          <Icon name="send" /> {testing ? "Sending…" : "Send a test"}
        </button>
      </div>
      {showsIcons && (
        <input
          className="mono"
          aria-label="Icon URL for the test"
          value={icon}
          placeholder="Icon URL (optional)"
          onChange={(e) => setIcon(e.target.value)}
        />
      )}
      {outcome && "failed" in outcome && <Callout kind="error">{outcome.failed}</Callout>}
      {outcome && !("failed" in outcome) && (
        <Callout kind={outcome.ok ? "ok" : "error"}>
          <strong>{outcome.ok ? "Delivered" : "Failed"}</strong>{" "}
          <span className="muted">
            {outcome.httpStatus ? `HTTP ${outcome.httpStatus}, ` : ""}
            {formatMs(outcome.durationMs)}
          </span>
          {outcome.error && <div>{sentence(outcome.error)}</div>}
          {outcome.request && (
            <details>
              <summary>What was sent</summary>
              <pre className="code">
                {outcome.request.method} {outcome.request.url}
                {"\n"}
                {outcome.request.headers.map(([k, v]) => `${k}: ${v}\n`).join("")}
                {"\n"}
                {outcome.request.body}
              </pre>
            </details>
          )}
          {outcome.response && (
            <details>
              <summary>What came back</summary>
              <pre className="code">{outcome.response}</pre>
            </details>
          )}
        </Callout>
      )}
    </section>
  );
}
