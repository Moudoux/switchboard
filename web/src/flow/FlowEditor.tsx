// The routing graph editor: sources → filters → groups → targets, with fallbacks between targets.

import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import {
  addEdge,
  Background,
  BackgroundVariant,
  Controls,
  MarkerType,
  MiniMap,
  ReactFlow,
  ReactFlowProvider,
  useEdgesState,
  useNodesInitialized,
  useNodesState,
  useReactFlow,
  type Connection,
  type Edge,
  type IsValidConnection,
  type Node,
  type OnConnectEnd,
  type XYPosition,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import {
  api,
  ApiError,
  delivers,
  describe,
  isTarget,
  subscribe,
  type EmailUsage,
  type Graph,
  type GraphNode,
  type GraphResponse,
  type NodeData,
  type NodeType,
} from "../api";
import { ask, Callout, EmptyState, Icon, IconButton, toast, useDismiss } from "../ui";
import { Inspector } from "./Inspector";
import { kindGroups, kindOf, type Kind } from "./kinds";
import { tidy } from "./layout";
import { edgeTypes, EmailUsageContext, nodeTypes, ProblemsContext, wireColor } from "./nodes";
import { problemsOf, type Problem } from "./problems";

type AnyNode = Node<Record<string, unknown>, NodeType>;
type Snapshot = { nodes: AnyNode[]; edges: Edge[] };
/** The end of a connection that was let go over the empty canvas, and where. */
type LooseEnd = { at: XYPosition; node: string; handle: string | null; dir: "source" | "target" };

const fitOptions = { maxZoom: 1.1, padding: "40px" } as const;
/** On a canvas narrower than this, fitting the whole graph would make it too small to read. */
const NARROW = 640;
const READABLE_ZOOM = 0.7;
const DRAG_TYPE = "application/x-switchboard-node";

/** Whether the server takes this connection. The same rules as `Graph::validate`; change them together. */
function canConnect(from: NodeType, handle: string | null, to: NodeType): boolean {
  if (to === "source") return false;
  if (isTarget(from)) return delivers(to) && handle === "fallback";
  if (from === "group") return delivers(to);
  return true;
}

/** The output used when a connection is made without picking one. */
const mainOutput = (type: NodeType) => (type === "filter" ? "match" : type === "dedup" ? "new" : isTarget(type) ? "fallback" : null);

function decorate(edge: Edge): Edge {
  return {
    ...edge,
    type: "wire",
    animated: edge.sourceHandle === "fallback",
    markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16, color: wireColor(edge.sourceHandle) },
  };
}

/** The graph as it's saved. */
const toGraph = (nodes: AnyNode[], edges: Edge[]): Graph => ({
  nodes: nodes.map(({ id, type, position, data }) => ({ id, type, position, data }) as unknown as GraphNode),
  edges: edges.map(({ id, source, target, sourceHandle }) => ({ id, source, target, sourceHandle: sourceHandle ?? null })),
});

const newId = (type: string) => `${type}-${crypto.getRandomValues(new Uint32Array(1))[0].toString(16).padStart(8, "0")}`;
const deselect = <T extends { selected?: boolean }>(items: T[]) => items.map((i) => (i.selected ? { ...i, selected: false } : i));
const isEditable = (el: EventTarget | null) => el instanceof Element && Boolean(el.closest("input, textarea, select, [contenteditable]"));

export function FlowEditor(props: { active: boolean; onDirty: (dirty: boolean) => void }) {
  return (
    <ReactFlowProvider>
      <Editor {...props} />
    </ReactFlowProvider>
  );
}

