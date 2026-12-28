// Web panel template and styles (server-rendered HTML, zero UI dependencies).
import { html, raw, type HtmlSafe } from "../channels/http.js";

const ICONS: Record<string, string> = {
  learn: '<path d="M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1v14"/>',
  target: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1"/>',
  chat: '<path d="M21 13a5 5 0 0 1-5 5H9l-6 4V8a5 5 0 0 1 5-5h8a5 5 0 0 1 5 5zM8 9h8M8 13h4"/>',
  team: '<circle cx="9" cy="7" r="3"/><path d="M2 20v-2a5 5 0 0 1 5-5h4a5 5 0 0 1 5 5v2M16 4a3 3 0 0 1 0 6m2 3q4 1 4 6"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  x: '<path d="M18 6 6 18M6 6l12 12"/>',
  inbox: '<path d="M22 12h-6l-2 3h-4l-2-3H2"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/>',
  chart: '<path d="M3 3v18h18"/><path d="M7 15l4-4 3 3 5-6"/>',
  examples: '<path d="M4 4h16v16H4zM8 9h8M8 13h4m2 2 2 2 4-5"/>',
  flask: '<path d="M9 3h6M10 3v6L4.5 18.5A2 2 0 0 0 6.2 21.5h11.6a2 2 0 0 0 1.7-3L14 9V3"/>',
  play: '<path d="m6 4 14 8-14 8z"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  up: '<path d="M7 10v11H3V10h4l5-8c2 0 3 1 3 3l-1 4h5a2 2 0 0 1 2 2l-2 8a2 2 0 0 1-2 2H7"/>',
  down: '<path transform="rotate(180 12 12)" d="M7 10v11H3V10h4l5-8c2 0 3 1 3 3l-1 4h5a2 2 0 0 1 2 2l-2 8a2 2 0 0 1-2 2H7"/>',
  edit: '<path d="m4 16 12-12a3 3 0 0 1 4 4L8 20l-5 1zM14 6l4 4"/>',
  alert: '<path d="M12 9v4M12 17h.01"/><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/>',
};

export const icon = (name: string, size = 16) =>
  raw(`<svg class="i" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] ?? ""}</svg>`);

