import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { createInterface } from "node:readline/promises";
import { ChatwootAdmin, ChatwootError } from "../channels/chatwoot.js";
import type { Tenant } from "../core/tenants.js";

const local = new BlockList();
for (const [ip, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.168.0.0", 16]] as const) local.addSubnet(ip, bits);
local.addSubnet("::", 127, "ipv6");
local.addSubnet("fc00::", 7, "ipv6");
local.addSubnet("fe80::", 10, "ipv6");

export function serverUrl(input: string, option: string) {
  const url = URL.parse(input);
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    const value = /[@?#]/.test(input) ? "" : ` "${input}"`;
    throw new Error(`Invalid ${option}${value}. Use an HTTP(S) server URL without credentials, query or fragment, e.g. https://bot.example.com.`);
  }
  return url.toString().replace(/\/+$/, "");
}

export async function checkPublicUrl(input: string, allowLocal: boolean) {
  const base = serverUrl(input, "PUBLIC_URL or --base-url");
  if (allowLocal) return base;
  const host = new URL(base).hostname.replace(/^\[|\]$|\.$/g, "");
  const addresses = isIP(host) ? [{ address: host }] : await lookup(host, { all: true }).catch(() => []);
  if ((!isIP(host) && !host.includes(".")) || /\.(localhost|local|internal)$/.test(host)
    || addresses.some(({ address }) => local.check(address, isIP(address) === 6 ? "ipv6" : "ipv4"))) {
    throw new Error(`${base} is local or private. Set PUBLIC_URL or --base-url to your public Replyline URL. Use --allow-local only if Chatwoot can reach it.`);
  }
  return base;
}

export async function chooseInboxes(admin: ChatwootAdmin, selection: string | undefined, json: boolean) {
  const inboxes = await admin.inboxes();
  if (!inboxes.length) throw new Error("This Chatwoot account has no inboxes. Add an inbox first or check --account.");
  const available = inboxes.map((i) => `${i.id} (${i.name})`).join(", ");
  if (selection === undefined && process.stdin.isTTY && !json) {
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    try { selection = await rl.question(`Inboxes: ${available}\nEnter inbox IDs separated by commas, or all: `); }
    finally { rl.close(); }
  }
  const all = selection?.trim() === "all";
  const wanted = all ? inboxes.map((i) => i.id) : [...new Set(selection?.split(",").map((x) => Number(x.trim())))];
  if (!wanted.length || wanted.some((id) => !inboxes.some((i) => i.id === id))) {
    throw new Error(`Available inboxes: ${available}. Choose with --inboxes ${inboxes[0].id} (comma-separated IDs) or --inboxes all.`);
  }
  return { inboxes, wanted, all };
}

export const statusHelp = "Uses the stored bot token first. Chatwoot normally restricts inbox lists and bot assignments to users. If access is denied, set CHATWOOT_API_TOKEN to an administrator's profile token or pipe it on stdin.";

export async function botInboxes(t: Tenant) {
  if (!t.chatwoot_url || !t.chatwoot_account_id || !t.chatwoot_bot_token) throw new Error("Missing Chatwoot URL, account or bot token.");
  const client = new ChatwootAdmin(serverUrl(t.chatwoot_url, "Chatwoot URL"), t.chatwoot_account_id, t.chatwoot_bot_token);
  try {
    return { client, inboxes: await client.inboxes() };
  } catch (e) {
    // Chatwoot checks token validity before rejecting bots on account administration endpoints.
    if (e instanceof ChatwootError && [401, 403].includes(e.status) && e.message.includes("not authorized for bots")) return null;
    throw e;
  }
}

export async function inboxStatus(t: Tenant, adminToken: () => Promise<string>) {
  const read = (client: ChatwootAdmin, inboxes: Awaited<ReturnType<ChatwootAdmin["inboxes"]>>) =>
    Promise.all(inboxes.map(async (i) => ({ id: i.id, name: i.name, channel: i.channel_type, bot: (await client.inboxBot(i.id))?.name ?? null })));
  try {
    if (t.chatwoot_bot_token) {
      const result = await botInboxes(t);
      if (result) return await read(result.client, result.inboxes);
    }
  } catch (e) {
    if (!(e instanceof ChatwootError) || ![401, 403].includes(e.status)) throw e;
  }
  const token = await adminToken().catch(() => { throw new Error(statusHelp); });
  const admin = new ChatwootAdmin(t.chatwoot_url!, t.chatwoot_account_id!, token);
  return read(admin, await admin.inboxes());
}
