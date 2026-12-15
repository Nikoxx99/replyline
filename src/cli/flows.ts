// CLI: menu flows, the Chatwoot connection, the HTTP API key and a full conversation simulator.
// Every command that prints data takes --json, so people and AI assistants can drive Replyline alike.
import type { Command } from "commander";
import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import {
  checkFlow, deleteFlow, flowJsonSchema, getFlow, listFlows, saveFlow, setFlowActive, stepFlow,
  type Flow, type FlowStep, type Session,
} from "../core/flows.js";
import { getTool, listTools, runTool } from "../core/tools.js";
import { classifyOption } from "../core/agent.js";
import { getTenant, updateSettings, updateTenant, type Tenant } from "../core/tenants.js";
import { handleApiMessage } from "../channels/api.js";
import { ChatwootAdmin } from "../channels/chatwoot.js";

export type CliHelpers = {
  tenant: () => Promise<Tenant>;
  run: (fn: (...args: any[]) => Promise<void>) => (...args: any[]) => Promise<void>;
  print: (json: boolean, data: unknown, human: () => void) => void;
  baseUrl: (o: { baseUrl?: string }) => string;
  confirm: (q: string) => Promise<boolean>;
};

const collect = (v: string, prev: string[] = []) => [...prev, v];

function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (e: any) {
    throw new Error(`${file} is not valid JSON: ${e.message}`);
  }
}

function describeStep(step: FlowStep, i: number) {
  const lines: string[] = [];
  for (const o of step.outputs) {
    lines.push(`bot> ${o.text.replace(/\n/g, "\n     ")}`);
    if (o.items) lines.push(`     [buttons: ${o.items.map((x) => x.title).join(" | ")}]`);
  }
  for (const e of step.effects) lines.push(`     (${e.type}: ${JSON.stringify({ ...e, type: undefined })})`);
  const n = step.next;
  if (n.kind === "handoff") lines.push(`     → hand off to a person (${n.category}): ${n.reason}\n     note: ${n.note.replace(/\n/g, "; ")}`);
  if (n.kind === "agent") lines.push(n.question ? `     → the AI agent answers: "${n.question}"` : "     → the AI agent takes over from here");
  if (n.kind === "end") lines.push("     → end of flow");
  lines.push(`     nodes: ${step.trace.join(" → ")}${i >= 0 ? "" : ""}`);
  return lines.join("\n");
}

