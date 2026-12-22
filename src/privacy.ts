import type { BlockDirection, Client, Config, Notice } from "./types.ts";

export function blockText(direction: BlockDirection): string {
  return { basic: "疑似被墙", forward: "疑似正向墙", reverse: "疑似反向墙", both: "疑似双向墙" }[direction];
}

// Readers and monitored routes are in mainland China; the host may run in any time zone.
export function beijingTime(at: number): string {
  return `${new Date(at + 8 * 3600000).toISOString().slice(0, 19).replace("T", " ")}（北京时间）`;
}

export function maskAddress(ip: string, enabled: boolean): string {
  if (!ip) return "未登记";
  if (!enabled) return ip;
  if (/^(\d{1,3}\.){3}\d{1,3}$/.test(ip)) return ip.split(".").slice(0, 2).join(".") + ".*.*";
  if (ip.includes(":")) {
    const parts = ip.replace(/^\[|\]$/g, "").split("::");
    const left = parts[0] ? parts[0].split(":") : [];
    const right = parts[1] ? parts[1].split(":") : [];
    const full = parts.length === 2 ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right] : left;
    return full.slice(0, 4).join(":") + ":*:*:*:*";
  }
  return "[已隐藏]";
}

export function safeClient(client: Client, mask: boolean): Client {
  let name = client.name;
  let group = client.group;
  if (mask) {
    for (const ip of [client.ipv4, client.ipv6].filter(Boolean)) {
      name = name.split(ip).join(maskAddress(ip, true));
      group = group.split(ip).join(maskAddress(ip, true));
    }
  }
  return { uuid: client.uuid, name, group, ipv4: maskAddress(client.ipv4, mask), ipv6: client.ipv6 ? maskAddress(client.ipv6, mask) : "" };
}

export function notificationEvent(event: Notice, client: Client, config: Config) {
  const safe = safeClient(client, config.maskIp);
  const blocked = event.type === "blocked";
  const direction = event.direction ?? (event.reverseTotal ? "both" : "basic");
  const changed = blocked && event.previousDirection && event.previousDirection !== direction;
  const lines = [
    `服务器：${safe.name}`,
    `IP：${client.ipv4 ? safe.ipv4 : safe.ipv6 || "未登记"}`,
    `被墙状态：${blocked ? blockText(direction) : "已解除"}`,
    ...(changed ? [`状态变化：${blockText(event.previousDirection!)} → ${blockText(direction)}`] : []),
    ...(!blocked && direction !== "basic" ? [`原被墙状态：${blockText(direction)}`] : []),
    `反向（受检服务器到大陆目标）：${event.mainland}/3 可达`,
    `非大陆对照（受检服务器到非大陆目标）：${event.overseas}/2 可达`,
    ...(event.reverseTotal ? [`正向（大陆探针到受检服务器）：${event.reverse}/${event.reverseTotal} 可达（正向检测）`] : []),
    ...(!blocked ? [`异常持续：${Math.max(0, Math.round((event.at - event.since) / 60000))} 分钟`] : []),
    `检测时间：${beijingTime(event.at)}`,
  ];
  return {
    event: changed ? "服务器被墙方向变化" : blocked ? "服务器疑似被墙" : "服务器解除被墙状态",
    clients: [], time: new Date(event.at).toISOString(), message: lines.join("\n"), emoji: "",
  };
}

const GROUP_LINES = 20;
// One message for servers that changed state together. Chat channels limit message length.
export function groupNotificationEvent(events: Notice[], clients: Client[], config: Config, targetOutage: boolean) {
  const blocked = events[0].type === "blocked";
  const at = Math.max(...events.map(event => event.at));
  const lines = events.slice(0, GROUP_LINES).map(event => {
    const client = clients.find(c => c.uuid === event.client)!;
    const safe = safeClient(client, config.maskIp);
    const direction = event.direction ?? (event.reverseTotal ? "both" : "basic");
    const changed = blocked && event.previousDirection && event.previousDirection !== direction;
    const state = blocked ? `${changed ? `${blockText(event.previousDirection!)} → ` : ""}${blockText(direction)}` : `已解除，异常持续 ${Math.max(0, Math.round((event.at - event.since) / 60000))} 分钟`;
    return `${safe.name}（${client.ipv4 ? safe.ipv4 : safe.ipv6 || "未登记 IP"}）：${state}`;
  });
  return {
    event: blocked ? "多台服务器疑似被墙" : "多台服务器解除被墙状态",
    clients: [], time: new Date(at).toISOString(), emoji: "",
    message: [
      `服务器数量：${events.length} 台（共检测 ${config.clients.length} 台）`,
      ...(blocked && targetOutage ? ["可能原因：大陆目标或其线路故障，多数受检服务器同时不通"] : []),
      ...lines,
      ...(events.length > GROUP_LINES ? [`其余 ${events.length - GROUP_LINES} 台见被墙检测总览`] : []),
      `检测时间：${beijingTime(at)}`,
    ].join("\n"),
  };
}
