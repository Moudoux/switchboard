// The cards and connections drawn on the canvas. Handles match what the server accepts: sources,
// filters and dedupe nodes connect onwards; a filter has "match" and "else" outputs and a dedupe
// node "new" and "duplicate"; a group's one output leads to targets and groups; a target's only
// output is "fallback", to another target or a group.

import { createContext, useContext, type ReactNode } from "react";
import {
  BaseEdge,
  EdgeToolbar,
  getBezierPath,
  Handle,
  Position,
  useNodeConnections,
  useReactFlow,
  type EdgeProps,
  type Node,
  type NodeProps,
} from "@xyflow/react";
import {
  dailyLimitOf,
  formatDuration,
  isTarget,
  type AgentMailData,
  type AppriseData,
  type DedupData,
  type DiscordData,
  type EmailUsage,
  type FilterData,
  type GroupData,
  type HttpData,
  type MonitorData,
  type NodeType,
  type NtfyData,
  type QuietHours,
  type SourceData,
  type TargetData,
} from "../api";
import { Icon, RemoteImage } from "../ui";
import { conditionText } from "./conditions";
import { kindOf } from "./kinds";
import type { Problem } from "./problems";

/** Each node's problems, by its id. Not in the nodes' data, which is what gets saved. */
export const ProblemsContext = createContext<Map<string, Problem[]>>(new Map());

/** Today's email counts. Undefined until they're loaded. */
export const EmailUsageContext = createContext<EmailUsage | undefined>(undefined);

type CardProps = { id: string; type: NodeType; name: string; selected: boolean; image?: string; label?: string; children?: ReactNode };

/** What every node looks like: its icon, kind and name, lines of its own, and what still needs doing. */
function Card({ id, type, name, selected, image, label, children }: CardProps) {
  const problems = useContext(ProblemsContext).get(id) ?? [];
  const kind = kindOf(type);
  const worst = problems.find((p) => p.level === "error") ?? problems[0];
  return (
    <div className={`node kind-${type} ${selected ? "selected" : ""}`}>
      {type !== "source" && <Handle type="target" position={Position.Left} />}
      <div className="node-head">
        <span className="kind-icon">
          <Icon name={kind.icon} />
          {image && <RemoteImage key={image} className="kind-image" src={image} />}
        </span>
        <div className="node-names">
          <div className="node-kind">{label ?? kind.label}</div>
          <div className="node-title">{name || "Unnamed"}</div>
        </div>
      </div>
      <div className="node-lines">{children}</div>
      {worst && (
        <div className={`node-problem ${worst.level}`} title={problems.map((p) => p.text).join("\n")}>
          <Icon name={worst.level === "error" ? "warning" : "info"} size={13} />
          <span>{worst.text}</span>
          {problems.length > 1 && <span className="count">+{problems.length - 1}</span>}
        </div>
      )}
      {(type === "source" || type === "group") && <Handle type="source" position={Position.Right} />}
      {isTarget(type) && (
        <>
          <div className="fallback-out">fallback</div>
          <Handle type="source" id="fallback" position={Position.Bottom} className="out-fallback" />
        </>
      )}
    </div>
  );
}

/** One of a node's two named outputs, as a row with its handle on the card's edge. */
function Output({ id, kind }: { id: string; kind: "yes" | "no" }) {
  const used = useNodeConnections({ handleType: "source", handleId: id }).length > 0;
  return (
    <div className={`output out-${kind}`}>
      {!used && <span className="output-unused">goes nowhere</span>}
      {id}
      <Handle type="source" id={id} position={Position.Right} className={`out-${kind}`} />
    </div>
  );
}

function SourceNode({ id, data, selected }: NodeProps<Node<SourceData, "source">>) {
  return <Card id={id} type="source" name={data.name} selected={selected} image={data.icon?.trim()} />;
}

function FilterNode({ id, data, selected }: NodeProps<Node<FilterData, "filter">>) {
  const extra = data.conditions.length - 3;
  return (
    <Card id={id} type="filter" name={data.name} selected={selected}>
      {data.conditions.length === 0 && <div className="node-line">lets everything through</div>}
      {data.conditions.slice(0, 3).map((c, i) => (
        <div className="node-line" key={i}>
          {i > 0 && <span className="joiner">{data.mode === "any" ? "or" : "and"}</span>}
          {conditionText(c)}
        </div>
      ))}
      {extra > 0 && <div className="node-line">and {extra} more</div>}
      <Output id="match" kind="yes" />
      <Output id="else" kind="no" />
    </Card>
  );
}

function DedupNode({ id, data, selected }: NodeProps<Node<DedupData, "dedup">>) {
  return (
    <Card id={id} type="dedup" name={data.name} selected={selected}>
      <div className="node-line">once every {formatDuration(data.windowSecs)}</div>
      <Output id="new" kind="yes" />
      <Output id="duplicate" kind="no" />
    </Card>
  );
}

function GroupNode({ id, data, selected }: NodeProps<Node<GroupData, "group">>) {
  const members = useNodeConnections({ handleType: "source" }).length;
  return (
    <Card id={id} type="group" name={data.name} selected={selected}>
      {members > 0 && <div className="node-line">sends to {members === 1 ? "1 node" : `${members} nodes`}</div>}
    </Card>
  );
}

