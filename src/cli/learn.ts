import { parseArgs } from "node:util";
import { learnPatterns } from "../core/learn-patterns.js";
import { checkProposal, proposal, proposals, propose, publishProposal, rejectProposal, revise, type Proposal } from "../core/learn.js";
import { resolveTenant } from "../core/tenants.js";

const help = `Usage: replyline -t <tenant> learn <command> [--json]

  patterns                         Group reviewed mistakes and missed goals
  propose <pattern> --reviewed     Save an anonymous question, answer and regression test
  list                             Show the 100 most recent proposals
  show <id>                        Inspect a proposal and its last check
  edit <id> --reviewed             Revise the draft and clear its check
  check <id>                       Test the proposed answer without calling tools
  publish <id> --approve           Publish the checked answer and add its test to Evals
  reject <id>                      Close a proposal without publishing

For propose and edit, use --question, --answer and --include to set the test
question, knowledge and required phrase. --reviewed confirms permission,
accuracy and removal of personal details. Use --revision <n> to guard updates.`;

export async function runLearn(args: string[], tenant?: string): Promise<void> {
  const {values:v,positionals:[command,id,...rest]} = parseArgs({ args, allowPositionals:true, options:{
    help:{type:"boolean",short:"h"}, json:{type:"boolean"}, reviewed:{type:"boolean"}, approve:{type:"boolean"},
    question:{type:"string"}, answer:{type:"string"}, include:{type:"string"}, revision:{type:"string"},
  }});
  if (!command || v.help) return console.log(help);
  if (rest.length || (["patterns","list"].includes(command) ? id : !id))
    throw new Error("Check the command and ID with replyline learn --help.");
  const t = await resolveTenant(tenant);
  const revision = v.revision === undefined ? undefined : Number(v.revision);
  if (command === "patterns") {
    const rows = await learnPatterns(t);
    if (v.json) return console.log(JSON.stringify(rows,null,2));
    if (!rows.length) return console.log("No patterns yet. Review replies in Feedback or record a missed goal.");
    for (const g of rows) console.log(g.needsRewrite ? `${g.count} bot replies need a rewrite in Feedback.` :
      `${g.id}  ${g.count} × ${g.source}  ${g.title}${g.proposal ? "  " + g.proposal.status + " " + g.proposal.id : ""}${g.answer && g.question ? "\n  " + g.answer : ""}`);
    return;
  }
  if (command === "list") {
    const rows = await proposals(t);
    if (v.json) return console.log(JSON.stringify(rows,null,2));
    if (!rows.length) return console.log("No proposals yet. Start with replyline learn patterns.");
    for (const p of rows) console.log(`${p.id}  ${p.status}  ${p.question}`);
    return;
  }
  let result: Proposal;
  switch (command) {
    case "propose": result = await propose(t,id,v); break;
    case "show": result = await proposal(t,id); break;
    case "edit": {
      const current = await proposal(t,id,revision);
      result = await revise(t,id,current.revision,{ ...v,include:v.include ?? (v.answer ? undefined : current.must_include) });
      break;
    }
    case "check": result = await checkProposal(t,id,revision); break;
    case "reject": result = await rejectProposal(t,id,revision); break;
    case "publish": result = await publishProposal(t,id,v.approve === true,revision); break;
    default: throw new Error("Unknown command. Run replyline learn --help.");
  }
  if (command === "check" && result.status === "failed") process.exitCode = 1;
  if (v.json) return console.log(JSON.stringify(result,null,2));
  console.log(`${result.id}  ${result.status}  revision ${result.revision}
${result.question}
${result.answer}
Required phrase: ${result.must_include}`);
  if (result.preview) console.log(`Test reply: ${result.preview}`);
  for (const failure of result.failures) console.log(`- ${failure}`);
}