export function registerFlowCommands(program: Command, h: CliHelpers) {
  const fl = program.command("flow").description("menu flows: deterministic chatbots (\"1. Orders, 2. Sales...\") that work with or without the AI agent");

  fl.command("schema").description("prints the JSON Schema of a flow (for editors and AI assistants)")
    .option("-o, --out <file>", "write it to a file")
    .action(h.run(async (o) => {
      const schema = JSON.stringify(flowJsonSchema(), null, 2);
      if (o.out) {
        writeFileSync(o.out, `${schema}\n`);
        console.log(`Schema written to ${o.out}.`);
      } else console.log(schema);
    }));

  fl.command("validate <file>").description("checks a flow file: shape, links, unreachable nodes, button limits and tools")
    .option("--offline", "do not check tool names against the tenant")
    .option("--json")
    .action(h.run(async (file, o) => {
      const tools = o.offline ? undefined : (await listTools((await h.tenant()).id)).map((t) => t.name);
      const r = checkFlow(readJson(file), { tools });
      h.print(o.json, { valid: r.errors.length === 0, errors: r.errors, warnings: r.warnings }, () => {
        for (const e of r.errors) console.log(`error    ${e}`);
        for (const w of r.warnings) console.log(`warning  ${w}`);
        console.log(r.errors.length ? `${file} is not valid.` : `${file} is valid.`);
      });
      if (r.errors.length) process.exitCode = 1;
    }));

  fl.command("import <files...>").description("creates or replaces flows from JSON files (see examples/flows)")
    .option("--entry", "also make it the tenant's entry flow (the first thing new conversations see)")
    .option("--json")
    .action(h.run(async (files: string[], o) => {
      const t = await h.tenant();
      const tools = (await listTools(t.id)).map((x) => x.name);
      const out: { flow: string; version: number; warnings: string[] }[] = [];
      for (const file of files) {
        const r = checkFlow(readJson(file), { tools });
        if (!r.flow) throw new Error(`${file}:\n  ${r.errors.join("\n  ")}`);
        const saved = await saveFlow(t.id, r.flow);
        out.push({ flow: saved.flow_id, version: saved.version, warnings: r.warnings });
      }
      if (o.entry) await updateSettings(t.slug, { entry_flow: out.at(-1)!.flow });
      h.print(o.json, out, () => {
        for (const x of out) {
          console.log(`${x.flow}  version ${x.version}`);
          for (const w of x.warnings) console.log(`  warning  ${w}`);
        }
        if (o.entry) console.log(`New conversations start with "${out.at(-1)!.flow}".`);
      });
    }));

  fl.command("list").alias("ls").option("--json").action(h.run(async (o) => {
    const t = await h.tenant();
    const rows = await listFlows(t.id);
    const entry = t.settings?.entry_flow;
    h.print(o.json, rows.map((r) => ({ id: r.flow_id, name: r.definition.name, active: r.active, version: r.version, entry: r.flow_id === entry, nodes: Object.keys(r.definition.nodes).length })), () => {
      if (!rows.length) return console.log("No flows yet. Start from examples/flows/support.json: replyline flow import <file> --entry");
      for (const r of rows) {
        console.log(`${r.flow_id.padEnd(20)} v${r.version}  ${Object.keys(r.definition.nodes).length} nodes${r.flow_id === entry ? "  [entry]" : ""}${r.active ? "" : "  [disabled]"}  ${r.definition.name ?? ""}`);
      }
    });
  }));

  fl.command("show <id>").description("prints the flow as JSON (edit it and import it again)")
    .option("-o, --out <file>", "write it to a file")
    .action(h.run(async (id, o) => {
      const f = await getFlow((await h.tenant()).id, id);
      const json = JSON.stringify(f.definition, null, 2);
      if (o.out) {
        writeFileSync(o.out, `${json}\n`);
        console.log(`Saved to ${o.out}.`);
      } else console.log(json);
    }));

  for (const [verb, active] of [["enable", true], ["disable", false]] as const) {
    fl.command(`${verb} <id>`).action(h.run(async (id) => {
      await setFlowActive((await h.tenant()).id, id, active);
      console.log(`${id} ${active ? "enabled" : "disabled"}.`);
    }));
  }

  fl.command("entry [id]").description("sets the flow new conversations start with; without an id, turns it off (the AI agent answers)")
    .action(h.run(async (id?: string) => {
      const t = await h.tenant();
      if (id) await getFlow(t.id, id);
      await updateSettings(t.slug, { entry_flow: id ?? null });
      console.log(id ? `New conversations start with "${id}".` : "No entry flow: the AI agent answers new conversations.");
    }));

  fl.command("rm <id>").option("-y, --yes", "do not ask").action(h.run(async (id, o) => {
    const t = await h.tenant();
    await getFlow(t.id, id);
    if (!o.yes && !(await h.confirm(`Delete the flow ${id}?`))) return console.log("Cancelled.");
    await deleteFlow(t.id, id);
    if (t.settings?.entry_flow === id) await updateSettings(t.slug, { entry_flow: null });
    console.log(`Deleted ${id}.`);
  }));

  fl.command("test <idOrFile>").description("walks through a flow in the terminal; with --say it runs without asking (scripts, CI, AI)")
    .option("--say <message>", "a customer message. Repeatable; the first one opens the conversation", collect)
    .option("--buttons", "simulate a channel with buttons (WhatsApp, web widget)")
    .option("--live-tools", "call the tenant's real tools (by default they return a stub)")
    .option("--name <name>", "the contact's name", "Alex")
    .option("--json")
    .action(h.run(async (idOrFile: string, o) => {
      let flow: Flow;
      let tenant: Tenant | undefined;
      if (idOrFile.endsWith(".json")) {
        const r = checkFlow(readJson(idOrFile));
        if (!r.flow) throw new Error(r.errors.join("\n"));
        flow = r.flow;
        if (o.liveTools) tenant = await h.tenant();
      } else {
        tenant = await h.tenant();
        flow = (await getFlow(tenant.id, idOrFile)).definition;
      }
      const deps = {
        buttons: Boolean(o.buttons),
        runTool: async (name: string, args: Record<string, string>) => o.liveTools && tenant
          ? runTool(await getTool(tenant.id, name), args)
          : JSON.stringify({ stub: true, tool: name, args }),
        classify: (reply: string, options: string[]) => classifyOption(reply, options),
      };
      const ctx = { conversation: { id: 0, channel: o.buttons ? "Channel::Whatsapp" : "api" }, contact: { name: o.name } };
      let session: Session | null = null;
      const transcript: { say: string; step: FlowStep }[] = [];
      const turn = async (say: string) => {
        const step = await stepFlow(flow, session, say, ctx, deps);
        session = step.session;
        transcript.push({ say, step });
        if (!o.json) {
          const stubbed = o.liveTools ? [] : step.trace.filter((n) => flow.nodes[n]?.type === "tool").map((n) => (flow.nodes[n] as any).tool);
          const hint = stubbed.length ? `\n     (${stubbed.join(", ")} returned a stub; add --live-tools to call the real API)` : "";
          console.log(`you> ${say}\n${describeStep(step, transcript.length)}${hint}\n`);
        }
        return step;
      };
      if (o.say?.length) {
        for (const s of o.say) {
          const step = await turn(s);
          if (step.next.kind === "handoff" || step.next.kind === "end") break;
        }
        if (o.json) console.log(JSON.stringify(transcript.map((x) => ({ say: x.say, ...x.step })), null, 2));
        return;
      }
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      console.log(`Testing "${flow.id}". Type as the customer; an empty line ends.\n`);
      try {
        for (;;) {
          const say = (await rl.question("you> ")).trim();
          if (!say) break;
          const step = await turn(say);
          if (step.next.kind === "handoff" || step.next.kind === "end") break;
        }
      } finally {
        rl.close();
      }
    }));

  program.command("chat").description("talks to the tenant end to end (flows, agent, tools, handoffs), as a customer of the HTTP API would")
    .option("--say <message>", "a customer message. Repeatable; without it the chat is interactive", collect)
    .option("--conversation <id>", "conversation id, to continue one", `cli-${Date.now()}`)
    .option("--json")
    .action(h.run(async (o) => {
      const t = await h.tenant();
      const results: unknown[] = [];
      const send = async (text: string) => {
        const r = await handleApiMessage(t, { conversation_id: o.conversation, message: { text }, buttons: false });
        results.push({ say: text, ...r });
        if (!o.json) {
          for (const x of r.replies) console.log(`bot> ${x.text.replace(/\n/g, "\n     ")}`);
          if ("handoff" in r && r.handoff) console.log(`     → handed to a person (${r.handoff.category}): ${r.handoff.reason}`);
          for (const a of r.actions) console.log(`     (${a.type}: ${JSON.stringify({ ...a, type: undefined })})`);
          if (r.status !== "bot") console.log(`     [conversation is now: ${r.status}]`);
        }
        return r;
      };
      if (o.say?.length) {
        for (const s of o.say) {
          if (!o.json) console.log(`you> ${s}`);
          await send(s);
        }
        if (o.json) console.log(JSON.stringify(results, null, 2));
        return;
      }
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      console.log(`Chatting with ${t.name} as conversation ${o.conversation}. An empty line ends.\n`);
      try {
        for (;;) {
          const say = (await rl.question("you> ")).trim();
          if (!say) break;
          const r = await send(say);
          if (r.status !== "bot") break;
        }
      } finally {
        rl.close();
      }
    }));

  // ---------------- Chatwoot ----------------
  const cw = program.command("chatwoot").description("connects a tenant to a Chatwoot account");

  const adminToken = async () => {
    const env = process.env.CHATWOOT_API_TOKEN?.trim();
    if (env) return env;
    if (!process.stdin.isTTY) {
      const chunks: Buffer[] = [];
      for await (const c of process.stdin) chunks.push(c as Buffer);
      const piped = Buffer.concat(chunks).toString("utf8").trim();
      if (piped) return piped;
    }
    throw new Error("Set CHATWOOT_API_TOKEN (an administrator's access token: Chatwoot → Profile settings → Access token) or pipe it on stdin. It is used once and never stored.");
  };

  cw.command("connect <slug>").description("creates or updates the Replyline bot in Chatwoot, puts it on your inboxes and stores its token and signing secret")
    .requiredOption("--url <url>", "your Chatwoot URL, e.g. https://chat.example.com")
    .requiredOption("--account <id>", "Chatwoot account id", Number)
    .option("--inboxes <ids>", 'inbox ids, comma separated, or "all"', "all")
    .option("--base-url <url>", "public URL of this Replyline server (or PUBLIC_URL)")
    .option("--name <name>", "bot name in Chatwoot", "Replyline")
    .option("--status-webhook", "also create an account webhook for conversation status changes (Chatwoot older than 4.13)")
    .option("--json")
    .action(h.run(async (slug, o) => {
      const t = await getTenant(slug);
      const admin = new ChatwootAdmin(o.url, o.account, await adminToken());
      const hook = `${h.baseUrl(o)}/webhooks/chatwoot/${t.slug}?secret=${t.webhook_secret}`;
      if (/localhost|127\.0\.0\.1/.test(hook)) console.error("Warning: the webhook URL points to localhost; Chatwoot cannot reach it. Use --base-url or PUBLIC_URL.");

      const bots = await admin.agentBots();
      const prefix = `${h.baseUrl(o)}/webhooks/chatwoot/${t.slug}?`;
      let bot: any = bots.find((b) => b.outgoing_url?.startsWith(prefix)) ?? bots.find((b) => b.name === o.name && b.outgoing_url?.includes(`/webhooks/chatwoot/${t.slug}`));
      bot = bot
        ? await admin.updateAgentBot(bot.id, { outgoing_url: hook, name: o.name })
        : await admin.createAgentBot(o.name, "Replyline: AI agent and menu flows", hook);
      const full: any = bot.access_token ? bot : await admin.agentBot(bot.id);
      if (!full.access_token) throw new Error("Chatwoot did not return the bot's access token: the token must belong to an account administrator.");

      const inboxes = await admin.inboxes();
      const wanted = o.inboxes === "all" ? inboxes.map((i) => i.id) : String(o.inboxes).split(",").map((x) => Number(x.trim()));
      const unknown = wanted.filter((id) => !inboxes.some((i) => i.id === id));
      if (unknown.length) throw new Error(`Unknown inbox ids: ${unknown.join(", ")}. Available: ${inboxes.map((i) => `${i.id} (${i.name})`).join(", ")}`);
      for (const id of wanted) await admin.setInboxBot(id, bot.id);

      let webhook: string | undefined;
      if (o.statusWebhook) {
        const existing = (await admin.webhooks()).find((w) => w.url.includes(`/webhooks/chatwoot/${t.slug}`));
        if (existing) await admin.updateWebhook(existing.id, hook, ["conversation_status_changed"]);
        else await admin.createWebhook(hook, ["conversation_status_changed"]);
        webhook = existing ? "updated" : "created";
      }

      await updateTenant(slug, {
        chatwoot_url: o.url.replace(/\/$/, ""), chatwoot_account_id: o.account, chatwoot_bot_token: full.access_token,
        chatwoot_hmac_secret: full.secret ?? null,
      });
      if (o.inboxes !== "all") await updateSettings(slug, { inboxes: wanted });
      const result = {
        bot: { id: bot.id, name: bot.name }, inboxes: wanted.map((id) => inboxes.find((i) => i.id === id)!).map((i) => ({ id: i.id, name: i.name, channel: i.channel_type })),
        signed_webhooks: Boolean(full.secret), status_webhook: webhook ?? null,
      };
      h.print(o.json, result, () => {
        console.log(`Bot "${bot.name}" (${bot.id}) is on ${result.inboxes.length} inbox(es): ${result.inboxes.map((i) => i.name).join(", ")}.`);
        console.log(full.secret ? "Webhooks are signed: Replyline checks every call." : "This Chatwoot does not sign webhooks (older than 4.13): the secret in the URL protects them.");
        if (webhook) console.log(`Status webhook ${webhook}.`);
        console.log("Conversations in Pending status go to the bot; when it hands off, they move to Open.");
      });
    }));

  cw.command("status <slug>").description("shows which inboxes have the Replyline bot")
    .option("--json")
    .action(h.run(async (slug, o) => {
      const t = await getTenant(slug);
      if (!t.chatwoot_url || !t.chatwoot_account_id) throw new Error(`Tenant "${slug}" is not connected. Run: replyline chatwoot connect ${slug} --url ... --account ...`);
      const admin = new ChatwootAdmin(t.chatwoot_url, t.chatwoot_account_id, await adminToken());
      const rows: { id: number; name: string; channel: string; bot: string | null }[] = [];
      for (const i of await admin.inboxes()) {
        const bot = await admin.inboxBot(i.id);
        rows.push({ id: i.id, name: i.name, channel: i.channel_type, bot: bot?.name ?? null });
      }
      h.print(o.json, { signed_webhooks: Boolean(t.chatwoot_hmac_secret), inboxes: rows }, () => {
        for (const r of rows) console.log(`${String(r.id).padStart(5)}  ${r.name.padEnd(28)} ${r.channel.padEnd(24)} ${r.bot ?? "(no bot)"}`);
        console.log(t.chatwoot_hmac_secret ? "\nWebhooks are signed." : "\nWebhooks are not signed (Chatwoot older than 4.13, or not connected with `chatwoot connect`).");
      });
    }));
}
