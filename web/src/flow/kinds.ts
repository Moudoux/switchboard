// What each kind of node is called, looks like and is for: the add menu, the cards and the side
// panel all take it from here.

import type { NodeData, NodeType } from "../api";
import type { IconName } from "../ui";
import {
  newAgentMail,
  newApprise,
  newDedup,
  newDiscord,
  newFilter,
  newGroup,
  newMonitor,
  newNtfy,
  newSource,
  newWebhook,
} from "./presets";

export type Kind = {
  type: NodeType;
  label: string;
  icon: IconName;
  /** One line, for the add menu. */
  hint: string;
  make: () => NodeData;
};

export const kindGroups: { title: string; kinds: Kind[] }[] = [
  {
    title: "Receive",
    kinds: [{ type: "source", label: "Source", icon: "source", hint: "A project that sends notifications", make: newSource }],
  },
  {
    title: "Route",
    kinds: [
      { type: "filter", label: "Filter", icon: "filter", hint: "Split by priority, tags, text or data", make: newFilter },
      { type: "dedup", label: "Dedupe", icon: "dedup", hint: "Let repeats through only once in a while", make: newDedup },
      { type: "group", label: "Group", icon: "group", hint: "Send to several targets at once", make: newGroup },
    ],
  },
  {
    title: "Deliver to",
    kinds: [
      { type: "discord", label: "Discord", icon: "chat", hint: "A message in a Discord channel", make: newDiscord },
      { type: "ntfy", label: "ntfy", icon: "phone", hint: "A push notification on your phone", make: newNtfy },
      { type: "agentmail", label: "Email", icon: "mail", hint: "An email to any address, through AgentMail", make: newAgentMail },
      { type: "claude-monitor", label: "Claude Monitor", icon: "screen", hint: "The Claude Monitor's screen", make: newMonitor },
      { type: "apprise", label: "Apprise", icon: "broadcast", hint: "Telegram, Pushover and 100+ more services", make: newApprise },
      { type: "http", label: "Webhook", icon: "webhook", hint: "Any HTTP request, built from templates", make: newWebhook },
    ],
  },
];

const byType = Object.fromEntries(kindGroups.flatMap((g) => g.kinds).map((k) => [k.type, k])) as Record<NodeType, Kind>;
export const kindOf = (type: NodeType): Kind => byType[type];
