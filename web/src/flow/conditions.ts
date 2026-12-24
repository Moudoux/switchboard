import { priorityNames, type Condition, type Op } from "../api";

export const fields = [
  { value: "title", label: "Title" },
  { value: "body", label: "Body" },
  { value: "priority", label: "Priority" },
  { value: "tags", label: "Tags" },
  { value: "source", label: "Source" },
  { value: "url", label: "Link" },
  { value: "icon", label: "Icon" },
];

const ops: Record<Op, { label: string; symbol: string }> = {
  eq: { label: "is", symbol: "=" },
  ne: { label: "is not", symbol: "≠" },
  contains: { label: "contains", symbol: "contains" },
  not_contains: { label: "doesn't contain", symbol: "doesn't contain" },
  matches: { label: "matches regex", symbol: "matches" },
  gte: { label: "is at least", symbol: "≥" },
  gt: { label: "is more than", symbol: ">" },
  lte: { label: "is at most", symbol: "≤" },
  lt: { label: "is less than", symbol: "<" },
  exists: { label: "is set", symbol: "is set" },
  not_exists: { label: "isn't set", symbol: "isn't set" },
};

const text: Op[] = ["contains", "not_contains", "eq", "ne", "matches", "exists", "not_exists"];
const numeric: Op[] = ["gte", "lte", "eq", "ne", "gt", "lt"];

function usefulOps(field: string): Op[] {
  if (field === "priority") return numeric;
  if (field === "tags") return ["contains", "not_contains"];
  return field.startsWith("data.") ? (Object.keys(ops) as Op[]) : text;
}

const tagLabels: Partial<Record<Op, string>> = { contains: "include", not_contains: "don't include" };

/** The comparisons that make sense for a field, always with the one it has now. */
export function opsFor({ field, op }: Condition): { op: Op; label: string }[] {
  const useful = usefulOps(field);
  return (useful.includes(op) ? useful : [...useful, op]).map((o) => ({
    op: o,
    label: (field === "tags" && tagLabels[o]) || ops[o].label,
  }));
}

export const needsValue = (op: Op) => op !== "exists" && op !== "not_exists";

/** The condition for a newly picked field, keeping the comparison and value when they still fit. */
export function withField(c: Condition, field: string): Condition {
  if (field === "priority") return { field, op: "gte", value: 4 };
  const useful = usefulOps(field);
  return c.field !== "priority" && useful.includes(c.op) ? { ...c, field } : { field, op: useful[0], value: "" };
}

/** What the value box holds, turned into the JSON value the server compares with. */
export function parseValue(value: string, op: Op): unknown {
  if (["gt", "gte", "lt", "lte"].includes(op)) {
    const n = Number(value);
    return Number.isFinite(n) && value.trim() !== "" ? n : value;
  }
  return value;
}

export function valueText(value: unknown): string {
  if (value === null || value === undefined) return "";
  return typeof value === "string" ? value : JSON.stringify(value);
}

/** What a condition looks at, in the words of the side panel. */
export const fieldName = (field: string) => (field.startsWith("data.") ? field.slice(5) : field === "url" ? "link" : field) || "…";

/** A condition in a few words, for the card on the canvas. */
export function conditionText(c: Condition): string {
  const name = fieldName(c.field);
  const symbol = (c.field === "tags" && tagLabels[c.op]) || ops[c.op].symbol;
  if (!needsValue(c.op)) return `${name} ${symbol}`;
  const value = valueText(c.value);
  if (c.field === "priority") return `priority ${ops[c.op].symbol} ${value}${priorityNames[Number(value)] ? ` (${priorityNames[Number(value)].toLowerCase()})` : ""}`;
  return `${name} ${symbol} ${value || "…"}`;
}
