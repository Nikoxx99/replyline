const icon = (d: string) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" width="17" height="17" aria-hidden="true"><path d="${d}"/></svg>`;
const download = icon("M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5");
const logo = `<svg viewBox="0 0 32 32" width="30" height="30" aria-hidden="true"><rect width="32" height="32" rx="7" fill="#1F6FEB"/><path transform="translate(6 5)" fill="#fff" fill-rule="evenodd" d="M0 0H13a7.5 7.5 0 0 1 1.85 14.77L21 22h-7l-5.5-7H5v5H3l-3 2.75ZM2 7.5l6 5V10h5a2.5 2.5 0 0 0 0-5H8V2.5Z"/></svg>`;

export const page = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Replyline Studio</title><link rel="stylesheet" href="studio.css"><script defer src="studio.js"></script></head>
<body>
<header><div class="wrap row">
  <strong class="row">${logo}Replyline <span>Studio</span></strong>
  <a href="replyline.check.json" download>${download}Tests</a>
  <a href="replyline.json" class="primary" download>${download}Config</a>
</div></header>
<div class="wrap">
  <div class="heading row"><h1 id="name">Replyline Studio</h1><span class="local">Local preview</span></div>
  <p id="error" role="alert" hidden></p>
  <nav id="mobile"><button data-panel="chat" aria-pressed="true">Simulator</button><button data-panel="editor" aria-pressed="false">Edit draft</button></nav>
  <main data-view="chat">
    <section id="editor">
      <nav id="tabs" aria-label="Edit draft">
        <button data-section="answers" aria-pressed="true">Answers <span id="count"></span></button>
        <button data-section="settings" aria-pressed="false">Agent</button>
        <button data-section="tools" aria-pressed="false">Tools <span id="toolCount"></span></button>
      </nav>
      <div id="answers">
        <div class="row controls"><input type="search" id="search" placeholder="Search answers" aria-label="Search answers">
        <button id="add">${icon("M12 5v14M5 12h14")}Add answer</button></div>
        <div id="list"></div>
      </div>
      <form id="settings" hidden>
        <label>Business name<input name="name" maxlength="150" required></label>
        <label>Tenant slug<input name="slug" required pattern="[a-z0-9][a-z0-9\\-]{0,62}" maxlength="63" title="Use lowercase letters, numbers and hyphens"></label>
        <label>Menu greeting<input name="welcome" maxlength="500" required></label>
        <label>Handoff option<input name="human" maxlength="180" required></label>
        <label>Handoff message<textarea name="handoff" maxlength="500" rows="2" required></textarea></label>
        <label>Agent instructions<textarea name="instructions" rows="5" maxlength="4000" required></textarea></label>
        <p>Agent instructions take effect when you connect a model.</p>
        <div class="row"><button class="primary">${icon("M5 12l5 5L20 7")}Save changes</button>
          <span id="saved" role="status"></span></div>
      </form>
      <div id="tools" hidden></div>
    </section>
    <section id="chat">
      <div class="row top"><h2>Simulator</h2><button id="reset">${icon("M4 4v6h6M4 10a8 8 0 1 1 1 7")}Restart</button></div>
      <div id="log" role="log" aria-label="Conversation"></div>
      <div class="bottom">
        <form id="composer" class="row"><input id="message" aria-label="Customer message" placeholder="Ask a question or pick a number" maxlength="4000" autocomplete="off" required>
        <button class="primary" aria-label="Send message">${icon("M12 20V4m-7 7 7-7 7 7")}</button></form>
        <div class="row cost"><span>Local search · No model calls</span><span id="cost">$0.00</span></div>
      </div>
    </section>
  </main>
</div>
<dialog aria-labelledby="editTitle"><form id="edit">
  <div class="row"><h2 id="editTitle">Edit answer</h2><button type="button" id="cancel" aria-label="Close">${icon("M6 6l12 12M18 6 6 18")}</button></div>
  <p id="ref"></p>
  <label>Topic or question<input name="title" maxlength="180" required></label>
  <label>Answer<textarea name="text" maxlength="4000" rows="7" required></textarea></label>
  <label class="row"><input type="checkbox" name="first">Show first in the menu</label>
  <p id="formError" role="alert" hidden></p>
  <div class="row"><button type="button" id="remove">${icon("M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15")}Remove</button>
  <button class="primary">${icon("M5 12l5 5L20 7")}Save answer</button></div>
