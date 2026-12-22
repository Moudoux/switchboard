// "Tidy up": nodes in columns from left to right, each after everything that leads to it.

import type { Edge, Node, XYPosition } from "@xyflow/react";

const COLUMN_GAP = 90;
const ROW_GAP = 36;

export function tidy<N extends Node>(nodes: N[], edges: Edge[]): N[] {
  const outputs = new Map(nodes.map((n) => [n.id, edges.filter((e) => e.source === n.id).map((e) => e.target)]));
  const column = new Map<string, number>(nodes.map((n) => [n.id, 0]));

  // The longest way to each node, not following an edge back into the path it's on: filters and
  // fallbacks can go in circles.
  const order: string[] = [];
  const back = new Set<string>();
  const seen = new Map<string, "open" | "done">();
  const visit = (id: string) => {
    seen.set(id, "open");
    for (const next of outputs.get(id) ?? []) {
      if (seen.get(next) === "open") back.add(`${id}>${next}`);
      else if (!seen.has(next)) visit(next);
    }
    seen.set(id, "done");
    order.unshift(id);
  };
  const hasInput = new Set(edges.map((e) => e.target));
  for (const n of [...nodes.filter((x) => !hasInput.has(x.id)), ...nodes]) if (!seen.has(n.id)) visit(n.id);
  for (const id of order)
    for (const next of outputs.get(id) ?? [])
      if (!back.has(`${id}>${next}`)) column.set(next, Math.max(column.get(next)!, column.get(id)! + 1));

  const size = (n: N) => ({ w: n.measured?.width ?? 230, h: n.measured?.height ?? 90 });
  const placed = new Map<string, XYPosition>();
  const middle = new Map<string, number>();
  let x = 0;
  for (let c = 0; c <= Math.max(0, ...column.values()); c++) {
    const inColumn = nodes.filter((n) => column.get(n.id) === c);
    if (!inColumn.length) continue;
    // Next to the middle of what leads to it, or below it for a fallback, which leaves from the
    // bottom. Without any, where it was.
    const wanted = new Map(
      inColumn.map((n) => {
        const from = edges
          .filter((e) => e.target === n.id && middle.has(e.source))
          .map((e) => middle.get(e.source)! + (e.sourceHandle === "fallback" ? 130 : 0));
        return [n.id, from.length ? from.reduce((a, b) => a + b, 0) / from.length : n.position.y + size(n).h / 2];
      }),
    );
    inColumn.sort((a, b) => wanted.get(a.id)! - wanted.get(b.id)! || a.position.y - b.position.y);
    const total = inColumn.reduce((sum, n) => sum + size(n).h, 0) + ROW_GAP * (inColumn.length - 1);
    const centre = inColumn.reduce((sum, n) => sum + wanted.get(n.id)!, 0) / inColumn.length;
    let y = centre - total / 2;
    for (const n of inColumn) {
      placed.set(n.id, { x, y: Math.round(y) });
      middle.set(n.id, y + size(n).h / 2);
      y += size(n).h + ROW_GAP;
    }
    x += Math.max(...inColumn.map((n) => size(n).w)) + COLUMN_GAP;
  }
  return nodes.map((n) => ({ ...n, position: placed.get(n.id) ?? n.position }));
}
