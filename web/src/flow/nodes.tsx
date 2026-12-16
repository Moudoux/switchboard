// The node types drawn on the canvas. Handles match what the server accepts:
// sources, filters and dedupe nodes connect onwards; a filter has "match" and "else" outputs and a
// dedupe node "new" and "duplicate"; a group's one output leads to targets and groups; a target's
// only output is "fallback", to another target or a group.

import { Handle, Position, useNodeConnections, type Node, type NodeProps } from "@xyflow/react";
import type { ReactNode } from "react";
import {
  formatDuration,
  type AgentMailData,
  type AppriseData,
  type DedupData,
  type DiscordData,
  type FilterData,
  type GroupData,
  type HttpData,
  type MonitorData,
  type NtfyData,
  type QuietHours,
  type SourceData,
  type TargetData,
} from "../api";
import { opLabel } from "./conditions";

type Flags = { hasToken?: boolean; stats?: { delivered: number; failed: number } };
export type SourceNodeT = Node<SourceData & Flags, "source">;
export type FilterNodeT = Node<FilterData, "filter">;
export type DedupNodeT = Node<DedupData, "dedup">;
export type GroupNodeT = Node<GroupData, "group">;
export type HttpNodeT = Node<HttpData & Flags, "http">;
export type AppriseNodeT = Node<AppriseData & Flags, "apprise">;
export type DiscordNodeT = Node<DiscordData & Flags, "discord">;
export type NtfyNodeT = Node<NtfyData & Flags, "ntfy">;
export type AgentMailNodeT = Node<AgentMailData & Flags, "agentmail">;
export type MonitorNodeT = Node<MonitorData & Flags, "claude-monitor">;

export function SourceNode({ data, selected }: NodeProps<SourceNodeT>) {
  return (
    <div className={`node node-source ${selected ? "selected" : ""}`}>
      <div className="node-kind">Source</div>
      <div className="node-title">
        {data.icon?.trim() && <img className="node-icon" src={data.icon.trim()} alt="" referrerPolicy="no-referrer" />}
        {data.name}
      </div>
      <div className={`node-meta ${data.hasToken ? "" : "warn"}`}>
        {data.hasToken ? "Token set" : "No token yet"}
      </div>
      <Handle type="source" position={Position.Right} />
    </div>
  );
}

export function FilterNode({ data, selected }: NodeProps<FilterNodeT>) {
  const summary = data.conditions.length
    ? data.conditions
        .slice(0, 3)
        .map((c) => `${c.field} ${opLabel(c.op)} ${c.op.endsWith("exists") ? "" : JSON.stringify(c.value)}`)
    : ["everything"];
  return (
    <div className={`node node-filter ${selected ? "selected" : ""}`}>
      <Handle type="target" position={Position.Left} />
      <div className="node-kind">Filter · {data.mode === "any" ? "any of" : "all of"}</div>
      <div className="node-title">{data.name}</div>
      <ul className="node-conditions">
        {summary.map((s, i) => (
          <li key={i}>{s}</li>
        ))}
        {data.conditions.length > 3 && <li>+{data.conditions.length - 3} more</li>}
      </ul>
      <div className="handle-label handle-label-match">match</div>
      <div className="handle-label handle-label-else">else</div>
      <Handle type="source" id="match" position={Position.Right} className="handle-match" style={{ top: "35%" }} />
      <Handle type="source" id="else" position={Position.Right} className="handle-else" style={{ top: "75%" }} />
    </div>
  );
}

export function DedupNode({ data, selected }: NodeProps<DedupNodeT>) {
  return (
    <div className={`node node-dedup ${selected ? "selected" : ""}`}>
      <Handle type="target" position={Position.Left} />
      <div className="node-kind">Dedupe</div>
      <div className="node-title">{data.name}</div>
      <div className="node-meta">once per {formatDuration(data.windowSecs)}</div>
      <div className="node-meta mono" title={data.key}>
        {data.key}
      </div>
      <div className="handle-label handle-label-match">new</div>
      <div className="handle-label handle-label-else">duplicate</div>
      <Handle type="source" id="new" position={Position.Right} className="handle-match" style={{ top: "35%" }} />
      <Handle type="source" id="duplicate" position={Position.Right} className="handle-else" style={{ top: "75%" }} />
    </div>
  );
}

export function GroupNode({ data, selected }: NodeProps<GroupNodeT>) {
  const members = useNodeConnections({ handleType: "source" }).length;
  return (
    <div className={`node node-group ${selected ? "selected" : ""}`}>
      <Handle type="target" position={Position.Left} />
      <div className="node-kind">Group</div>
      <div className="node-title">{data.name}</div>
      <div className={`node-meta ${members ? "" : "warn"}`}>
        {members ? `sends to ${members} ${members === 1 ? "target or group" : "targets or groups"}` : "nothing connected yet"}
      </div>
      <Handle type="source" position={Position.Right} />
    </div>
  );
}

function QuietLine({ q }: { q?: QuietHours }) {
  if (!q?.enabled) return null;
  return (
    <div className="node-meta quiet" title={q.timezone || "server time zone"}>
      ☾ {q.start}–{q.end} {q.action === "drop" ? "drop" : "hold"}
      {q.minPriority ? `, ≥${q.minPriority} through` : ""}
    </div>
  );
}

