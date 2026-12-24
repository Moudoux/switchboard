// What still needs doing on a node, shown on its card and in its panel while editing. The server
// checks the graph again on saving and has the last word; this only covers what's easily missed.

import type { Edge, Node } from "@xyflow/react";
import {
  dailyLimitOf,
  isTarget,
  type AgentMailData,
  type AppriseData,
  type DiscordData,
  type FilterData,
  type HttpData,
  type MonitorData,
  type NodeType,
  type NtfyData,
  type SourceData,
  type TargetData,
} from "../api";
import { fieldName, needsValue, valueText } from "./conditions";

/** `error`: the server refuses to save it. `hint`: it saves, but probably isn't finished. */
export type Problem = { level: "error" | "hint"; text: string };

const isUrl = (s: string) => {
  try {
    return /^https?:$/.test(new URL(s.trim()).protocol);
  } catch {
    return false;
  }
};
const isEmail = (s: string) => /^[^\s@<>,;]+@[^\s@<>,;]+$/.test(s.trim());

export function problemsOf(node: Node, edges: Edge[], hasToken: boolean): Problem[] {
  const out: Problem[] = [];
  const error = (text: string) => out.push({ level: "error", text });
  const hint = (text: string) => out.push({ level: "hint", text });
  const type = node.type as NodeType;
  const data = node.data;

  if (!String(data.name ?? "").trim()) error("Give it a name.");
  switch (type) {
    case "source": {
      const icon = (data as SourceData).icon?.trim();
      if (icon && !isUrl(icon)) error("The icon has to be a web address, starting with https:// or http://.");
      if (!hasToken) hint("Make a token, so a project can send to this source.");
      break;
    }
    case "filter":
      for (const c of (data as FilterData).conditions) {
        if (!c.field || c.field === "data.") error("Fill in which data field a condition looks at.");
        else if (["gt", "gte", "lt", "lte"].includes(c.op)) {
          if (typeof c.value !== "number") error(`Fill in a number for the ${fieldName(c.field)} condition.`);
        } else if (needsValue(c.op) && valueText(c.value).trim() === "") hint(`The ${fieldName(c.field)} condition has no value to compare with.`);
      }
      break;
    case "dedup":
      if (!String(data.key ?? "").trim()) error("Fill in the key template.");
      break;
    case "discord":
      if (!isUrl((data as DiscordData).webhookUrl)) error("Paste the channel's webhook URL.");
      if (/discord|clyde/i.test((data as DiscordData).username)) error('Discord refuses names with "discord" or "clyde" in them. Change what it posts as.');
      if ([...(data as DiscordData).username.trim()].length > 80) error("Discord takes a name of at most 80 characters.");
      break;
    case "ntfy": {
      const d = data as NtfyData;
      if (!isUrl(d.server)) error("Fill in the ntfy server's address, starting with https:// or http://.");
      if (!/^[-\w]{1,64}$/.test(d.topic.trim())) error("The topic needs 1–64 letters, digits, _ or -.");
      break;
    }
    case "agentmail": {
      const d = data as AgentMailData;
      const to = d.to.filter((a) => a.trim());
      if (!to.length) error("Add an address to send to.");
      for (const a of to.filter((x) => !isEmail(x))) error(`"${a.trim()}" isn't an email address.`);
      if (!isEmail(d.inbox)) error("Fill in the AgentMail inbox it's sent from.");
      if (!d.apiKeySet && !d.apiKey.trim()) error("Paste an AgentMail API key.");
      if (to.length > (dailyLimitOf(d) ?? Infinity)) error("The daily limit is too low for one email to every address.");
      break;
    }
    case "claude-monitor":
      if (!isUrl((data as MonitorData).url)) error("Fill in the board's address, such as http://192.168.1.51.");
      break;
    case "apprise": {
      const d = data as AppriseData;
      if (!isUrl(d.url)) error("Fill in the Apprise API server's address.");
      if (!d.key.trim() && !d.urls.some((u) => u.trim()))
        error(d.urls.length ? "Add an Apprise URL, or use a saved configuration." : "Fill in the configuration's key.");
      else if (d.key.trim() && !/^[-\w]{1,128}$/.test(d.key.trim())) error("A configuration key is 1–128 letters, digits, _ or -.");
      break;
    }
    case "http": {
      const url = (data as HttpData).url.trim();
      if (!url || /^https?:\/\/$/.test(url)) error("Fill in the URL to send to.");
      break;
    }
  }
  if (type === "http" || type === "apprise") {
    if ((data as HttpData | AppriseData).headers.some((h) => !h.name.trim())) error("Give each header a name, or remove it.");
  }
  if (isTarget(type)) {
    const quiet = (data as TargetData).quietHours;
    if (quiet?.enabled && !quiet.days.length) error("Pick at least one day for the quiet hours.");
    if (quiet?.enabled && (!quiet.start || !quiet.end)) error("Fill in when the quiet hours start and end.");
  }
  if (type !== "source" && !edges.some((e) => e.target === node.id))
    hint(isTarget(type) ? "Nothing is connected to it, so it gets no notifications." : "Nothing is connected to its input.");
  if (!isTarget(type) && !edges.some((e) => e.source === node.id))
    hint(type === "source" ? "Not connected yet, so its notifications are stored but not delivered." : "Its output isn't connected to anything.");
  return out;
}