function Editor({ active, onDirty }: { active: boolean; onDirty: (dirty: boolean) => void }) {
  const [nodes, setNodes, onNodesChange] = useNodesState<AnyNode>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>([]);
  const [loaded, setLoaded] = useState<GraphResponse>();
  /** The saved graph, to tell whether there are changes; undoing back to it leaves none. */
  const [saved, setSaved] = useState("");
  const [error, setError] = useState<{ text: string; details?: string[]; conflict?: boolean }>();
  const [saving, setSaving] = useState(false);
  const [looseEnd, setLooseEnd] = useState<LooseEnd>();
  const flow = useReactFlow<AnyNode, Edge>();
  const canvas = useRef<HTMLDivElement>(null);
  const dragging = useRef(false);

  const dirty = useMemo(
    () => loaded !== undefined && JSON.stringify(toGraph(nodes, edges)) !== saved,
    [nodes, edges, saved, loaded],
  );
  useEffect(() => onDirty(dirty), [dirty, onDirty]);

  // ---- Undo ----
  const latest = useRef<Snapshot>({ nodes, edges });
  latest.current = { nodes, edges };
  const past = useRef<Snapshot[]>([]);
  const future = useRef<Snapshot[]>([]);
  const lastStep = useRef({ key: "", at: 0 });
  const [, redraw] = useReducer((n: number) => n + 1, 0);

  /** Call before a change. Changes in a row with the same key, such as typing a name, are one step. */
  const record = useCallback((key = "") => {
    const now = Date.now();
    const { key: lastKey, at } = lastStep.current;
    lastStep.current = { key, at: now };
    if (key && key === lastKey && now - at < 1500) return;
    past.current = [...past.current.slice(-99), latest.current];
    future.current = [];
    redraw();
  }, []);

  const step = useCallback(
    (from: typeof past, to: typeof past) => {
      const snapshot = from.current.at(-1);
      if (!snapshot) return;
      from.current = from.current.slice(0, -1);
      to.current = [...to.current, latest.current];
      lastStep.current = { key: "", at: 0 };
      setNodes(snapshot.nodes);
      setEdges(snapshot.edges);
      redraw();
    },
    [setNodes, setEdges],
  );
  const undo = useCallback(() => step(past, future), [step]);
  const redo = useCallback(() => step(future, past), [step]);
  /** Brings back deleted nodes and edges, keeping any change made since. */
  const restore = (gone: Snapshot, deletion: Snapshot | undefined) => {
    if (deletion && past.current.at(-1) === deletion) return undo();
    const now = latest.current;
    const nodesBack = gone.nodes.filter((n) => !now.nodes.some((x) => x.id === n.id));
    if (!nodesBack.length) return;
    const all = [...now.nodes, ...nodesBack];
    const edgesBack = gone.edges.filter(
      (e) =>
        [e.source, e.target].every((id) => all.some((n) => n.id === id)) &&
        !now.edges.some((x) => x.source === e.source && x.target === e.target && x.sourceHandle === e.sourceHandle),
    );
    record();
    setNodes(all);
    setEdges([...now.edges, ...edgesBack]);
  };

  // ---- Loading and saving ----
  const load = useCallback(async () => {
    try {
      const r = await api<GraphResponse>("/api/graph");
      const ns = r.graph.nodes.map((n) => ({ ...n, data: { ...n.data } }) as AnyNode);
      const es = r.graph.edges.map((e) => decorate({ ...e, sourceHandle: e.sourceHandle ?? null }));
      setLoaded(r);
      setNodes(ns);
      setEdges(es);
      setSaved(JSON.stringify(toGraph(ns, es)));
      past.current = [];
      future.current = [];
      setError(undefined);
    } catch (e) {
      setError({ text: `Couldn't load the routing: ${describe(e)}` });
    }
  }, [setNodes, setEdges]);
  useEffect(() => void load(), [load]);

  const refreshTokens = useCallback(async () => {
    const r = await api<GraphResponse>("/api/graph");
    setLoaded((l) => (l ? { ...l, tokens: r.tokens } : r));
  }, []);

  async function save(): Promise<boolean> {
    if (!loaded || saving) return false;
    const graph = toGraph(nodes, edges);
    const kept = new Set(graph.nodes.map((n) => n.id));
    const revoked = loaded.graph.nodes.filter((n) => loaded.tokens[n.id] && !kept.has(n.id));
    if (
      revoked.length &&
      !(await ask({
        title: revoked.length === 1 ? `Remove the source "${revoked[0].data.name}"?` : `Remove ${revoked.length} sources?`,
        body: `${revoked.length === 1 ? "Its token stops" : "Their tokens stop"} working as soon as you save, so projects still sending with ${revoked.length === 1 ? "it" : "them"} get an error. This can't be undone.`,
        action: "Remove and save",
        danger: true,
      }))
    )
      return false;
    setSaving(true);
    setError(undefined);
    try {
      const r = await api<{ version: number }>("/api/graph", { method: "PUT", json: { version: loaded.version, graph } });
      // API keys are write-only once saved, so they don't stay in the page either.
      const sentKeys = new Map(graph.nodes.filter((n) => n.type === "agentmail").map((n) => [n.id, (n.data as { apiKey: string }).apiKey]));
      const forget = (ns: AnyNode[], always: boolean) =>
        ns.map((n) =>
          sentKeys.has(n.id) && (always || n.data.apiKey === sentKeys.get(n.id))
            ? { ...n, data: { ...n.data, apiKey: "", apiKeySet: true } }
            : n,
        );
      past.current = past.current.map((s) => ({ ...s, nodes: forget(s.nodes, true) }));
      future.current = future.current.map((s) => ({ ...s, nodes: forget(s.nodes, true) }));
      setNodes((ns) => forget(ns, false));
      const savedNodes = forget(graph.nodes as unknown as AnyNode[], true);
      setSaved(JSON.stringify(toGraph(savedNodes, graph.edges as Edge[])));
      setLoaded((l) => ({ tokens: l?.tokens ?? {}, version: r.version, graph: { ...graph, nodes: savedNodes as unknown as GraphNode[] } }));
      toast("Saved. New notifications are routed this way from now on.");
      refreshTokens().catch(() => {});
      return true;
    } catch (e) {
      if (e instanceof ApiError && e.status === 409)
        setError({ text: "The routing was changed in another tab or browser since you opened it, so your changes weren't saved.", conflict: true });
      else if (e instanceof ApiError && e.details.length)
        setError({ text: e.details.length === 1 ? "One thing to fix before this can be saved:" : `${e.details.length} things to fix before this can be saved:`, details: e.details });
      else setError({ text: `Couldn't save: ${describe(e)}` });
      return false;
    } finally {
      setSaving(false);
    }
  }

  async function discard() {
    const yes = await ask({
      title: "Discard your changes?",
      body: "The routing goes back to how it was last saved.",
      action: "Discard changes",
      danger: true,
    });
    if (yes) await load();
  }

  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  const saveNow = useRef(save);
  saveNow.current = save;
  useEffect(() => {
    if (!active) return;
    const key = (e: KeyboardEvent) => {
      if (document.querySelector("dialog[open]")) return;
      const mod = e.metaKey || e.ctrlKey;
      const letter = e.key.toLowerCase();
      if (mod && letter === "s") {
        e.preventDefault();
        if (dirty) saveNow.current();
      } else if (mod && !isEditable(e.target) && (letter === "z" || letter === "y")) {
        e.preventDefault();
        if (letter === "y" || e.shiftKey) redo();
        else undo();
      } else if (e.key === "Escape") {
        setNodes(deselect);
        setEdges(deselect);
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [active, dirty, undo, redo, setNodes, setEdges]);

  // ---- What's in view ----
  /** Shows the whole graph, or on a phone its start at a size that can be read. */
  const showGraph = useCallback(
    (duration = 0) => {
      const box = canvas.current?.getBoundingClientRect();
      const all = flow.getNodes();
      if (!box || !all.length) return;
      const bounds = flow.getNodesBounds(all);
      const margin = 20;
      const fits = Math.min((box.width - 2 * margin) / bounds.width, (box.height - 2 * margin) / bounds.height);
      if (box.width >= NARROW || fits >= READABLE_ZOOM) {
        flow.fitView({ ...fitOptions, duration });
        return;
      }
      const zoom = READABLE_ZOOM;
      const place = (start: number, size: number, room: number) =>
        size * zoom <= room - 2 * margin ? (room - size * zoom) / 2 - start * zoom : margin - start * zoom;
      flow.setViewport({ zoom, x: place(bounds.x, bounds.width, box.width), y: place(bounds.y, bounds.height, box.height) }, { duration });
    },
    [flow],
  );
  const measured = useNodesInitialized();
  const shown = useRef(false);
  useEffect(() => {
    if (!measured || shown.current) return;
    shown.current = true;
    showGraph();
  }, [measured, showGraph]);

  // ---- Emails sent today ----
  const [usage, setUsage] = useState<EmailUsage>();
  const countsEmails = loaded?.graph.nodes.some((n) => n.type === "agentmail") ?? false;
  const version = loaded?.version;
  useEffect(() => {
    if (!active || !countsEmails) return;
    let stopped = false;
    let pending: ReturnType<typeof setTimeout> | undefined;
    let newDay: ReturnType<typeof setTimeout> | undefined;
    const refresh = () =>
      api<EmailUsage>("/api/email-usage")
        .then((u) => {
          if (stopped) return;
          setUsage(u);
          clearTimeout(newDay);
          newDay = setTimeout(refresh, Math.max(0, u.resetsAt - Date.now()) + 1000);
        })
        .catch(() => {});
    refresh();
    // Events come in bursts; also refresh whenever the connection is back, for what was missed.
    const soon = () => {
      pending ??= setTimeout(() => {
        pending = undefined;
        refresh();
      }, 500);
    };
    const stop = subscribe(
      (e) => e.kind === "usage" && soon(),
      (up) => up && soon(),
    );
    return () => {
      stopped = true;
      stop();
      clearTimeout(pending);
      clearTimeout(newDay);
    };
  }, [active, countsEmails, version]);

  // ---- Problems ----
  const problems = useMemo(
    () =>
      new Map(
        nodes
          .map((n) => [n.id, problemsOf(n, edges, Boolean(loaded?.tokens[n.id]))] as const)
          .filter(([, list]) => list.length > 0),
      ),
    [nodes, edges, loaded],
  );

  // ---- Changing the graph ----
  const select = useCallback(
    (id: string) => {
      setNodes((ns) => ns.map((n) => (Boolean(n.selected) === (n.id === id) ? n : { ...n, selected: n.id === id })));
      setEdges(deselect);
    },
    [setNodes, setEdges],
  );

  const connect = useCallback(
    (c: { source: string; target: string; sourceHandle: string | null }) => {
      const exists = latest.current.edges.some(
        (e) => e.source === c.source && e.target === c.target && (e.sourceHandle ?? null) === c.sourceHandle,
      );
      if (exists) return;
      record();
      setEdges((es) => addEdge(decorate({ ...c, id: newId("e") }), es));
    },
    [record, setEdges],
  );

  const typeOf = useCallback((id: string) => latest.current.nodes.find((n) => n.id === id)?.type as NodeType | undefined, []);

  const isValidConnection: IsValidConnection = useCallback(
    (c) => {
      const from = typeOf(c.source);
      const to = typeOf(c.target);
      return Boolean(from && to && c.source !== c.target && canConnect(from, c.sourceHandle ?? null, to));
    },
    [typeOf],
  );

  /** Let go anywhere on a node to connect to it, or over the canvas to pick a new node to connect. */
  const onConnectEnd: OnConnectEnd = (event, state) => {
    if (!state.fromHandle || !state.fromNode || state.isValid) return;
    const at = "changedTouches" in event ? event.changedTouches[0] : event;
    const under = document.elementFromPoint(at.clientX, at.clientY);
    const here = { node: state.fromNode.id, handle: state.fromHandle.id ?? null, dir: state.fromHandle.type };
    const other = under?.closest(".react-flow__node")?.getAttribute("data-id");
    if (other) {
      const otherType = typeOf(other);
      if (!otherType || other === here.node) return;
      const c =
        here.dir === "source"
          ? { source: here.node, sourceHandle: here.handle, target: other }
          : { source: other, sourceHandle: mainOutput(otherType), target: here.node };
      if (isValidConnection({ ...c, targetHandle: null } as Connection)) connect(c);
      else toast(`A ${kindOf(typeOf(c.source)!).label} node can't send to a ${kindOf(typeOf(c.target)!).label} node this way.`, { kind: "info" });
    } else if (under?.closest(".react-flow__pane")) {
      setLooseEnd({ at: { x: at.clientX, y: at.clientY }, ...here });
    }
  };

  /** A place for a new node: after the selected one, or else in the middle, clear of the others. */
  function freeSpot(): XYPosition {
    const width = (n: AnyNode) => n.measured?.width ?? 230;
    const height = (n: AnyNode) => n.measured?.height ?? 100;
    const after = nodes.find((n) => n.selected);
    const box = canvas.current!.getBoundingClientRect();
    const centre = flow.screenToFlowPosition({ x: box.left + box.width / 2, y: box.top + box.height / 2 });
    const p = after ? { x: after.position.x + width(after) + 90, y: after.position.y } : { x: centre.x - 115, y: centre.y - 50 };
    const taken = () =>
      nodes.some(
        (n) =>
          p.x < n.position.x + width(n) + 20 && p.x + 250 > n.position.x &&
          p.y < n.position.y + height(n) + 20 && p.y + 130 > n.position.y,
      );
    while (taken()) p.y += 30;
    return p;
  }

  function add(kind: Kind, position = freeSpot(), data: NodeData = kind.make()): string {
    const id = newId(kind.type);
    record();
    setNodes((ns) => [
      ...deselect(ns),
      { id, type: kind.type, position, data: data as unknown as Record<string, unknown>, selected: true },
    ]);
    setEdges(deselect);
    return id;
  }

  function addAtLooseEnd(kind: Kind) {
    if (!looseEnd) return;
    const p = flow.screenToFlowPosition(looseEnd.at);
    const forward = looseEnd.dir === "source";
    const id = add(kind, { x: forward ? p.x : p.x - 230, y: p.y - 30 });
    const c = forward
      ? { source: looseEnd.node, sourceHandle: looseEnd.handle, target: id }
      : { source: id, sourceHandle: mainOutput(kind.type), target: looseEnd.node };
    // Part of the same undo step as adding the node.
    setEdges((es) => addEdge(decorate({ ...c, id: newId("e") }), es));
    setLooseEnd(undefined);
  }

  function duplicate(node: AnyNode) {
    const data = structuredClone(node.data);
    data.name = `${data.name} copy`;
    // The saved key stays with the original: the server never sends it back to copy.
    if (node.type === "agentmail" && !data.apiKey) data.apiKeySet = false;
    add(kindOf(node.type as NodeType), { x: node.position.x + 30, y: node.position.y + (node.measured?.height ?? 100) + 30 }, data as unknown as NodeData);
  }

  function update(id: string, patch: Partial<AnyNode>, key?: string) {
    record(key);
    setNodes((ns) => ns.map((n) => (n.id === id ? { ...n, ...patch } : n)));
  }

  const chosen = nodes.filter((n) => n.selected);
  const selectedNode = chosen.length === 1 ? chosen[0] : undefined;
  const selectedId = selectedNode?.id;

  // The panel takes room from the canvas when it opens: keep the node it's about in view.
  useEffect(() => {
    if (!selectedId) return;
    const t = setTimeout(() => {
      const n = flow.getInternalNode(selectedId);
      const box = canvas.current?.getBoundingClientRect();
      if (!n || !box || dragging.current) return;
      const view = flow.getViewport();
      const margin = 32;
      const shift = (start: number, size: number, room: number) =>
        start < margin ? margin - start : start + size > room - margin ? Math.max(margin - start, room - margin - start - size) : 0;
      const dx = shift(n.position.x * view.zoom + view.x, (n.measured.width ?? 230) * view.zoom, box.width);
      const dy = shift(n.position.y * view.zoom + view.y, (n.measured.height ?? 100) * view.zoom, box.height);
      if (dx || dy) flow.setViewport({ ...view, x: view.x + dx, y: view.y + dy }, { duration: 200 });
    }, 60);
    return () => clearTimeout(t);
  }, [selectedId, flow]);

  return (
    <div className="flow-page">
      <Palette onAdd={(k) => add(k)} disabled={!loaded} />
      <div className="flow-main">
        <div className="toolbar">
          <IconButton icon="undo" label="Undo (Ctrl/⌘ Z)" disabled={!past.current.length} onClick={undo} />
          <IconButton icon="redo" label="Redo (Ctrl/⌘ Shift Z)" disabled={!future.current.length} onClick={redo} />
          <button
            type="button"
            className="ghost"
            disabled={nodes.length < 2}
            title="Tidy up: line the nodes up in columns"
            aria-label="Tidy up"
            onClick={() => {
              record();
              setNodes((ns) => tidy(ns, edges));
              setTimeout(() => showGraph(300), 50);
            }}
          >
            <Icon name="tidy" /> <span className="wide-only">Tidy up</span>
          </button>
          <ProblemList nodes={nodes} problems={problems} onSelect={select} />
          <div className="spacer" />
          {loaded && <span className={`save-state ${dirty ? "dirty" : ""}`}>{dirty ? "Unsaved changes" : "All changes saved"}</span>}
          {dirty && (
            <button type="button" className="ghost" disabled={saving} onClick={discard}>
              Discard
            </button>
          )}
          <button type="button" className="primary" disabled={!dirty || saving} title="Save (Ctrl/⌘ S)" onClick={save}>
            {saving ? "Saving…" : "Save"}
          </button>
        </div>
        {error && (
          <div className="banner">
            <Callout kind="error">
              {error.text}
              {error.details && (
                <ul>
                  {error.details.map((d, i) => (
                    <li key={i}>{d[0].toUpperCase() + d.slice(1)}</li>
                  ))}
                </ul>
              )}
              {(error.conflict || !loaded) && (
                <div className="callout-actions">
                  <button type="button" className="small" onClick={error.conflict ? discard : load}>
                    <Icon name="refresh" size={14} /> {error.conflict ? "Discard mine and load the newer one" : "Try again"}
                  </button>
                </div>
              )}
            </Callout>
            <IconButton icon="close" label="Dismiss" onClick={() => setError(undefined)} />
          </div>
        )}
        <EmailUsageContext value={usage}>
          <div className="flow-body">
            <div
              className="canvas"
              ref={canvas}
              onDragOver={(e) => {
                if (!e.dataTransfer.types.includes(DRAG_TYPE)) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = "copy";
              }}
              onDrop={(e) => {
                const type = e.dataTransfer.getData(DRAG_TYPE);
                if (!type || !loaded) return;
                e.preventDefault();
                const p = flow.screenToFlowPosition({ x: e.clientX, y: e.clientY });
                add(kindOf(type as NodeType), { x: p.x - 115, y: p.y - 30 });
              }}
            >
              <ProblemsContext value={problems}>
                <ReactFlow
                  nodes={nodes}
                  edges={edges}
                  nodeTypes={nodeTypes}
                  edgeTypes={edgeTypes}
                  onNodesChange={(changes) => {
                    if (!dragging.current && changes.getByType("position").length > 0) record("nudge");
                    onNodesChange(changes);
                  }}
                  onEdgesChange={onEdgesChange}
                  onNodeDragStart={() => {
                    dragging.current = true;
                    record();
                  }}
                  onNodeDragStop={() => (dragging.current = false)}
                  onSelectionDragStart={() => {
                    dragging.current = true;
                    record();
                  }}
                  onSelectionDragStop={() => (dragging.current = false)}
                  onBeforeDelete={async ({ nodes: gone, edges: goneEdges }) => {
                    record();
                    const deletion = past.current.at(-1);
                    if (gone.length)
                      toast(gone.length === 1 ? `Deleted "${gone[0].data.name}".` : `Deleted ${gone.length} nodes.`, {
                        kind: "info",
                        action: { label: "Undo", run: () => restore({ nodes: gone, edges: goneEdges }, deletion) },
                      });
                    return true;
                  }}
                  onConnect={(c) => connect({ source: c.source, target: c.target, sourceHandle: c.sourceHandle ?? null })}
                  onConnectEnd={onConnectEnd}
                  isValidConnection={isValidConnection}
                  connectionRadius={28}
                  selectNodesOnDrag={false}
                  deleteKeyCode={active ? ["Backspace", "Delete"] : null}
                  minZoom={0.2}
                  proOptions={{ hideAttribution: true }}
                >
                  <Background variant={BackgroundVariant.Dots} gap={20} size={1.2} color="var(--grid)" />
                  {nodes.length > 0 && <Controls showInteractive={false} fitViewOptions={fitOptions} />}
                  {nodes.length > 0 && !selectedNode && (
                    <MiniMap pannable zoomable nodeColor={(n) => `var(--kind-${n.type})`} maskColor="var(--minimap-mask)" />
                  )}
                </ReactFlow>
              </ProblemsContext>
              {loaded && nodes.length > 0 && <AddMenu onAdd={(k) => add(k)} />}
              {looseEnd && (
                <LooseEndMenu
                  end={looseEnd}
                  type={typeOf(looseEnd.node)!}
                  canvas={canvas.current!}
                  onPick={addAtLooseEnd}
                  onClose={() => setLooseEnd(undefined)}
                />
              )}
              {loaded && nodes.length === 0 && <GettingStarted onAdd={() => add(kindOf("source"))} />}
            </div>
            {selectedNode && (
              <Inspector
                key={selectedNode.id}
                id={selectedNode.id}
                type={selectedNode.type as NodeType}
                data={selectedNode.data as never}
                saved={loaded?.graph.nodes.some((n) => n.id === selectedNode.id) ?? false}
                token={loaded?.tokens[selectedNode.id]}
                problems={problems.get(selectedNode.id) ?? []}
                sourceNames={nodes.filter((n) => n.type === "source").map((n) => String(n.data.name))}
                onChange={(data) => update(selectedNode.id, { data: data as unknown as Record<string, unknown> }, `edit ${selectedNode.id}`)}
                onReplace={(type, data) => update(selectedNode.id, { type, data: data as unknown as Record<string, unknown> })}
                onDuplicate={() => duplicate(selectedNode)}
                onDelete={() => flow.deleteElements({ nodes: [{ id: selectedNode.id }] })}
                onClose={() => setNodes(deselect)}
                onSave={save}
                onTokenCreated={refreshTokens}
              />
            )}
          </div>
        </EmailUsageContext>
      </div>
    </div>
  );
}

/** Every kind of node, to click or drag onto the canvas. */
function Palette({ onAdd, disabled }: { onAdd: (kind: Kind) => void; disabled: boolean }) {
  return (
    <aside className="palette" aria-label="Add a node">
      {kindGroups.map((g) => (
        <section key={g.title}>
          <h3>{g.title}</h3>
          {g.kinds.map((k) => (
            <button
              key={k.type}
              type="button"
              className={`palette-item kind-${k.type}`}
              disabled={disabled}
              draggable={!disabled}
              title={`${k.label}: ${k.hint.toLowerCase()}. Click to add it, or drag it onto the canvas.`}
              onDragStart={(e) => {
                e.dataTransfer.setData(DRAG_TYPE, k.type);
                e.dataTransfer.effectAllowed = "copy";
              }}
              onClick={() => onAdd(k)}
            >
              <span className="kind-icon">
                <Icon name={k.icon} />
              </span>
              <span className="palette-label">{k.label}</span>
            </button>
          ))}
        </section>
      ))}
      <p className="palette-tip">Drag from a node's dot to connect it to another.</p>
    </aside>
  );
}

/** The palette as a button and a menu, for small and touch screens: icons alone don't say enough there. */
function AddMenu({ onAdd }: { onAdd: (kind: Kind) => void }) {
  const [open, setOpen] = useState(false);
  const ref = useDismiss(open, () => setOpen(false));
  return (
    <div className="add-menu" ref={ref}>
      {open && (
        <div className="menu">
          {kindGroups.map((g) => (
            <section key={g.title}>
              <h3>{g.title}</h3>
              {g.kinds.map((k) => (
                <button
                  key={k.type}
                  type="button"
                  className={`menu-item kind-${k.type}`}
                  onClick={() => {
                    setOpen(false);
                    onAdd(k);
                  }}
                >
                  <span className="kind-icon">
                    <Icon name={k.icon} size={14} />
                  </span>
                  <span>
                    {k.label}
                    <span className="menu-hint">{k.hint}</span>
                  </span>
                </button>
              ))}
            </section>
          ))}
        </div>
      )}
      <button type="button" className="primary" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <Icon name={open ? "close" : "plus"} /> {open ? "Close" : "Add"}
      </button>
    </div>
  );
}

/** What a connection can lead to, or come from, when it was let go over the empty canvas. */
function LooseEndMenu({ end, type, canvas, onPick, onClose }: {
  end: LooseEnd;
  type: NodeType;
  canvas: HTMLElement;
  onPick: (kind: Kind) => void;
  onClose: () => void;
}) {
  const ref = useDismiss(true, onClose);
  const box = canvas.getBoundingClientRect();
  const fits = (k: Kind) => (end.dir === "source" ? canConnect(type, end.handle, k.type) : canConnect(k.type, mainOutput(k.type), type));
  const groups = kindGroups.map((g) => ({ ...g, kinds: g.kinds.filter(fits) })).filter((g) => g.kinds.length > 0);
  const height = groups.reduce((h, g) => h + 30 + g.kinds.length * 36, 50);
  return (
    <div
      ref={ref}
      className="menu"
      style={{
        left: Math.max(8, Math.min(end.at.x - box.left, box.width - 268)),
        top: Math.max(8, Math.min(end.at.y - box.top, box.height - height)),
      }}
    >
      <div className="menu-title">{end.dir === "source" ? "Send on to a new…" : "Receive from a new…"}</div>
      {groups.map((g) => (
        <section key={g.title}>
          <h3>{g.title}</h3>
          {g.kinds.map((k) => (
            <button key={k.type} type="button" className={`menu-item kind-${k.type}`} onClick={() => onPick(k)}>
              <span className="kind-icon">
                <Icon name={k.icon} size={14} />
              </span>
              {k.label}
            </button>
          ))}
        </section>
      ))}
    </div>
  );
}

/** How many nodes still need something, and which. */
function ProblemList({ nodes, problems, onSelect }: {
  nodes: AnyNode[];
  problems: Map<string, Problem[]>;
  onSelect: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useDismiss(open, () => setOpen(false));
  if (!problems.size) return null;
  const errors = [...problems.values()].some((list) => list.some((p) => p.level === "error"));
  return (
    <div className="menu-anchor" ref={ref}>
      <button type="button" className={`ghost problems-button ${errors ? "error" : ""}`} aria-expanded={open} aria-label={`${problems.size} to finish`} onClick={() => setOpen((v) => !v)}>
        <Icon name={errors ? "warning" : "info"} /> <span>
          {problems.size}
          <span className="wide-only"> to finish</span>
        </span>
      </button>
      {open && (
        <div className="menu problems-menu">
          {nodes
            .filter((n) => problems.has(n.id))
            .map((n) => (
              <button
                key={n.id}
                type="button"
                className={`menu-item kind-${n.type}`}
                onClick={() => {
                  onSelect(n.id);
                  setOpen(false);
                }}
              >
                <span className="kind-icon">
                  <Icon name={kindOf(n.type as NodeType).icon} size={14} />
                </span>
                <span>
                  <strong>{String(n.data.name) || "Unnamed"}</strong>
                  {problems.get(n.id)!.map((p, i) => (
                    <span key={i} className={`problem-line ${p.level}`}>
                      {p.text}
                    </span>
                  ))}
                </span>
              </button>
            ))}
        </div>
      )}
    </div>
  );
}

function GettingStarted({ onAdd }: { onAdd: () => void }) {
  return (
    <div className="getting-started">
      <EmptyState icon="routing" title="Set up your first route">
        <ol>
          <li>
            <strong>Add a source</strong> for each project that sends notifications. It gets its own token.
          </li>
          <li>
            <strong>Add a target</strong> to deliver to, such as Discord, your phone or email.
          </li>
          <li>
            <strong>Connect them</strong> by dragging from the source's dot to the target.
          </li>
        </ol>
        <p className="muted">
          Put a filter in between to send only some notifications on, or a dedupe node to skip repeats.
        </p>
        <button type="button" className="primary" onClick={onAdd}>
          <Icon name="plus" /> Add a source
        </button>
      </EmptyState>
    </div>
  );
}