function TargetCard<T extends TargetData>({ id, type, data, selected, label, children }: {
  id: string;
  type: NodeType;
  data: T;
  selected: boolean;
  label?: string;
  children?: ReactNode;
}) {
  return (
    <Card id={id} type={type} name={data.name} selected={selected} label={label}>
      {children}
      <QuietLine q={data.quietHours} />
    </Card>
  );
}

function QuietLine({ q }: { q?: QuietHours }) {
  if (!q?.enabled) return null;
  return (
    <div className="node-line quiet">
      <Icon name="moon" size={12} /> quiet {q.start}–{q.end}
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

function HttpNode({ id, data, selected }: NodeProps<Node<HttpData, "http">>) {
  return (
    <TargetCard id={id} type="http" data={data} selected={selected}>
      <div className="node-line mono">
        {data.method} {host(data.url)}
      </div>
    </TargetCard>
  );
}

function DiscordNode({ id, data, selected }: NodeProps<Node<DiscordData, "discord">>) {
  const from = data.mentionPriority;
  return (
    <TargetCard id={id} type="discord" data={data} selected={selected}>
      {from !== null && data.mention.trim() && (
        <div className="node-line">
          {data.mention.trim()} {from <= 1 ? "every time" : from === 5 ? "when urgent" : `at priority ${from}+`}
        </div>
      )}
    </TargetCard>
  );
}

function NtfyNode({ id, data, selected }: NodeProps<Node<NtfyData, "ntfy">>) {
  return (
    <TargetCard id={id} type="ntfy" data={data} selected={selected}>
      <div className="node-line mono" title={data.topic}>
        {host(data.server)}/{data.topic}
      </div>
    </TargetCard>
  );
}

function AgentMailNode({ id, data, selected }: NodeProps<Node<AgentMailData, "agentmail">>) {
  const to = data.to.map((a) => a.trim()).filter(Boolean);
  return (
    <TargetCard id={id} type="agentmail" data={data} selected={selected}>
      {to.length > 0 && (
        <div className="node-line" title={to.join(", ")}>
          {to[0]}
          {to.length > 1 && ` and ${to.length - 1} more`}
        </div>
      )}
      <EmailCount id={id} data={data} />
    </TargetCard>
  );
}

/** How many emails went out today, with a bar when there's a limit. Nothing before the node is saved. */
export function EmailCount({ id, data }: { id: string; data: AgentMailData }) {
  const sent = useContext(EmailUsageContext)?.sent[id];
  const limit = dailyLimitOf(data);
  if (sent === undefined) return null;
  if (limit === null) return <div className="node-line">{sent} sent today</div>;
  // No room for one more email to every address.
  const full = sent + Math.max(1, data.to.filter((a) => a.trim()).length) > limit;
  return (
    <div className={`email-count ${full ? "full" : ""}`}>
      <div>
        {full ? `Limit reached, ${sent} of ${limit}` : `${sent} of ${limit} sent today`}
      </div>
      <div className="email-bar" aria-hidden>
        <span style={{ width: `${Math.min(100, (sent / limit) * 100)}%` }} />
      </div>
    </div>
  );
}

function MonitorNode({ id, data, selected }: NodeProps<Node<MonitorData, "claude-monitor">>) {
  return (
    <TargetCard id={id} type="claude-monitor" data={data} selected={selected}>
      <div className="node-line mono">{host(data.url)}</div>
    </TargetCard>
  );
}

function AppriseNode({ id, data, selected }: NodeProps<Node<AppriseData, "apprise">>) {
  const urls = data.urls.filter((u) => u.trim());
  // Only the scheme of each Apprise URL: the rest usually holds a token.
  const where = data.key.trim()
    ? `saved as ${data.key}${data.tag.trim() ? `, tag ${data.tag}` : ""}`
    : urls.map((u) => u.split("://")[0]).join(", ");
  return (
    <TargetCard id={id} type="apprise" data={data} selected={selected}>
      {where && <div className="node-line">{where}</div>}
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

// ---- Connections --------------------------------------------------------------------------------

const outputKind: Record<string, string> = { match: "yes", new: "yes", else: "no", duplicate: "no", fallback: "fallback" };
export const wireColor = (handle: string | null | undefined) => `var(--wire-${outputKind[handle ?? ""] ?? "plain"})`;

/** A connection, with a button to remove it while it's selected. */
function Wire(props: EdgeProps) {
  const { id, selected, sourceHandleId, markerEnd } = props;
  const flow = useReactFlow();
  const [path, x, y] = getBezierPath(props);
  return (
    <>
      <BaseEdge id={id} path={path} markerEnd={markerEnd} interactionWidth={24} className={`wire wire-${outputKind[sourceHandleId ?? ""] ?? "plain"}`} />
      <EdgeToolbar edgeId={id} x={x} y={y} isVisible={Boolean(selected)}>
        <button type="button" className="small wire-remove" onClick={() => flow.deleteElements({ edges: [{ id }] })}>
          <Icon name="close" size={13} /> Disconnect
        </button>
      </EdgeToolbar>
    </>
  );
}

export const edgeTypes = { wire: Wire };