</form></dialog>
</body></html>`;

export const styles = `
:root{color-scheme:light dark;--bg:#f7f7f8;--paper:#fff;--ink:#10192d;--muted:#566379;--line:#dfe4ec;--tint:#edf4ff;--link:#155bcc;--ok:#18733a;--danger:#b3232b;font:14px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;color:var(--ink);background:var(--bg)}
@media(prefers-color-scheme:dark){:root{--bg:#111114;--paper:#1a1b20;--ink:#ececf1;--muted:#a8b2c2;--line:#323640;--tint:#182f51;--link:#8bb8ff;--ok:#61d58a;--danger:#ff817c}}
*{box-sizing:border-box}body,h1,h2,p{margin:0}button,input,textarea,a{font:inherit;color:inherit;background:var(--paper);border:1px solid var(--line);border-radius:8px;padding:8px 12px;min-width:0}
button,a{cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:7px;font-weight:550;text-decoration:none;white-space:nowrap}
button:hover,a:hover{border-color:var(--link);color:var(--link)}.primary{background:#1663d9;color:#fff;border-color:transparent}.primary:hover{color:#fff;background:#124fac}
:focus-visible{outline:2px solid var(--link);outline-offset:2px}button:disabled{opacity:.55;cursor:default}[hidden],#mobile{display:none!important}
.wrap{width:min(94%,1480px);margin:auto}.row,nav{display:flex;align-items:center;gap:10px}.row>:first-child{margin-right:auto}
header{background:var(--paper);border-bottom:1px solid var(--line)}header>.row{height:65px}strong.row{font-size:18px;letter-spacing:-.5px;gap:6px}strong.row svg{margin-right:4px}strong span,p,.cost,#ref{color:var(--muted)}strong span{font-weight:450}
.heading{padding:26px 0}h1,h2{line-height:1.25;letter-spacing:-.025em}h1{font-size:23px;overflow-wrap:anywhere}h2{font-size:17px}.local{font-size:13px;color:var(--ok);white-space:nowrap}.local:before{content:"";display:inline-block;width:7px;height:7px;background:currentColor;border-radius:50%;margin-right:7px}
main{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.05fr);gap:clamp(20px,3vw,48px);align-items:start;padding-bottom:24px}
nav{gap:16px;border-bottom:1px solid var(--line)}nav button{background:none;border:0;border-bottom:2px solid transparent;border-radius:0;padding:10px 4px;color:var(--muted)}[aria-pressed=true]{color:var(--link);border-color:currentColor}
nav span{font-size:12px;padding:1px 6px;background:var(--line);border-radius:6px}.controls{margin:18px 0}.controls input,#message{flex:1}.topic,.tool{padding:16px 0;border:0;border-bottom:1px solid var(--line);border-radius:0;background:transparent;color:inherit;width:100%;text-align:left;white-space:normal;overflow-wrap:anywhere;display:block}
.topic:first-child{padding-top:4px}.topic b,.tool b{font-size:15px;font-weight:620}.topic p{font-weight:400;margin-top:5px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}.topic small,.source{color:var(--link);font-size:12px;font-weight:500}
.topic small{display:block;margin-top:7px}.topic:hover b{text-decoration:underline}.tool span{color:var(--muted);font-size:13px}.tool p,#tools>p{margin-top:12px}
#chat,dialog{border:1px solid var(--line);border-radius:14px;background:var(--paper);color:inherit;box-shadow:0 4px 18px #11192d06}
#chat{display:flex;flex-direction:column;position:sticky;top:16px;height:clamp(540px,calc(100dvh - 175px),880px);overflow:hidden}
.top{border-bottom:1px solid var(--line);padding:12px 20px}.top button,#cancel{font-size:13px;border:0;color:var(--muted)}.top button:hover,#cancel:hover{background:var(--bg)}
#log{overflow:auto;padding:24px;flex:1;overflow-wrap:anywhere}.bubble{width:fit-content;max-width:90%;background:var(--bg);border-radius:3px 14px 14px;padding:12px 16px;white-space:pre-wrap}
.customer{background:#1663d9;color:white;margin:18px 0 14px auto;border-radius:14px 3px 14px 14px}.choices{display:grid;gap:6px;margin:10px 0;max-width:420px}.choices button{white-space:normal;text-align:left;justify-content:start;color:var(--link);gap:10px}.choices span{font-size:12px;color:var(--muted);font-variant-numeric:tabular-nums}.choices button:hover{background:var(--tint)}
details{color:var(--muted);margin:8px 0 12px;font-size:12px}summary{cursor:pointer}details p{margin-top:5px}.source{background:none;border:0;padding:0;white-space:normal;text-align:left}
.bottom{padding:14px 20px}.cost{font-size:12px;margin-top:8px}#composer{border:1px solid var(--line);padding:6px 8px;border-radius:12px}#composer:focus-within{border-color:var(--link)}#message{outline:0;border:0;padding-left:6px}#composer button{width:36px;height:36px;padding:0}
label{display:block;font-weight:550;margin:16px 0}label:not(.row)>*{display:block;width:100%;margin-top:6px;font-weight:400}label.row input{margin:0!important}textarea{resize:vertical}dialog{padding:22px;width:min(94%,540px);overflow-wrap:anywhere}dialog::backdrop{background:#08132a66}#ref{font-size:13px;margin:6px 0}#remove,[role=alert]{color:var(--danger)}[role=alert],#settings p{margin-bottom:14px}#edit button.primary{margin-left:auto}
@media(max-width:780px){
.wrap{width:calc(100% - 28px)}header>.row{height:56px;gap:6px}header a{padding:8px;font-size:13px;gap:4px}strong.row{font-size:15px;gap:4px}strong.row svg{width:24px;margin-right:0}
.heading{padding:16px 0 6px}h1{font-size:19px}.local{font-size:12px}main{display:block;padding-bottom:12px}
#mobile{display:flex!important;margin-bottom:12px}#mobile button{flex:1}main[data-view=chat] #editor,main[data-view=editor] #chat,.top h2{display:none}
#chat{position:static;height:max(420px,calc(100dvh - 198px))}.top{justify-content:end;padding:6px 10px}.top button{margin:0;padding:6px}
#log{padding:14px}.bottom{padding:10px 12px}.bubble{max-width:96%}.choices button{min-height:41px}.controls{gap:6px}
nav{gap:10px}input,textarea{font-size:16px}.topic{padding:13px 0}dialog{padding:16px}
}
@media(max-width:360px){strong span{display:none}}
`;