const CSS = `:root{--bg:#f7f7f8;--surface:#fff;--line:#e6e6ea;--text:#16161a;--muted:#5f6170;--faint:#696b78;--accent:#195fcf;--accent-ink:#fff;--ok:#186f30;--ok-bg:#e9f6ec;--bad:#c4302b;--bad-bg:#fdecea;--warn:#865800;--warn-bg:#fff6dd;--r:8px;--s1:4px;--s2:8px;--s3:12px;--s4:16px;--s5:24px;--s6:32px;font-family:ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:var(--text);background:var(--bg)}
@media (prefers-color-scheme:dark){:root{--bg:#111114;--surface:#18181c;--line:#2a2a31;--text:#ececf1;--muted:#a3a4b0;--faint:#90929f;--accent:#72a7ff;--accent-ink:#10192d;--ok:#4ac26b;--ok-bg:#132a1b;--bad:#ff6b63;--bad-bg:#341716;--warn:#e3b341;--warn-bg:#2f2610}}
*{box-sizing:border-box}body{margin:0;font-size:14px;line-height:1.5}a{color:var(--accent);text-decoration:none}a:hover{text-decoration:underline}.i{vertical-align:-3px;flex:none}.wrap{max-width:1760px;margin:0 auto;padding:0 var(--s6)}
header{background:var(--surface);border-bottom:1px solid var(--line)}header .wrap{display:flex;align-items:center;gap:var(--s5);height:56px}.brand{font-weight:650;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:40vw}
nav{display:flex;gap:var(--s1);margin-left:auto}nav a{display:flex;align-items:center;gap:6px;padding:6px var(--s3);border-radius:var(--r);color:var(--muted);font-weight:500}nav a:hover{background:var(--bg);text-decoration:none}nav a[aria-current]{color:var(--text);background:var(--bg)}
main{padding:var(--s5) 0 96px}h1{font-size:20px;margin:0}h2{font-size:15px;margin:0 0 var(--s3)}.bar{display:flex;align-items:center;gap:var(--s3);flex-wrap:wrap;margin-bottom:var(--s4)}.bar .grow{flex:1}.muted{color:var(--muted)}.faint{color:var(--faint);font-size:13px}
.btn{display:inline-flex;align-items:center;gap:6px;height:34px;padding:0 var(--s3);border-radius:var(--r);border:1px solid var(--line);background:var(--surface);color:var(--text);font:inherit;font-weight:500;cursor:pointer;white-space:nowrap}.btn:hover{border-color:var(--faint)}.btn.primary{background:var(--accent);border-color:var(--accent);color:var(--accent-ink)}.btn.danger{color:var(--bad)}.btn:disabled{opacity:.5;cursor:default}
select,input[type=text],textarea{font:inherit;color:var(--text);background:var(--surface);border:1px solid var(--line);border-radius:var(--r);padding:6px 10px;width:100%}select{width:auto;height:34px;padding-right:28px;appearance:none;background-image:linear-gradient(45deg,transparent 50%,var(--muted) 50%),linear-gradient(135deg,var(--muted) 50%,transparent 50%);background-position:right 13px top 15px,right 8px top 15px;background-size:5px 5px;background-repeat:no-repeat}textarea{resize:vertical;min-height:64px}
input:focus,textarea:focus,select:focus,.btn:focus-visible{outline:2px solid var(--accent);outline-offset:1px}
table{width:100%;border-collapse:collapse;background:var(--surface);border:1px solid var(--line);border-radius:var(--r);overflow:hidden}th,td{padding:var(--s3);text-align:left;vertical-align:top;border-bottom:1px solid var(--line)}th{font-size:12px;font-weight:600;color:var(--muted);background:var(--bg)}tr:last-child td{border-bottom:0}
td.num,th.num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}td.end,th.end{text-align:right;white-space:nowrap}.sel{width:36px}.selbox{display:inline-flex;gap:var(--s2);align-items:center;cursor:pointer}.m-only{display:none}.col-q{width:32%}.col-a{width:46%}.stack{display:grid;gap:var(--s2)}
.badge{display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border-radius:99px;font-size:12px;font-weight:600;white-space:nowrap}.badge.ok{color:var(--ok);background:var(--ok-bg)}.badge.bad{color:var(--bad);background:var(--bad-bg)}.badge.warn{color:var(--warn);background:var(--warn-bg)}
.kpis{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:var(--s4);margin-bottom:var(--s6)}.kpi{background:var(--surface);border:1px solid var(--line);border-radius:var(--r);padding:var(--s4)}.kpi b{display:block;font-size:28px;font-weight:650;font-variant-numeric:tabular-nums;line-height:1.2}
.cols{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:var(--s6);align-items:start}.section{margin-bottom:var(--s6)}
.meter{display:grid;grid-template-columns:minmax(120px,200px) 1fr 48px;gap:var(--s3);align-items:center;padding:6px 0}.meter .track{height:8px;background:var(--line);border-radius:99px;overflow:hidden}.meter .fill{height:100%;background:var(--accent)}
.empty{padding:var(--s6);text-align:center;color:var(--muted);background:var(--surface);border:1px dashed var(--line);border-radius:var(--r)}
.flash{display:flex;gap:var(--s2);align-items:center;padding:var(--s3) var(--s4);border-radius:var(--r);margin-bottom:var(--s4);background:var(--ok-bg);color:var(--ok)}.flash.bad{background:var(--bad-bg);color:var(--bad)}
details summary{cursor:pointer;color:var(--accent);list-style:none;white-space:nowrap}details summary::-webkit-details-marker{display:none}details[open] summary{margin-bottom:var(--s2)}
.sticky{position:sticky;bottom:0;background:var(--surface);border-top:1px solid var(--line);padding:var(--s3) 0;margin-top:var(--s4)}.sticky .row{display:flex;gap:var(--s2);align-items:center;flex-wrap:wrap}.sticky .row .grow{flex:1}.reply{white-space:pre-wrap;max-width:60ch}
.example{background:var(--surface);border:1px solid var(--line);border-radius:var(--r);padding:var(--s4);margin-bottom:var(--s4)}
.example-fields{display:grid;grid-template-columns:2fr 3fr;gap:var(--s4);margin:var(--s3) 0}
.example-fields>*{min-width:0;white-space:pre-wrap;overflow-wrap:anywhere}
.example-fields label{font-weight:600}.example-fields textarea{display:block;margin-top:6px;font-weight:400;line-height:1.5}
.example-row,.example-tabs,.example-search{display:flex;align-items:center;gap:var(--s2);flex-wrap:wrap}
.example-row{font-size:13px;justify-content:space-between}.example-row label{flex:1;min-width:min(100%,300px);color:var(--muted)}
.example-tabs a{display:flex;align-items:center;gap:6px;color:var(--muted);font-weight:500;border-bottom:2px solid transparent;padding:8px}
.example-tabs .active{border-color:var(--accent);color:var(--text)}.example-tabs b{font-weight:500;font-size:12px;background:var(--line);border-radius:12px;padding:1px 7px}
.example-search{flex-wrap:nowrap}.example-search input{min-width:0;flex:1;width:235px}
@media(max-width:800px){.bar.example-heading .grow{flex:0 0 100%}.example-heading a{flex:1;justify-content:center}.example-fields{grid-template-columns:1fr}.example-tabs{display:grid;grid-template-columns:1fr 1fr;width:100%}.example-tabs a{justify-content:space-between}.example-row label,.example-search{width:100%;flex-basis:100%}.example-row .btn{flex:1;justify-content:center}}
.rounds{max-width:1120px;margin:auto;overflow-wrap:anywhere}.rounds h2{margin:24px 0 12px}.rounds .bar input[type=text]{min-width:170px;max-width:520px;flex:1}
.rounds .example{margin:0 0 14px}.rounds .example textarea{margin-top:5px}.rounds .sticky{padding:14px;border:1px solid var(--line);border-radius:var(--r)}
.rounds .bar a,.rounds .bar button{justify-content:center}.rounds .invite{margin-bottom:24px}.rounds details summary{white-space:normal}
.rounds .vote{border-top:1px solid var(--line);margin-top:16px;padding-top:14px}.rounds .vote p{margin:6px 0;white-space:pre-wrap}.rounds .reply{max-width:100%}
.review-note{display:block;margin:16px 0}.review-note textarea{margin-top:6px}.reviewer{overflow-wrap:anywhere}.reviewer .bar .btn{justify-content:center;height:40px}.reviewer .bar{gap:8px}
@media(max-width:700px){.rounds .bar input[type=text],.rounds .bar h1,.reviewer .bar h1,.rounds .vote .grow{min-width:100%}.rounds .bar .example-tabs{width:auto}.rounds .bar{gap:8px}.rounds .bar .btn,.reviewer .bar .btn{flex:1}.reviewer .bar .primary{min-width:100%}.rounds .sticky .row .grow{display:block;flex:1 0 100%}.rounds .example{padding:14px}.rounds .end{white-space:normal}.rounds .example-tabs{display:flex}}
.feedback{max-width:1120px;margin:auto}.feedback-source,.feedback-progress,.feedback-actions,.feedback-pager{display:flex;align-items:center;gap:10px}
.feedback-source{padding:3px;gap:3px;border-radius:10px;background:var(--line)}.feedback-source a{font-weight:500;color:var(--muted);padding:6px 14px;border-radius:7px}.feedback-source a[aria-current]{color:var(--text);background:var(--surface);box-shadow:0 1px 3px #0001}
.feedback-progress,.feedback-note{font-size:13px;color:var(--muted)}.feedback-progress progress{width:110px;height:8px;appearance:none;border:none;border-radius:8px;overflow:hidden;background:var(--line)}
.feedback-progress progress::-webkit-progress-bar{background:var(--line)}.feedback-progress progress::-webkit-progress-value{background:var(--accent)}
.feedback-progress progress::-moz-progress-bar{background:var(--accent)}
.feedback-prompt{padding:16px 4px 22px}.feedback-prompt .feedback-text{font-weight:550;font-size:18px}
.feedback-text{overflow-wrap:anywhere;white-space:pre-wrap;line-height:1.6;margin-top:8px}
.feedback-replies{display:grid;gap:16px;margin-bottom:18px;grid-template-columns:minmax(0,1fr)}.feedback-replies.paired{grid-template-columns:repeat(2,minmax(0,1fr))}
.feedback .example{display:flex;flex-direction:column;padding:20px;margin:0}.feedback h2{margin:0}.feedback .example-row{overflow-wrap:anywhere}.feedback .example .feedback-text{flex:1;margin-bottom:22px;font-size:15px}
.feedback fieldset{display:flex;gap:8px;flex-wrap:wrap;border:none;min-width:0;margin:0;padding:16px 0 0;border-top:1px solid var(--line)}
.choice{position:relative;display:flex;align-items:center;justify-content:center;font-weight:500;gap:6px;padding:8px 14px;border-radius:var(--r);border:1px solid var(--line);cursor:pointer}
.choice:hover{border-color:var(--faint)}.choice input{position:absolute;opacity:0;width:100%;height:100%;cursor:pointer;margin:0;inset:0}
.choice:has(:focus-visible){outline:2px solid var(--accent);outline-offset:2px}
.choice:has(:checked){border-color:currentColor}.choice.good:has(:checked){background:var(--ok-bg);color:var(--ok)}.choice.bad:has(:checked){background:var(--bad-bg);color:var(--bad)}.choice.corrected:has(:checked){color:var(--accent);background:color-mix(in srgb,var(--accent) 9%,transparent)}
.feedback .revision{width:100%;font-weight:500;margin-top:8px}.feedback .revision textarea{margin-top:6px;display:block;font-weight:400}
.feedback fieldset:not(:has(.corrected :checked)) .revision{display:none}
.feedback-actions{justify-content:space-between;flex-wrap:wrap}.feedback-actions .btn{height:38px;justify-content:center}.feedback-note{margin-top:20px}
@media(max-width:900px){header .wrap{gap:6px}nav a{padding:6px 8px}.brand{min-width:0}.feedback .example{padding:14px}.choice{padding:9px 8px;flex:1}}
@media(max-width:760px){nav a span{display:none}.feedback-replies.paired{grid-template-columns:minmax(0,1fr)}.feedback-source,.feedback-actions .primary{width:100%}.feedback-source a{text-align:center;flex:1}.feedback .example-tabs{display:flex}.feedback .example-tabs a{justify-content:center;flex:1}.feedback .bar{gap:8px}.feedback-progress{width:100%;justify-content:space-between}.feedback-progress progress{flex:1}.feedback-pager{width:100%;justify-content:center}.feedback-prompt{padding:8px 0 16px}.feedback-prompt .feedback-text{font-size:16px}.feedback fieldset{gap:6px}.choice{padding:10px 5px}.feedback-actions .primary{height:44px}}
@media (max-width:900px){.kpis{grid-template-columns:repeat(2,minmax(0,1fr))}.cols{grid-template-columns:1fr}}
@media (max-width:640px){.wrap{padding:0 var(--s4)}header .wrap{gap:var(--s3)}nav a{padding:6px var(--s2)}nav a span{display:none}.brand{max-width:none;flex:1;min-width:0}.sticky .row .grow{display:none}.sticky .row .btn{flex:1;justify-content:center}table.cards thead{display:none}table.cards,table.cards tbody,table.cards tr,table.cards td{display:block;width:100%}table.cards tr{border-bottom:1px solid var(--line);padding:var(--s2) 0}table.cards td{border:0;padding:6px var(--s3);text-align:left}table.cards td.sel{width:auto}.m-only{display:inline;color:var(--muted)}table.cards td[data-label]::before{content:attr(data-label);display:block;font-size:12px;color:var(--muted);font-weight:600}.meter{grid-template-columns:110px 1fr 40px}.kpi b{font-size:22px}}`;