function Stats({ stats }: Flags) {
  if (!stats || (stats.delivered === 0 && stats.failed === 0)) return null;
  return (
    <div className="node-stats">
      <span className="ok">{stats.delivered} sent</span>
      {stats.failed > 0 && <span className="bad">{stats.failed} failed</span>}
    </div>
  );
}

/** The card every target shares: its kind, name, a few lines of its own, retries and the fallback handle. */
function TargetCard({
  kind,
  letter,
  label,
  data,
  selected,
  children,
}: {
  kind: string;
  letter: string;
  label: string;
  data: TargetData & Flags;
  selected: boolean;
  children: ReactNode;
}) {
  return (
    <div className={`node node-target node-${kind} ${selected ? "selected" : ""}`}>
      <Handle type="target" position={Position.Left} />
      <div className="node-kind">
        <span className="preset-icon">{letter}</span> Target · {label}
      </div>
      <div className="node-title">{data.name}</div>
      {children}
      <div className="node-meta">
        {data.retry.maxAttempts} attempts within {Math.round(data.retry.giveUpAfterSecs / 60)} min
      </div>
      <QuietLine q={data.quietHours} />
      <Stats stats={data.stats} />
      <div className="handle-label handle-label-fallback">fallback</div>
      <Handle type="source" id="fallback" position={Position.Bottom} className="handle-fallback" />
    </div>
  );
}

/** The host of a URL, or the text itself while it's a template or unfinished. */
function host(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

// HTTP targets made from the old presets keep their letter until they're converted.
const presetIcon: Record<string, string> = { discord: "D", "claude-monitor": "M", ntfy: "N", webhook: "↗" };

export function HttpNode({ data, selected }: NodeProps<HttpNodeT>) {
  return (
    <TargetCard kind="http" letter={presetIcon[data.preset ?? "webhook"] ?? "↗"} label={data.method} data={data} selected={selected}>
      <div className="node-meta mono">{host(data.url)}</div>
    </TargetCard>
  );
}

export function DiscordNode({ data, selected }: NodeProps<DiscordNodeT>) {
  // Not the webhook URL itself: its last part is the token.
  const set = /\/api\/webhooks\/\d+\//.test(data.webhookUrl);
  return (
    <TargetCard kind="discord" letter="D" label="Discord" data={data} selected={selected}>
      <div className={`node-meta ${set ? "" : "warn"}`}>{set ? "webhook set" : "no webhook URL yet"}</div>
      {data.mentionPriority !== null && data.mention.trim() && (
        <div className="node-meta">
          {data.mention.trim()} at priority {data.mentionPriority === 5 ? "5" : `${data.mentionPriority}+`}
        </div>
      )}
    </TargetCard>
  );
}

export function NtfyNode({ data, selected }: NodeProps<NtfyNodeT>) {
  return (
    <TargetCard kind="ntfy" letter="N" label="ntfy" data={data} selected={selected}>
      <div className="node-meta mono" title={data.topic}>
        {host(data.server)}/{data.topic}
      </div>
    </TargetCard>
  );
}

export function AgentMailNode({ data, selected }: NodeProps<AgentMailNodeT>) {
  const to = data.to.map((a) => a.trim()).filter(Boolean);
  const keySet = data.apiKeySet || data.apiKey.trim() !== "";
  return (
    <TargetCard kind="agentmail" letter="@" label="Email" data={data} selected={selected}>
      <div className={`node-meta ${to.length ? "mono" : "warn"}`} title={to.join(", ")}>
        {to.length ? `${to[0]}${to.length > 1 ? ` +${to.length - 1}` : ""}` : "no address yet"}
      </div>
      {!keySet && <div className="node-meta warn">no API key yet</div>}
    </TargetCard>
  );
}

export function MonitorNode({ data, selected }: NodeProps<MonitorNodeT>) {
  return (
    <TargetCard kind="claude-monitor" letter="M" label="Claude Monitor" data={data} selected={selected}>
      <div className="node-meta mono">{host(data.url)}</div>
    </TargetCard>
  );
}

export function AppriseNode({ data, selected }: NodeProps<AppriseNodeT>) {
  const urls = data.urls.filter((u) => u.trim());
  // Only the scheme of each Apprise URL: the rest usually holds a token.
  const where = data.key.trim()
    ? `config ${data.key}${data.tag.trim() ? ` · tag ${data.tag}` : ""}`
    : urls.map((u) => u.split("://")[0] + "://").join(" ") || "no URLs yet";
  return (
    <TargetCard kind="apprise" letter="A" label="Apprise" data={data} selected={selected}>
      <div className="node-meta mono">{where}</div>
    </TargetCard>
  );
}

export const nodeTypes = {
  source: SourceNode,
  filter: FilterNode,
  dedup: DedupNode,
  group: GroupNode,
  http: HttpNode,
  discord: DiscordNode,
  ntfy: NtfyNode,
  agentmail: AgentMailNode,
  "claude-monitor": MonitorNode,
  apprise: AppriseNode,
};
