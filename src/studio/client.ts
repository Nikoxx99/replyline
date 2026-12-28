export const script = String.raw`
"use strict";
const byId = id => document.getElementById(id);
const node = (tag, text, cls = "") => {
  const el = document.createElement(tag);
  el.className = cls;
  if (text != null) el.textContent = text;
  return el;
};
const log = byId("log"), dialog = document.querySelector("dialog");
const edit = byId("edit"), settings = byId("settings"), message = byId("message");
let state, index = -1, busy = false, generation = 0;
let dirty = false, saving = false;
const saved = byId("saved");
settings.oninput = () => {
  dirty = true;
  saved.textContent = "Unsaved changes";
};
function canLeaveSettings() {
  if (saving || !state) return false;
  if (!dirty) return true;
  byId("mobile").querySelector('[data-panel="editor"]').click();
  byId("tabs").querySelector('[data-section="settings"]').click();
  saved.textContent = "Save changes first.";
  settings.querySelector("button").focus();
  return false;
}
for (const link of document.querySelectorAll("header a[download]")) {
  link.onclick = e => { if (!canLeaveSettings()) e.preventDefault(); };
}
async function api(path, data) {
  let res;
  try {
    res = await fetch(path, data === undefined ? {} : {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data)
    });
  } catch { throw new Error("Studio stopped responding. Check the terminal and reconnect."); }
  const result = await res.json();
  if (!res.ok) throw new Error(result.error);
  return result;
}
function showError(e) {
  const el = byId(dialog.open ? "formError" : "error");
  el.hidden = false;
  el.textContent = e.message;
}
function clearErrors() { byId("error").hidden = byId("formError").hidden = true; }
function openAnswer(i) {
  if (!canLeaveSettings()) return;
  index = i;
  clearErrors();
  const answer = state.draft.answers[i];
  byId("editTitle").textContent = answer ? "Edit answer" : "Add answer";
  byId("ref").textContent = answer?.ref || "";
  edit.elements.namedItem("title").value = answer?.title || "";
  edit.elements.text.value = answer?.text || "";
  edit.elements.first.checked = i === 0;
  byId("remove").hidden = !answer || state.draft.answers.length === 1;
  dialog.showModal();
}
function renderList() {
  const list = byId("list"), query = byId("search").value.toLowerCase().trim();
  list.replaceChildren();
  state.draft.answers.forEach((answer, i) => {
    if (query && ![answer.title,answer.text,answer.ref].some(s => s.toLowerCase().includes(query))) return;
    const item = node("button", null, "topic");
    item.append(node("b", answer.title), node("p", answer.text), node("small", answer.ref));
    item.onclick = () => openAnswer(i);
    list.append(item);
  });
  if (!list.childElementCount) list.append(node("p", "No matching answers. Try another word or add an answer."));
}
function render() {
  const { draft, tools } = state;
  byId("name").textContent = draft.name;
  byId("count").textContent = draft.answers.length;
  byId("toolCount").textContent = tools.length;
  for (const key of ["name", "slug", "welcome", "instructions", "human", "handoff"]) settings.elements[key].value = draft[key];
  const target = byId("tools");
  target.replaceChildren(node("p", tools.length ? "Tools stay off until you review and enable them in Replyline." : "Start Studio with --openapi api.yaml to suggest tools."));
  for (const tool of tools) {
    const el = node("div", null, "tool");
    el.append(node("b", tool.description), node("span", " · Disabled"), node("p", tool.method + " " + tool.url));
    if (tool.parameters.length) el.append(node("small", tool.parameters.map(p => p.name + " (" + p.type + ")").join(", ")));
    target.append(el);
  }
  renderList();
  reset();
}
async function save(draft) {
  if (saving) return;
  saving = true;
  settings.inert = true;
  clearErrors();
  try {
    state = await api("save", { draft, version: state.version });
    saved.textContent = dirty ? "Changes saved" : "";
    dirty = false;
    dialog.close();
    byId("search").value = "";
    render();
  } catch (e) { showError(e); }
  finally { settings.inert = false; saving = false; }
}
function revise(remove) {
  const draft = structuredClone(state.draft);
  const previous = index >= 0 ? draft.answers.splice(index, 1)[0] : null;
  if (!remove) {
    const answer = {
      title: edit.elements.namedItem("title").value, text: edit.elements.text.value,
      ref: previous?.ref || "manual#" + crypto.randomUUID()
    };
    const position = edit.elements.first.checked ? 0 : previous ? index : draft.answers.length;
    draft.answers.splice(position, 0, answer);
  }
  save(draft);
}
edit.onsubmit = e => { e.preventDefault(); revise(false); };
byId("cancel").onclick = () => dialog.close();
byId("remove").onclick = () => revise(true);
byId("search").oninput = renderList;
byId("add").onclick = () => openAnswer(-1);
settings.onsubmit = e => { e.preventDefault(); save({ ...state.draft, ...Object.fromEntries(new FormData(settings)) }); };
document.querySelectorAll("#mobile button").forEach(btn => btn.onclick = () => {
  document.querySelector("main").dataset.view = btn.dataset.panel;
  for (const tab of btn.parentNode.children) tab.setAttribute("aria-pressed", String(tab === btn));
});
document.querySelectorAll("#tabs button").forEach(btn => btn.onclick = () => {
  for (const tab of btn.parentNode.children) {
    tab.setAttribute("aria-pressed", String(tab === btn));
    byId(tab.dataset.section).hidden = tab !== btn;
  }
});
function display(turn) {
  if (turn.kind === "menu") {
    log.append(node("div", turn.greeting, "bubble"));
    const choices = node("div", null, "choices");
    for (const [i, label] of turn.options.entries()) {
      const option = String(i + 1);
      const button = node("button", label);
      button.prepend(node("span", option));
      button.onclick = () => send(option, label);
      choices.append(button);
    }
    log.append(choices);
  } else {
    log.append(node("div", turn.reply, "bubble"));
  }
  const details = node("details");
  const label = turn.kind === "handoff" ? "Human handoff" : turn.kind === "menu" ? "Menu" : "Answer";
  details.append(node("summary", label + " · " + (turn.source || "Trace")));
  const trace = turn.trace.map(t => t.replace(/^answer_(\d+)$/, "Answer $1")).join(" → ");
  details.append(node("p", trace));
  if (turn.source) {
    const link = node("button", "Edit source", "source");
    link.onclick = () => openAnswer(state.draft.answers.findIndex(a => a.ref === turn.source));
    details.append(link);
  }
  details.ontoggle = () => {
    if (details.open) details.scrollIntoView({ block: "nearest" });
  };
  log.append(details);
  byId("cost").textContent = "$" + turn.cost_usd.toFixed(2);
  log.scrollTop = log.scrollHeight;
}
async function send(value, label = value, initial = false) {
  if (busy || !value.trim()) return;
  const current = generation;
  busy = true;
  clearErrors();
  if (!initial) log.append(node("div", label, "bubble customer"));
  message.value = "";
  try {
    const turn = await api("chat", { message: value });
    if (generation === current) display(turn);
  } catch (e) { showError(e); }
  finally { if (generation === current) busy = false; }
}
function reset() {
  generation++;
  busy = false;
  log.replaceChildren();
  send("menu", "", true);
}
byId("reset").onclick = reset;
byId("composer").onsubmit = e => { e.preventDefault(); send(message.value); };
api("state").then(data => { state = data; render(); }).catch(showError);
`;