export const tabs = [
  ["inbox", "Inbox", "chat"], ["feedback", "Feedback", "up"], ["learn", "Learn", "learn"],
  ["faqs", "FAQs", "inbox"], ["examples", "Examples", "examples"], ["evals", "Evals", "flask"],
  ["outcomes", "Outcomes", "target"], ["metrics", "Metrics", "chart"],
] as const;
export type Tab = typeof tabs[number][0];

const navigationCss = `
@media(max-width:1100px){
 header .wrap:has(nav){display:block;height:auto;padding-block:8px}
 header .brand{max-width:none}
 nav{margin-top:5px;gap:2px;justify-content:space-between}
 nav a{justify-content:center;flex:1;padding:8px 4px}
 nav a span{display:inline}
}
@media(max-width:780px){
 nav{display:grid;grid-template-columns:repeat(4,1fr)}
 nav a{font-size:13px;min-height:36px}
}
@media(max-width:460px){nav a .i{display:none}}
@media(max-width:370px){nav a{font-size:12px;padding-inline:1px}}
`;

export function page(opts: { title: string; tenantName: string; slug: string; tab: Tab | "review"; body: HtmlSafe; css?: string; flash?: { text: string; bad?: boolean } }) {
  const base = `/panel/${encodeURIComponent(opts.slug)}`;
  const link = (tab: Tab, label: string, ic: string) =>
    html`<a aria-label="${label}" href="${base}/${tab}" ${opts.tab === tab ? raw('aria-current="page"') : ""}>${icon(ic)}<span>${label}</span></a>`;
  return html`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='7' fill='%231F6FEB'/%3E%3Cpath transform='translate(6 5) scale(1)' fill='%23FFFFFF' fill-rule='evenodd' d='M0 0H13a7.5 7.5 0 0 1 1.85 14.77L21 22h-7l-5.5-7H5v5H3l-3 2.75ZM2 7.5l6 5V10h5a2.5 2.5 0 0 0 0-5H8V2.5Z'/%3E%3C/svg%3E">
<meta name="referrer" content="same-origin"><title>${opts.title} · ${opts.tenantName}</title><style>${raw(CSS + navigationCss + (opts.css ?? ""))}</style></head>
<body><header><div class="wrap"><div class="brand">${opts.tenantName}</div>${opts.tab !== "review" && html`<nav>${tabs.map(([tab,label,ic]) => link(tab,label,ic))}</nav>`}</div></header>
<main><div class="wrap">${opts.flash ? html`<div class="flash ${opts.flash.bad ? "bad" : ""}" role="status">${icon(opts.flash.bad ? "alert" : "check")}${opts.flash.text}</div>` : ""}${opts.body}</div></main></body></html>`;
}

export const fmtDate = (d: Date | string) =>
  new Intl.DateTimeFormat("en", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }).format(new Date(d));
