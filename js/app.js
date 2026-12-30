// app.js — MT_Sequencer panel for the Trimble Connect 3D Viewer.
import {
  guidKey, uuidToIfc, formatSeqId, parseCsv, toCsv, guessColumns, buildSchedule, buildSteps,
  renumber, findProperty, listProperties, matchSchedule, fillLink, inferLinkTemplate, linkContext,
  hexToRgba, PHASE_COLORS, DEFAULT_LINK_TEMPLATE, naturalCompare, moveInSequence, colorScale, layeredSteps, layerPrefix,
} from "./seqcore.js?v=1.10.0";
import { Viewer, groupByModel } from "./tc.js?v=1.10.0";
const APP_VERSION = "1.10.0";
import { recordSequence } from "./video.js?v=1.10.0";

/* ============================== state ============================== */

const DEFAULT_SETTINGS = {
  markPaths: [
    "Tekla Assembly.Assembly/Cast unit Mark",
    "Tekla Common.Assembly/Cast unit Mark",
    "ASSEMBLY_POS",
    "Assembly mark",
    "Identity Data.Mark",
    "Mark",
    "Tag",
    "Reference",
  ],
  namePaths: ["Tekla Common.Name", "Identity Data.Type Name", "Name", "Profile"],
  // extra columns in the Record table, read from each object's properties ("Set.Property")
  columns: ["MT.Phase", "MT.Level", "MT.Type"],
  region: "auto",
  highlight: "#ff7a00",
  phase: "P1",
  template: "{phase}-{n:3}",
  linkTemplate: DEFAULT_LINK_TEMPLATE,
  psLibId: "", psDefId: "", psFieldMap: null,
  play: { speed: 600, future: "hidden", unseq: "ghost", built: "phase", zoom: false, zoomFactor: 2, zoomAngle: "current", zoomMove: "cut", savedAngle: null, colorBy: "", colorScale: "auto", ghostOpacity: 0.15, mode: "focus" },
};

const S = {
  viewer: new Viewer(),
  project: null,
  settings: structuredClone(DEFAULT_SETTINGS),
  items: new Map(),            // guidKey -> item
  ridIndex: new Map(),         // "modelId:rid" -> guidKey
  models: [],
  recording: false,
  holdN: null,
  lastSel: new Set(),
  lastStepKeys: [],
  selectedKeys: new Set(),
  schedule: null,              // { headers, rows, map, records, skipped, byGuid, byMark, match }
  markIndex: null,             // [{key, mark, modelId, runtimeId, guid, name}]
  play: { steps: [], k: -1, playing: false, timer: null, painted: -1, allIds: null, scale: null, colorVals: null, colorKey: null },
  propCache: new Map(),     // itemKey -> viewer ObjectProperties (for colour by model property)
};

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const ridKey = (modelId, rid) => `${modelId}:${rid}`;

/* ============================== utils ============================== */

let toastTimer;
function toast(msg, isErr = false) {
  const t = $("#toast");
  t.textContent = msg;
  t.className = "show" + (isErr ? " err" : "");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.className = ""), isErr ? 6000 : 2600);
}

const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* storage unavailable */ } },
};
const seqKey = () => `mt-seq:${S.project ? S.project.id : "none"}`;

let saveTimer;
function persist() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const items = [...S.items.values()].map(({ props, runtimeId, ...rest }) => rest);
    store.set(seqKey(), { v: 1, items, nextN: Number($("#rec-next").value) || 1 });
  }, 300);
}

function download(name, text, type = "text/csv") {
  if (window.TC_SEQ_DEMO) {
    // the demo page's sandbox blocks file downloads: show the text to copy instead
    $("#export-text").value = text.replace(/^\uFEFF/, "");
    $("#export-modal").hidden = false;
    return;
  }
  const blob = new Blob([text], { type });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}

const SAMPLE_SCHEDULE = `GUID,Mark,SequenceID,Order,Phase,PlannedDate,Type,Weight_kg
,C101,L1-COL-01,1,Level 1,2027-03-01,Glulam Column,310
,C102,L1-COL-01,1,Level 1,2027-03-01,Glulam Column,310
,C105,L1-COL-02,2,Level 1,2027-03-01,Glulam Column,295
,C106,L1-COL-02,2,Level 1,2027-03-01,Glulam Column,295
,B101,L1-BM-01,3,Level 1,2027-03-02,Glulam Beam,640
,B104,L1-BM-01,3,Level 1,2027-03-02,Glulam Beam,655
,B107,L1-BM-02,4,Level 1,2027-03-02,Glulam Beam,610
,P101,L1-CLT-01,5,Level 1,2027-03-03,CLT Floor Panel,1480
,P102,L1-CLT-02,6,Level 1,2027-03-03,CLT Floor Panel,1520
,P103,L1-CLT-03,7,Level 1,2027-03-04,CLT Floor Panel,1455`;

const hl = () => hexToRgba(S.settings.highlight);
const RECORDED = { r: 46, g: 125, b: 154, a: 255 };
/** Ghosted look: light grey at the chosen opacity (colour alpha 0–255 plus the viewer's opacity, 0–1). */
function ghostState() {
  const o = Math.min(1, Math.max(0.02, Number((S.settings.play || {}).ghostOpacity ?? 0.15)));
  return { visible: true, color: { r: 170, g: 178, b: 188, a: Math.round(o * 255) }, opacity: o };
}

/* ============================== layers ============================== */
// A layer is a named group of objects. An object sits on one layer at most. Each layer has its own
// step order; playback runs the layers from top to bottom (or by step number, or one layer only).

const DEFAULT_LAYERS = [["Steel", "#3F6FB5"], ["Walls", "#2E7D9A"], ["Beams", "#C4862B"], ["Hardware", "#8E5BA8"], ["Roof", "#A84E5B"]];
const L = {
  list: [],               // [{ id, name, color, prefix }] in playback order
  members: new Map(),     // object key -> { key, guid, modelId, runtimeId, layerId }
  active: "",             // layer being sequenced in Record ("" = whole model)
  playScope: "layers",    // "layers" | "steps" | a layer id
  hidden: new Set(),      // layers hidden with the Hide button
  values: null,           // values read by "Add objects by property": Map(value -> { modelId: [ids] })
};
const objKey = (o) => o.key || `rt:${o.modelId}:${o.runtimeId}`;
const newLayer = (name, color) => ({ id: "L" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), name, color, prefix: layerPrefix(name) });
const layerById = (id) => L.list.find((l) => l.id === id);
const layerIdOf = (key) => { const m = L.members.get(key); return m ? m.layerId : ""; };
const layerMembers = (id) => [...L.members.values()].filter((m) => m.layerId === id);
const loaded = (arr) => arr.filter((m) => m.runtimeId !== undefined);
const byLayer = () => L.members.size > 0 && L.playScope !== "steps";

const inScope = (it) => !L.active || layerIdOf(it.key) === L.active;
const scopeItems = () => [...S.items.values()].filter(inScope);
const layerSteps = (items) => layeredSteps(items, L.list.map((l) => l.id), (i) => layerIdOf(i.key));
/** Every step of the project in playback order. */
const allSteps = () => (byLayer() ? layerSteps([...S.items.values()]) : buildSteps([...S.items.values()]));
/** Steps shown in the Record list. */
const listSteps = () => (L.active ? buildSteps(scopeItems()) : allSteps());
const sameStep = (a, b) => a.seqId === b.seqId && (!(L.active || byLayer()) || layerIdOf(a.key) === layerIdOf(b.key));

function layersData() {
  const guids = new Map(L.list.map((l) => [l.id, []]));
  for (const m of L.members.values()) if (m.guid && guids.has(m.layerId)) guids.get(m.layerId).push(m.guid);
  return L.list.map((l) => ({ ...l, guids: guids.get(l.id) }));
}

const layersKey = () => `mt-seq-layers:${S.project ? S.project.id : "none"}`;
function saveLayers() {
  try { localStorage.setItem(layersKey(), JSON.stringify({ v: 1, active: L.active, playScope: L.playScope, layers: layersData() })); }
  catch { toast("Your browser couldn't save the layers. Use Save layers to file to keep them.", true); }
}

function setLayers(data) {
  L.list = data.map((d) => ({ ...newLayer(String(d.name), d.color), ...(d.id ? { id: String(d.id) } : {}), ...(d.prefix ? { prefix: String(d.prefix) } : {}) }));
  L.members = new Map();
  data.forEach((d, i) => (d.guids || []).forEach((guid) => { const key = guidKey(guid); if (key) L.members.set(key, { key, guid, modelId: "", runtimeId: undefined, layerId: L.list[i].id }); }));
  L.hidden.clear();
}

function restoreLayers() {
  const d = store.get(layersKey(), null);
  if (d && Array.isArray(d.layers)) {
    setLayers(d.layers);
    L.active = layerById(d.active) ? d.active : "";
    L.playScope = d.playScope === "steps" || layerById(d.playScope) ? d.playScope : "layers";
  } else L.list = DEFAULT_LAYERS.map(([n, c]) => newLayer(n, c));
}

function renderLayers() {
  const counts = new Map(L.list.map((l) => [l.id, { n: 0, missing: 0 }]));
  for (const m of L.members.values()) { const c = counts.get(m.layerId); if (c) { c.n++; if (m.runtimeId === undefined) c.missing++; } }
  const stepCount = new Map();
  for (const s of layerSteps([...S.items.values()])) stepCount.set(s.layerId, (stepCount.get(s.layerId) || 0) + 1);
  $("#lay-list").innerHTML = L.list.map((l, i) => {
    const c = counts.get(l.id), off = c.n ? "" : "disabled", hid = L.hidden.has(l.id);
    return `<div class="layer${l.id === L.active ? " active" : ""}${hid ? " off" : ""}" data-layer="${esc(l.id)}">
      <div class="layer-top">
        <input type="color" data-f="color" value="${esc(l.color)}" aria-label="Colour of ${esc(l.name)}" title="Layer colour" />
        <input data-f="name" value="${esc(l.name)}" aria-label="Layer name" title="Click to rename" />
        <span class="muted small">${c.n} obj · ${stepCount.get(l.id) || 0} steps${c.missing ? ` · <span class="warn" title="Not found in the loaded models">${c.missing} n/a</span>` : ""}</span>
        <button class="linkbtn" data-act="up" title="Build earlier" aria-label="Move ${esc(l.name)} up" ${i ? "" : "disabled"}>▲</button>
        <button class="linkbtn" data-act="down" title="Build later" aria-label="Move ${esc(l.name)} down" ${i < L.list.length - 1 ? "" : "disabled"}>▼</button>
        <button class="linkbtn" data-act="delete" title="Delete layer" aria-label="Delete ${esc(l.name)}">✕</button>
      </div>
      <div class="layer-btns">
        <button class="btn sm" data-act="add" title="Put the objects selected in the 3D view on this layer">+ Selected</button>
        <button class="btn sm" data-act="select" title="Select every object on this layer in the 3D view" ${off}>Select</button>
        <button class="btn sm" data-act="only" title="Show only this layer" ${off}>Only</button>
        <button class="btn sm" data-act="hide" ${off}>${hid ? "Show" : "Hide"}</button>
        <button class="btn sm primary" data-act="sequence" title="Record the order of this layer">Sequence ›</button>
      </div>
    </div>`;
  }).join("") || `<div class="muted small">No layers. Add one below.</div>`;
  const opt = (v, t, cur) => `<option value="${esc(v)}" ${v === cur ? "selected" : ""}>${esc(t)}</option>`;
  $("#rec-layer").innerHTML = opt("", "Whole model (no layer)", L.active) + L.list.map((l) => opt(l.id, l.name, L.active)).join("");
  $("#play-scope").innerHTML = opt("layers", "All layers, one after another", L.playScope) + opt("steps", "All layers together, by step number", L.playScope) + L.list.map((l) => opt(l.id, `Only ${l.name}`, L.playScope)).join("");
  $("#play-scope-row").hidden = !L.members.size;
  const target = $("#lay-target").value;
  $("#lay-target").innerHTML = L.list.map((l) => opt(l.id, l.name, target)).join("");
  $("#rec-solo-row").hidden = !L.active;
}

/** Layers or their contents changed: save, and redraw everything that depends on them. */
function layersChanged() {
  S.play.painted = -1;
  if (L.active && !layerById(L.active)) L.active = "";
  if (!["layers", "steps"].includes(L.playScope) && !layerById(L.playScope)) L.playScope = "layers";
  saveLayers(); renderLayers(); renderList();
}

/** Point the Record tab at the active layer: its prefix and its next step number. */
function syncRecordScope() {
  const l = layerById(L.active);
  S.holdN = null; S.lastStepKeys = []; $("#rec-nextstep").disabled = true;
  $("#rec-phase").value = l ? l.prefix : S.settings.phase;
  $("#rec-next").value = maxOrder() + 1;
  updatePreview();
}

async function setActiveLayer(id) {
  if (S.recording) await toggleRecording();
  L.active = layerById(id) ? id : "";
  syncRecordScope();
  $("#inspector").hidden = true;
  layersChanged();
}

function assignToLayer(id, objs) {
  let added = 0, moved = 0, noGuid = 0;
  for (const o of objs) {
    const key = objKey(o), was = layerIdOf(key);
    if (was === id) continue;
    was ? moved++ : added++;
    if (!o.guid) noGuid++;
    L.members.set(key, { key, guid: o.guid || "", modelId: o.modelId, runtimeId: o.runtimeId, layerId: id });
  }
  return { added, moved, noGuid };
}

function reportAssign(id, objs) {
  const r = assignToLayer(id, objs);
  layersChanged();
  const n = r.added + r.moved;
  toast(!n ? `Already on ${layerById(id).name}` : `${n} object${n === 1 ? "" : "s"} put on ${layerById(id).name}` + (r.moved ? ` (${r.moved} moved from another layer)` : "") + (r.noGuid ? ` · ${r.noGuid} have no GUID, so they won't be saved` : ""), r.noGuid > 0);
}

async function selectedByModel() {
  const out = {};
  for (const mo of await S.viewer.getSelection()) if ((mo.objectRuntimeIds || []).length) (out[mo.modelId] ||= []).push(...mo.objectRuntimeIds);
  return out;
}

async function layerAction(id, act) {
  const l = layerById(id);
  if (!l) return;
  const i = L.list.indexOf(l);
  if (act === "sequence") { await setActiveLayer(id); return showTab("record"); }
  if (act === "up" || act === "down") {
    const j = i + (act === "up" ? -1 : 1);
    if (!L.list[j]) return;
    [L.list[i], L.list[j]] = [L.list[j], L.list[i]];
    return layersChanged();
  }
  if (act === "delete") {
    const n = layerMembers(id).length;
    if (n && !(await askConfirm(`Delete the ${l.name} layer?`, `Its ${n} objects go back to having no layer. Their recorded steps are kept.`))) return;
    if (S.recording && L.active === id) await toggleRecording();
    for (const m of layerMembers(id)) L.members.delete(m.key);
    L.list = L.list.filter((x) => x !== l);
    L.hidden.delete(id);
    const wasActive = L.active === id;
    layersChanged();
    if (wasActive) syncRecordScope();
    return;
  }
  if (S.recording) return toast("Stop recording first", true);
  if (act === "add") {
    const sel = await selectedByModel();
    if (!Object.keys(sel).length) return toast("Select objects in the 3D view first");
    return reportAssign(id, await S.viewer.identify(sel));
  }
  const objs = loaded(layerMembers(id));
  if (!objs.length) return toast(`No ${l.name} objects in the loaded models`, true);
  if (act === "select") {
    await S.viewer.setSelection(groupByModel(objs), "set");
    return toast(`${objs.length} ${l.name} object${objs.length === 1 ? "" : "s"} selected`);
  }
  stopPlay(); S.play.painted = -1;
  if (act === "only") {
    await showOnly(objs);
    L.hidden = new Set(L.list.filter((x) => x.id !== id).map((x) => x.id));
  } else if (act === "hide") {
    const show = L.hidden.has(id);
    await S.viewer.setState(groupByModel(objs), { visible: show });
    show ? L.hidden.delete(id) : L.hidden.add(id);
  }
  renderLayers();
}

async function colorLayers() {
  if (S.recording) return toast("Stop recording first", true);
  if (!L.members.size) return toast("Put some objects on a layer first");
  stopPlay(); S.play.painted = -1;
  await S.viewer.resetAll();
  for (const l of L.list) await S.viewer.setState(groupByModel(loaded(layerMembers(l.id))), { color: hexToRgba(l.color), opacity: 1 });
}

function addLayer() {
  const name = $("#lay-new").value.trim();
  if (!name) return toast("Type a name for the layer");
  if (L.list.some((l) => l.name.toLowerCase() === name.toLowerCase())) return toast(`There's already a ${name} layer`, true);
  L.list.push(newLayer(name, PHASE_COLORS[L.list.length % PHASE_COLORS.length]));
  $("#lay-new").value = "";
  layersChanged();
}

function editLayer(id, field, value) {
  const l = layerById(id);
  if (!l) return;
  if (field === "name") {
    const name = value.trim();
    if (!name || L.list.some((x) => x !== l && x.name.toLowerCase() === name.toLowerCase())) { toast(name ? `There's already a ${name} layer` : "A layer needs a name", true); return renderLayers(); }
    if (l.prefix === layerPrefix(l.name)) l.prefix = layerPrefix(name);
    l.name = name;
    if (L.active === id) { $("#rec-phase").value = l.prefix; updatePreview(); }
  } else l.color = value;
  layersChanged();
}

async function unassignSelected() {
  if (S.recording) return toast("Stop recording first", true);
  const sel = await S.viewer.identify(await selectedByModel());
  const n = sel.filter((o) => L.members.delete(objKey(o))).length;
  layersChanged();
  toast(n ? `${n} object${n === 1 ? "" : "s"} taken off their layer` : "None of the selected objects are on a layer");
}

/* ---- add by property ---- */

function fillLayerProps() {
  const sel = $("#lay-prop"), cur = sel.value || "MT.Type";
  const paths = [...new Set([...S.settings.columns, "MT.Type", ...(S.modelProps || []).map((e) => `${e.set}.${e.prop}`)])];
  sel.innerHTML = `<option value="@class">Object class (IfcBeam, IfcWall…)</option>` + paths.map((p) => `<option ${p === cur ? "selected" : ""}>${esc(p)}</option>`).join("");
  if (cur === "@class") sel.value = cur;
}

async function readLayerValues() {
  const path = $("#lay-prop").value, box = $("#lay-values"), btn = $("#lay-read");
  btn.disabled = true; $("#lay-prop-add").hidden = true; box.innerHTML = "Reading the model…";
  try {
    const all = await S.viewer.getAllObjectIds();
    const total = all.reduce((a, m) => a + m.ids.length, 0);
    const values = new Map(); let done = 0;
    for (const m of all) for (let i = 0; i < m.ids.length; i += 200) {
      const part = m.ids.slice(i, i + 200);
      for (const o of (await S.viewer.api.viewer.getObjectProperties(m.modelId, part).catch(() => [])) || []) {
        const v = path === "@class" ? o.class : findProperty(o, [path]);
        if (!v) continue;
        if (!values.has(v)) values.set(v, {});
        (values.get(v)[m.modelId] ||= []).push(o.id);
      }
      done += part.length;
      box.textContent = `Reading the model… ${done} / ${total} objects`;
    }
    L.values = values;
    const n = (g) => Object.values(g).reduce((a, x) => a + x.length, 0);
    box.innerHTML = [...values.keys()].sort(naturalCompare).map((v) => `<label class="chk"><input type="checkbox" value="${esc(v)}" /> ${esc(v)} <span class="muted">(${n(values.get(v))})</span></label>`).join("") || `No objects have ${esc(path)}. Try another property.`;
    $("#lay-prop-add").hidden = !values.size;
  } finally { btn.disabled = false; }
}

function tickedObjects() {
  const out = {};
  for (const cb of $$("#lay-values input:checked")) for (const [m, ids] of Object.entries((L.values && L.values.get(cb.value)) || {})) (out[m] ||= []).push(...ids);
  return out;
}

async function addTicked() {
  const objs = tickedObjects(), id = $("#lay-target").value;
  if (!Object.keys(objs).length) return toast("Tick at least one value");
  if (!id) return toast("Add a layer first", true);
  reportAssign(id, await S.viewer.identify(objs));
  $$("#lay-values input:checked").forEach((c) => (c.checked = false));
}

/* ---- layers file ---- */

function saveLayersFile() {
  if (!L.members.size) return toast("Put some objects on a layer first");
  const name = (S.project && S.project.name ? S.project.name : "project").replace(/[^\w-]+/g, "_");
  download(`layers_${name}.json`, JSON.stringify({ type: "mt-layers", v: 1, layers: layersData() }, null, 1), "application/json");
}

async function loadLayersFile(file) {
  let d = null;
  try { d = JSON.parse(await file.text()); } catch { /* reported below */ }
  if (!d || d.type !== "mt-layers" || !Array.isArray(d.layers) || !d.layers.every((l) => l && l.name && /^#[0-9a-f]{6}$/i.test(l.color))) return toast("That isn't a layers file saved from MT_Sequencer", true);
  if (L.members.size && !(await askConfirm("Replace your layers with the ones in this file?", "Recorded steps are kept."))) return;
  if (S.recording) await toggleRecording();
  setLayers(d.layers);
  L.active = ""; L.playScope = "layers";
  await resolveRuntimeIds();
  syncRecordScope(); layersChanged();
  toast(`Loaded ${L.list.length} layers, ${loaded([...L.members.values()]).length} of ${L.members.size} objects found in the model`);
}

/* ============================== items ============================== */

const colLabel = (path) => path.slice(path.lastIndexOf(".") + 1) || path;

/** Read the configured table columns from an object's viewer properties. */
function readColumns(props) {
  const out = {};
  for (const path of S.settings.columns) out[path] = props ? findProperty(props, [path]) : "";
  return out;
}

const needsColumns = (it) => S.settings.columns.some((c) => !it.cols || !(c in it.cols));

function upsertItem(obj, patch) {
  const key = obj.key || `rt:${obj.modelId}:${obj.runtimeId}`;
  let it = S.items.get(key);
  if (!it) {
    it = { key, guid: obj.guid || "", modelId: obj.modelId, runtimeId: obj.runtimeId, mark: obj.mark || "", name: obj.name || "",
      seqId: "", order: NaN, phase: "", date: "", source: "", dirty: false };
    S.items.set(key, it);
  }
  if (obj.modelId) it.modelId = obj.modelId;
  if (obj.runtimeId !== undefined) it.runtimeId = obj.runtimeId;
  if (obj.mark && !it.mark) it.mark = obj.mark;
  if (obj.name && !it.name) it.name = obj.name;
  if (obj.props) it.cols = { ...(it.cols || {}), ...readColumns(obj.props) };
  Object.assign(it, patch);
  if (it.modelId && it.runtimeId !== undefined) S.ridIndex.set(ridKey(it.modelId, it.runtimeId), key);
  return it;
}

function removeItem(key) {
  const it = S.items.get(key);
  if (!it) return;
  S.ridIndex.delete(ridKey(it.modelId, it.runtimeId));
  S.items.delete(key);
}

/** Highest step number in the layer being sequenced (or in the whole model). */
function maxOrder() {
  let m = 0;
  for (const it of scopeItems()) if (Number.isFinite(it.order) && it.order > m) m = it.order;
  return m;
}

/* ============================== render ============================== */

function refreshStats() {
  const items = [...S.items.values()];
  const steps = allSteps();
  $("#stat-objects").textContent = items.length;
  $("#stat-steps").textContent = steps.length;
  updatePreview();
}

function updatePreview() {
  const n = S.holdN || Number($("#rec-next").value) || 1;
  $("#rec-preview").value = formatSeqId($("#rec-template").value, { phase: $("#rec-phase").value, n });
}

const LIST_LIMIT = 400;
function renderList() {
  const q = $("#list-filter").value.trim().toLowerCase();
  const steps = listSteps();
  const rows = [];
  steps.forEach((s, si) => {
    for (const it of s.items) {
      if (q && !`${it.seqId} ${it.mark} ${it.name} ${Object.values(it.cols || {}).join(" ")}`.toLowerCase().includes(q)) continue;
      rows.push([si + 1, it]);
    }
  });
  $("#seq-table thead tr").innerHTML = `<th></th><th>Step</th><th>Name</th>${S.settings.columns.map((c) => `<th title="${esc(c)}">${esc(colLabel(c))}</th>`).join("")}<th></th>`;
  const tb = $("#seq-table tbody");
  let prevN = 0;
  tb.innerHTML = rows.slice(0, LIST_LIMIT).map(([n, it]) => {
    const first = n !== prevN; prevN = n;
    return `
    <tr data-key="${esc(it.key)}" data-step="${n}" class="${S.selectedKeys.has(it.key) ? "sel " : ""}${n % 2 ? "odd" : "even"}${first ? " step-start" : ""}">
      <td class="grip" data-drag="item" title="Drag to move this object (or all selected rows)">⋮⋮</td>
      <td class="stepno${first ? " handle" : ""}" ${first ? `data-drag="step" title="${esc(it.seqId)} · drag to move the whole step"` : `title="${esc(it.seqId)}"`}>${first ? n : ""}</td>
      <td title="${esc([it.name, it.mark && "Mark " + it.mark].filter(Boolean).join(" · "))}">${esc(it.name)}</td>
      ${S.settings.columns.map((c) => { const v = (it.cols || {})[c] || ""; return `<td title="${esc(v)}">${v ? esc(v) : '<span class="muted">—</span>'}</td>`; }).join("")}
      <td>${it.runtimeId === undefined ? '<span class="src" title="Not found in the loaded models">n/a</span>' : ""}</td>
    </tr>`;
  }).join("");
  $("#list-more").textContent = rows.length > LIST_LIMIT ? `Showing first ${LIST_LIMIT} of ${rows.length} — use the filter.` : rows.length ? "" : L.active ? `No steps on ${layerById(L.active).name} yet.` : "No sequenced objects yet.";
  refreshStats();
}

function showInspector(objs, note = "") {
  const card = $("#inspector");
  if (!objs.length) { card.hidden = true; return; }
  const first = objs[0];
  const it = S.items.get(first.key);
  const layer = layerById(layerIdOf(objKey(first)));
  card.hidden = false;
  card.innerHTML = `
    <div class="big-id">${esc(it && it.seqId ? it.seqId : "Not sequenced")}</div>
    <div>${esc(first.mark || "(no mark)")} · ${esc(first.name || "")}${objs.length > 1 ? ` <span class="muted">+${objs.length - 1} more</span>` : ""}</div>
    ${layer ? `<div class="small">Layer: <b>${esc(layer.name)}</b></div>` : ""}
    <div class="muted small">${first.guid ? "GUID " + esc(first.guid) : '<span class="bad">No GUID: this object can only be matched by Mark</span>'}</div>
    ${note ? `<div>${note}</div>` : ""}`;
}

/* ============================== viewer events ============================== */

async function describe(byModel) {
  const out = [];
  for (const [modelId, ids] of Object.entries(byModel)) {
    out.push(...(await S.viewer.describe(modelId, ids, S.settings.markPaths, S.settings.namePaths)));
  }
  return out;
}

let selBusy = Promise.resolve();
function onSelectionChanged(sel, args) {
  // serialise handling so rapid clicks are recorded in order
  selBusy = selBusy.then(() => handleSelection(sel || [], args)).catch((e) => { console.error(e); toast(e.message, true); });
}

async function handleSelection(sel, args) {
  const cur = new Set();
  const added = {};
  for (const mo of sel) {
    for (const rid of mo.objectRuntimeIds || []) {
      const k = ridKey(mo.modelId, rid);
      cur.add(k);
      if (!S.lastSel.has(k)) (added[mo.modelId] ||= []).push(rid);
    }
  }
  S.lastSel = cur;
  S.selectedKeys = new Set([...cur].map((k) => S.ridIndex.get(k)).filter(Boolean));
  if (args && args.origin && args.origin.isSelf) { renderList(); return; }
  if (!Object.keys(added).length) { renderList(); return; }

  const objs = await describe(added);
  if (S.recording) await recordObjects(objs);
  else if ($("#auto-assign").checked && S.schedule && S.schedule.records) await autoAssign(objs);
  else showInspector(objs);
  if (!$("#prop-picker").hidden) showPropPicker(objs[0]);
  renderList();
}

/* ============================== phase 1: record ============================== */

async function recordObjects(objs) {
  let elsewhere = 0;
  if (L.active) {
    // within a layer: objects on another layer are left alone, objects on no layer join this one
    const other = objs.filter((o) => { const l = layerIdOf(objKey(o)); return l && l !== L.active; });
    elsewhere = other.length;
    objs = objs.filter((o) => !other.includes(o));
    if (!objs.length) return showInspector(other, `<span class="warn">Not recorded: this is on the ${esc(layerById(layerIdOf(objKey(other[0]))).name)} layer, and you're sequencing ${esc(layerById(L.active).name)}.</span>`);
    const joined = assignToLayer(L.active, objs);
    if (joined.added) { saveLayers(); renderLayers(); }
  }
  const reseq = $("#rec-reseq").checked;
  const fresh = [], already = [];
  for (const o of objs) {
    const ex = S.items.get(o.key || `rt:${o.modelId}:${o.runtimeId}`);
    (ex && ex.seqId && !reseq ? already : fresh).push(o);
  }
  if (!fresh.length) {
    const ex = S.items.get(objKey(already[0]));
    showInspector(already, `<span class="warn">Already sequenced as ${esc(ex.seqId)} — tick "Re-sequence" to move it.</span>`);
    return;
  }
  const hold = $("#rec-hold").checked;
  const n = hold && S.holdN ? S.holdN : Number($("#rec-next").value) || maxOrder() + 1;
  const phase = $("#rec-phase").value.trim();
  const seqId = formatSeqId($("#rec-template").value, { phase, n });
  for (const o of fresh) upsertItem(o, { seqId, order: n, phase, source: "click", dirty: true });

  if (hold) { S.holdN = n; $("#rec-nextstep").disabled = false; }
  else $("#rec-next").value = n + 1;

  // visual: previous latest -> recorded colour, this step -> highlight
  const prev = S.lastStepKeys.map((k) => S.items.get(k)).filter(Boolean).filter((i) => i.order !== n && inScope(i));
  await S.viewer.setState(groupByModel(prev), { color: RECORDED, visible: true });
  const now = scopeItems().filter((i) => i.order === n);
  await S.viewer.setState(groupByModel(now), { color: hl(), visible: true });
  S.lastStepKeys = now.map((i) => i.key);

  const noGuid = fresh.filter((o) => !o.guid).length;
  showInspector(fresh, `<span class="ok">✓ Assigned step ${n}</span>${already.length ? ` <span class="muted">(${already.length} already sequenced, skipped)</span>` : ""}${elsewhere ? ` <span class="muted">(${elsewhere} on other layers, skipped)</span>` : ""}${noGuid ? ` <span class="bad">${noGuid} without GUID</span>` : ""}`);
  S.viewer.status(`Recorded ${seqId}`);
  persist(); renderLayers();
}

async function toggleRecording() {
  S.recording = !S.recording;
  const b = $("#rec-toggle");
  b.textContent = S.recording ? "■ Stop recording" : "● Start recording";
  b.classList.toggle("recording", S.recording);
  stopPlay();
  S.play.painted = -1;
  if (S.recording) {
    // start from an empty selection, so clicking an object that was already selected (e.g. with a layer's Select button) counts
    await S.viewer.setSelection({}, "set").catch(() => {});
    S.lastSel = new Set();
    if (!Number($("#rec-next").value) || Number($("#rec-next").value) <= maxOrder()) $("#rec-next").value = maxOrder() + 1;
    await S.viewer.resetAll();
    const objs = L.active ? loaded(layerMembers(L.active)) : [];
    if (objs.length && $("#rec-solo").checked) await showOnly(objs);
    await S.viewer.setState(groupByModel(scopeItems()), { color: RECORDED });
    toast(L.active ? `Recording ${layerById(L.active).name}: click objects in erection order` : "Recording — click objects in erection order");
  } else {
    S.holdN = null; $("#rec-nextstep").disabled = true;
    await S.viewer.resetAll();
    toast("Recording stopped");
  }
  updatePreview();
}

function nextHeldStep() {
  if (S.holdN) $("#rec-next").value = S.holdN + 1;
  S.holdN = null;
  $("#rec-nextstep").disabled = true;
  updatePreview();
  toast("Next clicks start a new step");
}

async function undoLastStep() {
  const clickItems = scopeItems().filter((i) => i.source === "click" && Number.isFinite(i.order));
  if (!clickItems.length) return toast("Nothing to undo");
  const last = Math.max(...clickItems.map((i) => i.order));
  const gone = clickItems.filter((i) => i.order === last);
  await S.viewer.setState(groupByModel(gone), { color: "reset" });
  gone.forEach((i) => removeItem(i.key));
  $("#rec-next").value = last;
  if (S.holdN === last) S.holdN = null;
  toast(`Removed step ${last} (${gone.length} object${gone.length > 1 ? "s" : ""})`);
  persist(); renderList(); renderLayers();
}

async function removeSelected() {
  const keys = [...S.selectedKeys];
  if (!keys.length) return toast("Select objects in the 3D view (or rows in the list) first");
  const gone = keys.map((k) => S.items.get(k)).filter(Boolean);
  await S.viewer.setState(groupByModel(gone), { color: "reset" });
  keys.forEach(removeItem);
  toast(`Removed ${gone.length} object(s) from the sequence`);
  persist(); renderList(); renderLayers();
}

function doRenumber() {
  const phase = $("#rec-phase").value.trim(), template = $("#rec-template").value;
  let n = 0;
  if (L.active) {
    const items = scopeItems();
    for (const it of items) if (it.source === "click") it.phase = phase; // steps recorded before the layer existed take its prefix
    n = renumber(items, template, phase);
  } else if (byLayer()) {
    // each layer counts from 1 on its own
    for (const id of [...L.list.map((l) => l.id), ""]) n += renumber([...S.items.values()].filter((i) => layerIdOf(i.key) === id), template, phase);
  } else n = renumber([...S.items.values()], template, phase);
  $("#rec-next").value = maxOrder() + 1;
  S.play.painted = -1;
  toast(`Renumbered ${n} steps`);
  persist(); renderList(); renderLayers();
}

async function clearAll() {
  const l = layerById(L.active);
  if (!(await askConfirm(l ? `Remove every step on the ${l.name} layer?` : "Remove every object from the sequence?", l ? "The objects stay on the layer. Other layers aren't changed." : "Your layers are kept."))) return;
  scopeItems().forEach((i) => removeItem(i.key));
  S.holdN = null; S.play.painted = -1;
  $("#rec-next").value = 1;
  await S.viewer.resetAll();
  persist(); renderList(); renderLayers();
}

/* ============================== phase 2: CSV schedule ============================== */

function loadCsvText(text, name) {
  const { headers, rows } = parseCsv(text);
  if (!headers.length || !rows.length) return toast("That CSV looks empty", true);
  const guess = guessColumns(headers);
  S.schedule = { headers, rows, name };
  $$("#csv-map select[data-col]").forEach((sel) => {
    const col = sel.dataset.col;
    sel.innerHTML = `<option value="">— none —</option>` + headers.map((h) => `<option ${guess[col] === h ? "selected" : ""}>${esc(h)}</option>`).join("");
  });
  $("#csv-label").innerHTML = `<b>${esc(name)}</b> — ${rows.length} rows · <u>change</u>`;
  $("#csv-map").hidden = false;
  $("#csv-report").hidden = true;
  // nothing sequenced yet -> the only useful choice is to build the sequence from the CSV
  $(`input[name=csv-scope][value=${S.items.size ? "sequence" : "model"}]`).checked = true;
  prepareSchedule();
}

function prepareSchedule() {
  if (!S.schedule) return;
  const map = {};
  $$("#csv-map select[data-col]").forEach((s) => (map[s.dataset.col] = s.value));
  const { records, skipped } = buildSchedule(S.schedule.rows, map);
  const byGuid = new Map(), byMark = new Map();
  for (const r of records) {
    if (r.guid) byGuid.set(guidKey(r.guid), r);
    if (r.mark) { const m = r.mark.toLowerCase(); if (!byMark.has(m)) byMark.set(m, r); }
  }
  Object.assign(S.schedule, { map, records, skipped, byGuid, byMark });
}

function lookupRecord(o) {
  const sc = S.schedule;
  if (!sc || !sc.records) return null;
  if (o.key && sc.byGuid.has(o.key)) return { rec: sc.byGuid.get(o.key), by: "GUID" };
  if (o.mark && sc.byMark.has(o.mark.toLowerCase())) return { rec: sc.byMark.get(o.mark.toLowerCase()), by: "Mark" };
  return null;
}

/** "Select object → assign the correct sequence" */
async function autoAssign(objs) {
  const hits = [], misses = [];
  for (const o of objs) {
    const m = lookupRecord(o);
    if (!m) { misses.push(o); continue; }
    const r = m.rec;
    upsertItem(o, { seqId: r.seqId, order: Number.isFinite(r.order) ? r.order : NaN, phase: r.phase, date: r.date, extra: r.raw, source: "csv", dirty: true });
    hits.push([o, m]);
  }
  await S.viewer.setState(groupByModel(hits.map(([o]) => o)), { color: hl() });
  const card = $("#auto-card");
  card.hidden = false;
  card.innerHTML = hits.length
    ? `<div class="big-id">${esc(hits[0][1].rec.seqId)}</div>
       <div class="ok">✓ ${hits.length} object(s) assigned from schedule (matched by ${hits[0][1].by}, CSV line ${hits[0][1].rec.line})</div>`
       + (misses.length ? `<div class="bad">${misses.length} not in schedule: ${esc(misses.map((m) => m.mark || m.guid).slice(0, 5).join(", "))}</div>` : "")
    : `<div class="bad">No schedule row for ${esc(objs[0].mark || objs[0].guid || "this object")}</div>`;
  showInspector(objs);
  persist();
}

async function buildMarkIndex(progress) {
  if (S.markIndex) return S.markIndex;
  const all = await S.viewer.getAllObjectIds();
  const total = all.reduce((a, m) => a + m.ids.length, 0);
  const out = [];
  let done = 0;
  for (const m of all) {
    for (let i = 0; i < m.ids.length; i += 500) {
      const part = m.ids.slice(i, i + 500);
      const objs = await S.viewer.describe(m.modelId, part, S.settings.markPaths, S.settings.namePaths);
      for (const o of objs) { delete o.props; if (o.mark || o.key) out.push(o); }
      done += part.length;
      progress && progress(done, total);
    }
  }
  S.markIndex = out;
  return out;
}

async function matchCsv() {
  prepareSchedule();
  const sc = S.schedule;
  if (!sc.map.seqId) return toast("Choose the Sequence ID column", true);
  if (!sc.map.guid && !sc.map.mark) return toast("Choose a GUID and/or Mark column", true);
  const scope = $("input[name=csv-scope]:checked").value;
  const rep = $("#csv-report");
  rep.hidden = false; rep.innerHTML = "Matching the schedule to the model…";

  let objects = [...S.items.values()].map((i) => ({ ...i }));
  if (scope === "model") {
    // 1) GUID rows: ask the viewer directly (fast)
    const guidRows = sc.records.filter((r) => r.guid);
    if (guidRows.length) {
      const found = await S.viewer.resolveGuids(guidRows.map((r) => r.guid), S.models);
      for (const [key, f] of found) if (!S.items.has(key)) objects.push({ key, guid: f.guid, modelId: f.modelId, runtimeId: f.runtimeId, mark: "" });
    }
    // 2) Mark rows not resolved by GUID: index marks across the model
    const needMarks = sc.records.some((r) => r.mark && !(r.guid && objects.some((o) => o.key === guidKey(r.guid))));
    if (needMarks) {
      const idx = await buildMarkIndex((d, t) => (rep.innerHTML = `Reading marks from model… ${d} / ${t}`));
      const have = new Set(objects.map((o) => o.key));
      for (const o of idx) if (!have.has(o.key)) objects.push(o);
    }
  }
  const res = matchSchedule(sc.records, objects);
  const objByKey = new Map(objects.map((o) => [o.key, o]));
  let changed = 0, added = 0, same = 0;
  for (const a of res.assignments) {
    const ex = S.items.get(a.objKey);
    if (!ex) added++;
    else if (ex.seqId !== a.rec.seqId) changed++;
    else same++;
  }
  const covered = new Set(res.assignments.map((a) => a.objKey));
  const notInCsv = [...S.items.values()].filter((i) => !covered.has(i.key));
  sc.match = { ...res, objByKey };

  return { res, changed, added, same, notInCsv, scope, rows: sc.records.length, skipped: sc.skipped };
}

function applyCsv() {
  const m = S.schedule && S.schedule.match;
  if (!m) return;
  let n = 0;
  for (const a of m.assignments) {
    const o = m.objByKey.get(a.objKey);
    const r = a.rec;
    const ex = S.items.get(a.objKey);
    const order = Number.isFinite(r.order) ? r.order : NaN;
    if (ex && ex.seqId === r.seqId && (ex.order === order || (isNaN(ex.order) && isNaN(order))) && ex.phase === r.phase && ex.date === r.date) { ex.extra = r.raw; continue; }
    upsertItem(o, { seqId: r.seqId, order, phase: r.phase || (ex && ex.phase) || "", date: r.date, extra: r.raw, source: "csv", dirty: true });
    n++;
  }
  // items without a numeric order sort by ID; give click items their order back if CSV had none
  if ($("#play-built").value === "data") fillColorBy();
  persist(); renderList();
  fillMissingMarks().then(() => { persist(); renderList(); }).catch(console.warn);
  return n;
}

/** One step: match the schedule, apply it, report what happened, and offer Undo. */
async function applySchedule() {
  const btn = $("#csv-apply");
  btn.disabled = true;
  try {
    const scope = $("input[name=csv-scope]:checked").value;
    if (scope === "sequence" && !S.items.size) {
      const rep = $("#csv-report"); rep.hidden = false;
      rep.innerHTML = `<div class="warn">Your sequence is empty, so there's nothing to update. Choose <b>Every matching object in the loaded models</b> to build the sequence from this CSV.</div>`;
      return;
    }
    const m = await matchCsv();
    if (!m) return;
    const before = new Map([...S.items].map(([k, v]) => [k, { ...v }]));
    const nextBefore = $("#rec-next").value;
    applyCsv();
    S.undoSchedule = { before, nextBefore };
    renderScheduleReport(m);
  } finally { btn.disabled = false; }
}

function undoSchedule() {
  const u = S.undoSchedule;
  if (!u) return;
  S.items = new Map([...u.before].map(([k, v]) => [k, { ...v }]));
  S.ridIndex.clear();
  for (const it of S.items.values()) if (it.modelId && it.runtimeId !== undefined) S.ridIndex.set(ridKey(it.modelId, it.runtimeId), it.key);
  $("#rec-next").value = u.nextBefore;
  S.undoSchedule = null;
  S.play.painted = -1;
  persist(); renderList();
  $("#csv-report").innerHTML = `<div>Schedule undone. Your sequence is back to how it was before you applied it.</div>`;
  toast("Schedule undone");
}

function renderScheduleReport(m) {
  const { res, changed, added, same, notInCsv, scope, rows, skipped } = m;
  const li = (arr, f) => `<ul>${arr.slice(0, 200).map((x) => `<li>${esc(f(x))}</li>`).join("")}</ul>`;
  const rep = $("#csv-report");
  rep.hidden = false;
  const applied = changed + added;
  const pl = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  rep.innerHTML = `
    <div><b>${applied ? `Applied to ${applied} object${applied === 1 ? "" : "s"}` : "No changes needed"}</b> <span class="muted">from ${pl(rows, "schedule row", "schedule rows")}</span></div>
    <div class="ok">${changed} updated · ${added} newly sequenced · ${same} already matched the CSV</div>
    ${res.unmatched.length ? `<details><summary class="bad">${pl(res.unmatched.length, "row", "rows")} matched no object${scope === "sequence" ? " in your sequence" : ""}</summary>${scope === "sequence" ? `<p class="small">To add these objects, choose <b>Every matching object in the loaded models</b> and apply again.</p>` : ""}${li(res.unmatched, (r) => `line ${r.line}: ${r.guid || r.mark} → ${r.seqId}`)}</details>` : ""}
    ${res.ambiguous.length ? `<details><summary class="warn">${res.ambiguous.length === 1 ? "1 mark matched" : `${res.ambiguous.length} marks matched`} several objects, so all of them got that row</summary><p class="small">Identical pieces often share a mark. Add a GUID column to tell them apart.</p>${li(res.ambiguous, (a) => `${a.rec.mark} → ${a.count} objects`)}</details>` : ""}
    ${skipped.length ? `<details><summary class="warn">${pl(skipped.length, "row", "rows")} skipped</summary>${li(skipped, (r) => `line ${r.line}: ${r.reason}`)}</details>` : ""}
    ${notInCsv.length ? `<details><summary class="muted">${notInCsv.length === 1 ? "1 sequenced object isn't" : `${notInCsv.length} sequenced objects aren't`} in the CSV (left unchanged)</summary>${li(notInCsv, (i) => `${i.seqId} · ${i.mark || i.guid}`)}</details>` : ""}
    <div class="report-actions">${applied ? `<button id="csv-undo" class="btn sm">Undo</button>` : ""}<span class="muted small">Check the result in the Record or Play tab.</span></div>`;
  const u = $("#csv-undo"); if (u) u.onclick = undoSchedule;
  toast(applied ? `Schedule applied to ${applied} objects` : "Schedule applied: no changes needed");
}

/* ============================== playback ============================== */

function phaseColors(steps) {
  const phases = [...new Set(steps.flatMap((s) => s.items.map((i) => i.phase || s.phase || "")))].sort(naturalCompare);
  return new Map(phases.map((p, i) => [p, PHASE_COLORS[i % PHASE_COLORS.length]]));
}

function renderLegend() {
  const el = $("#phase-legend");
  const mode = $("#play-built").value;
  const P = S.play;
  if (mode === "data" && P.scale) {
    const title = `<div class="legend-title">${esc(colorSourceLabel($("#play-colorby").value))}</div>`;
    if (P.scale.kind === "range") {
      const L = P.scale.legend;
      const fmt = (n) => (Math.abs(n) >= 100 ? Math.round(n).toLocaleString() : String(+n.toFixed(2)));
      el.innerHTML = `${title}<div class="ramp"><span>${esc(fmt(L.min))}</span><i style="background:linear-gradient(90deg,${L.stops.join(",")})"></i><span>${esc(fmt(L.max))}</span></div>${L.missing ? `<span style="--c:#9AA3AD">(no value)</span>` : ""}`;
    } else {
      const items = P.scale.legend;
      el.innerHTML = title + items.slice(0, 24).map((l) => `<span style="--c:${l.color}">${esc(l.label)}</span>`).join("") + (items.length > 24 ? `<span class="muted">+${items.length - 24} more</span>` : "");
    }
  } else if (mode === "phase" && P.colors && (P.colors.size > 1 || [...P.colors.keys()][0])) {
    el.innerHTML = [...P.colors].map(([p, c]) => `<span style="--c:${c}">${esc(p || "(no phase)")}</span>`).join("");
  } else el.innerHTML = "";
}

const SEQ_COLOR_SOURCES = [["seq:phase", "Sequence phase"], ["seq:seqId", "Sequence ID"], ["seq:date", "Planned date"]];
function colorSourceLabel(src) {
  if (!src) return "";
  const seq = SEQ_COLOR_SOURCES.find(([v]) => v === src);
  if (seq) return seq[1];
  if (src.startsWith("csv:")) return `Schedule: ${src.slice(4)}`;
  if (src.startsWith("prop:")) return src.slice(5);
  return src;
}

/** Fill the "Colour by" list: schedule (CSV) columns, model properties, sequence values. */
function fillColorBy() {
  const sel = $("#play-colorby");
  const cur = sel.value || S.settings.play.colorBy || "";
  const csvCols = new Set();
  for (const it of S.items.values()) if (it.extra) Object.keys(it.extra).forEach((k) => csvCols.add(k));
  if (S.schedule && S.schedule.headers) S.schedule.headers.forEach((h) => csvCols.add(h));
  const props = new Map((S.modelProps || []).map((e) => [`${e.set}.${e.prop}`, e]));
  for (const c of S.settings.columns) if (!props.has(c)) { const d = c.indexOf("."); props.set(c, { set: d > 0 ? c.slice(0, d) : "Other", prop: d > 0 ? c.slice(d + 1) : c }); }
  const bySet = new Map();
  for (const [path, e] of props) { if (!bySet.has(e.set)) bySet.set(e.set, []); bySet.get(e.set).push([path, e.prop]); }
  const opt = (v, l) => `<option value="${esc(v)}" ${v === cur ? "selected" : ""}>${esc(l)}</option>`;
  sel.innerHTML = [
    `<option value="">Choose data…</option>`,
    `<optgroup label="Schedule (CSV)">${[...csvCols].sort(naturalCompare).map((c) => opt("csv:" + c, c)).join("") || `<option disabled>Load a schedule in the Read tab</option>`}</optgroup>`,
    ...[...bySet.keys()].sort(naturalCompare).map((set) => `<optgroup label="Model: ${esc(set)}">${bySet.get(set).sort((x, y) => naturalCompare(x[1], y[1])).map(([pth, pr]) => opt("prop:" + pth, pr)).join("")}</optgroup>`),
    `<optgroup label="Sequence">${SEQ_COLOR_SOURCES.map(([v, l]) => opt(v, l)).join("")}</optgroup>`,
  ].join("");
  if (cur && !sel.value) sel.insertAdjacentHTML("afterbegin", opt(cur, colorSourceLabel(cur)));
}

function updateColorByUi() {
  const data = $("#play-built").value === "data";
  $("#colorby-row").hidden = !data;
  if (data) {
    fillColorBy();
    if (!S.modelProps && !S.scanningProps && S.viewer.api) {
      S.scanningProps = true;
      scanModelProps().catch(console.warn).finally(() => { S.scanningProps = false; fillColorBy(); });
    }
  }
}

/** Value of a colour source for each item: Map(itemKey -> value). Model properties are read once and cached. */
async function colorValues(items, src) {
  const out = new Map();
  if (src.startsWith("prop:")) {
    const path = src.slice(5);
    const need = items.filter((i) => !(i.cols && path in i.cols) && i.runtimeId !== undefined && !S.propCache.has(i.key));
    for (const [modelId, ids] of Object.entries(groupByModel(need))) {
      for (let x = 0; x < ids.length; x += 200) {
        const res = await S.viewer.api.viewer.getObjectProperties(modelId, ids.slice(x, x + 200)).catch(() => []);
        for (const o of res || []) { const k = S.ridIndex.get(ridKey(modelId, o.id)); if (k) S.propCache.set(k, o); }
      }
    }
    for (const i of items) out.set(i.key, i.cols && path in i.cols ? i.cols[path] : findProperty(S.propCache.get(i.key), [path]));
  } else {
    for (const i of items) {
      out.set(i.key, src === "seq:phase" ? i.phase : src === "seq:seqId" ? i.seqId : src === "seq:date" ? i.date
        : src.startsWith("csv:") ? (i.extra || {})[src.slice(4)] : undefined);
    }
  }
  return out;
}

/** Everything paint() needs that may take a moment: all object ids (for hiding) and data colours. */
async function ensurePlayData() {
  const P = S.play;
  if ($("#play-built").value === "data") {
    const src = $("#play-colorby").value;
    const mode = $("#play-colorscale").value;
    const items = P.steps.flatMap((st) => st.items);
    const key = `${src}|${mode}|${items.length}`;
    if (!src) { P.scale = null; P.colorKey = null; }
    else if (P.colorKey !== key) {
      P.colorVals = await colorValues(items, src);
      P.scale = colorScale(items.map((i) => P.colorVals.get(i.key)), mode);
      P.colorKey = key;
    }
  }
  renderLegend();
}

function preparePlay() {
  const items = loaded([...S.items.values()]);
  const only = L.members.size && layerById(L.playScope);
  const steps = only ? buildSteps(items.filter((i) => layerIdOf(i.key) === only.id)) : byLayer() ? layerSteps(items) : buildSteps(items);
  S.play.steps = steps;
  S.play.colors = phaseColors(steps);
  S.play.colorKey = null; // data colours are recomputed (model values stay cached)
  renderLegend();
  $("#play-slider").max = Math.max(steps.length, 0);
  if (S.play.k > steps.length) S.play.k = steps.length;
  updatePlayLabel();
}

function updatePlayLabel() {
  const { steps, k } = S.play;
  $("#play-slider").value = Math.max(k, 0);
  if (!steps.length) { $("#play-label").textContent = "—"; $("#play-sub").textContent = "No steps yet — record or load a schedule"; return; }
  if (k <= 0) { $("#play-label").textContent = "Start"; $("#play-sub").textContent = `${steps.length} steps · press ▶`; return; }
  const s = steps[k - 1];
  $("#play-label").textContent = s.seqId;
  $("#play-sub").textContent = `Step ${k} of ${steps.length} · ${s.items.length} object${s.items.length > 1 ? "s" : ""}${s.phase ? " · " + s.phase : ""}${s.date ? " · " + s.date : ""}`;
}

function builtState(item, step) {
  const mode = $("#play-built").value;
  if (mode === "original") return { visible: true, color: "reset" };
  if (mode === "ghost") return ghostState();
  if (mode === "data") {
    const P = S.play;
    if (!P.scale) return { visible: true, color: "reset" };
    return { visible: true, color: hexToRgba(P.scale.colorOf(P.colorVals.get(item.key))), opacity: 1 };
  }
  return { visible: true, color: hexToRgba(S.play.colors.get(item.phase || (step && step.phase) || "") || PHASE_COLORS[0]), opacity: 1 };
}

/** Apply built colours to items, grouping identical states to keep calls few. */
async function paintBuilt(items, stepOf) {
  const groups = new Map();
  for (const it of items) {
    const st = builtState(it, stepOf && stepOf.get(it.key)); const sk = JSON.stringify(st);
    if (!groups.has(sk)) groups.set(sk, { st, items: [] });
    groups.get(sk).items.push(it);
  }
  for (const g of groups.values()) await S.viewer.setState(groupByModel(g.items), g.st);
}

/** Names of a step's objects for the video caption: "Glulam beam ×2", "Column, Beam +3 more". */
function stepNames(items) {
  const counts = new Map();
  for (const it of items) { const n = (it.name || it.mark || "").trim(); if (n) counts.set(n, (counts.get(n) || 0) + 1); }
  const parts = [...counts].map(([n, c]) => (c > 1 ? `${n} ×${c}` : n));
  return parts.length > 2 ? `${parts.slice(0, 2).join(", ")} +${parts.length - 2} more` : parts.join(", ");
}

function updateModeUi() {
  const mode = $("#play-mode").value, preset = mode !== "custom", focus = mode === "focus";
  // a preset fixes some of the choices below; the Custom choice is remembered and comes back with Custom
  const fix = (sel, val) => {
    if (val) { if (!sel.dataset.custom) sel.dataset.custom = sel.value; sel.value = val; }
    else if (sel.dataset.custom) { sel.value = sel.dataset.custom; delete sel.dataset.custom; }
    sel.disabled = !!val;
  };
  fix($("#play-future"), preset && "hidden");
  fix($("#play-unseq"), preset && "hidden");
  fix($("#play-built"), focus && "ghost");
  $("#mode-note").hidden = !preset;
  $("#mode-note").textContent = focus
    ? "The current step is highlighted. Past steps are ghosted, and future steps and unsequenced objects are hidden."
    : "Everything starts hidden. Each step adds its objects (highlighted), earlier steps stay shown, and future steps and unsequenced objects stay hidden.";
  updateGhostUi();
}

function updateGhostUi() {
  const used = ["#play-future", "#play-unseq", "#play-built"].some((s) => $(s).value === "ghost");
  $("#ghost-row").hidden = !used;
  $("#play-ghost-val").textContent = `${$("#play-ghost").value}%`;
}

/** Camera settings for "Zoom to each step". */
function zoomOptions() {
  const pl = S.settings.play;
  return {
    factor: Number($("#play-zoomfactor").value) || 2,
    animationTime: !S.exporting && $("#play-move").value === "glide" ? 500 : 0, // video export always cuts
    angle: $("#play-angle").value === "saved" && pl.savedAngle ? pl.savedAngle : null,
  };
}

function updateAngleInfo() {
  const a = S.settings.play.savedAngle;
  const on = $("#play-zoom").checked;
  $("#zoom-opts").hidden = !on;
  $("#play-previewangle").disabled = !a;
  $("#angle-info").textContent = a
    ? `Angle saved ${new Date(a.savedAt).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}${a.forward ? "" : " (view direction unknown; using the viewer's own fit)"}`
    : "No angle saved yet. Orbit the 3D view to the angle you want, then press Save current angle.";
  if ($("#play-angle").value === "saved" && !a) $("#angle-info").textContent = "Saved angle chosen, but none saved yet: using the current view until you save one.";
}

async function saveAngle() {
  const a = await S.viewer.getAngle();
  if (!a) return toast("Couldn't read the 3D view's camera", true);
  a.savedAt = Date.now();
  S.settings.play.savedAngle = a;
  $("#play-angle").value = "saved";
  saveSettings();
  updateAngleInfo();
  toast("Camera angle saved. Steps are now framed from this angle.");
}

async function previewAngle() {
  const items = [...S.items.values()].filter((i) => i.runtimeId !== undefined);
  if (!items.length) return toast("Sequence some objects first", true);
  await S.viewer.zoomTo(groupByModel(items), { factor: Number($("#play-zoomfactor").value) || 2, animationTime: 0, angle: S.settings.play.savedAngle || null });
}

async function paint(k) {
  await ensurePlayData();
  const { steps } = S.play;
  const v = S.viewer;
  const future = $("#play-future").value === "ghost" ? ghostState() : { visible: false };
  const incremental = S.play.painted >= 0 && k === S.play.painted + 1;
  if (L.hidden.size) { L.hidden.clear(); renderLayers(); }
  if ($("#play-mode").value !== "custom") {
    // Build up from empty: show ONLY steps 1..k (Connect's "show only these"); everything else stays hidden
    const shown = steps.slice(0, Math.max(k, 0)).flatMap((st) => st.items);
    await showOnly(shown);
    if (incremental) {
      if (k - 1 >= 1) await paintBuilt(steps[k - 2].items, new Map(steps[k - 2].items.map((i) => [i.key, steps[k - 2]])));
    } else {
      const built = steps.slice(0, Math.max(k - 1, 0));
      await paintBuilt(built.flatMap((st) => st.items), new Map(built.flatMap((st) => st.items.map((i) => [i.key, st]))));
    }
    if (k >= 1) await v.setState(groupByModel(steps[k - 1].items), { visible: true, color: hl(), opacity: 1 });
  } else if (incremental) {
    if (k - 1 >= 1) await paintBuilt(steps[k - 2].items, new Map(steps[k - 2].items.map((i) => [i.key, steps[k - 2]])));
    if (k >= 1) await v.setState(groupByModel(steps[k - 1].items), { visible: true, color: hl(), opacity: 1 });
  } else {
    const unseq = $("#play-unseq").value;
    await v.resetAll();
    if (unseq === "ghost") await v.setAll(ghostState());
    else if (unseq === "hidden") {
      // Trimble Connect's own "show only these": everything not in the sequence is hidden
      const seqItems = steps.flatMap((st) => st.items);
      const ok = await v.isolate(groupByModel(seqItems));
      if (!ok) {
        // fallback: hide each unsequenced object by id, keeping the containers sequenced objects sit in
        if (!S.play.allIds) S.play.allIds = await v.getAllObjectIds();
        const keep = new Set(seqItems.map((i) => ridKey(i.modelId, i.runtimeId)));
        for (const k of await v.ancestors(groupByModel(seqItems))) keep.add(k);
        const hide = {};
        for (const m of S.play.allIds || []) for (const id of m.ids) if (!keep.has(ridKey(m.modelId, id))) (hide[m.modelId] ||= []).push(id);
        await v.setState(hide, { visible: false });
      }
    }
    const fut = steps.slice(Math.max(k, 0)).flatMap((s) => s.items);
    await v.setState(groupByModel(fut), future);
    // built steps, grouped by colour to minimise calls
    const built = steps.slice(0, Math.max(k - 1, 0));
    await paintBuilt(built.flatMap((st) => st.items), new Map(built.flatMap((st) => st.items.map((i) => [i.key, st]))));
    if (k >= 1) await v.setState(groupByModel(steps[k - 1].items), { visible: true, color: hl(), opacity: 1 });
  }
  if (k >= 1 && $("#play-zoom").checked) await v.zoomTo(groupByModel(steps[k - 1].items), zoomOptions());
  S.play.painted = k;
}

/** Show exactly these objects and hide everything else in the loaded models. */
async function showOnly(items) {
  const v = S.viewer;
  if (!S.play.allIds) S.play.allIds = await v.getAllObjectIds();
  if (!items.length) {
    // nothing built yet: hide every object (isolating an empty set, then hiding each object by id)
    await v.isolate(Object.fromEntries((S.play.allIds || []).map((m) => [m.modelId, []])));
    const all = Object.fromEntries((S.play.allIds || []).map((m) => [m.modelId, m.ids]));
    await v.setState(all, { visible: false });
    return;
  }
  const byModel = groupByModel(items);
  if (await v.isolate(byModel)) { await v.setState(byModel, { visible: true }); return; }
  // fallback without isolate: hide all others by id, keep the containers the shown objects sit in
  const keep = new Set(items.map((i) => ridKey(i.modelId, i.runtimeId)));
  for (const a of await v.ancestors(byModel)) keep.add(a);
  const hide = {};
  for (const m of S.play.allIds || []) for (const id of m.ids) if (!keep.has(ridKey(m.modelId, id))) (hide[m.modelId] ||= []).push(id);
  await v.setState(hide, { visible: false });
  await v.setState(byModel, { visible: true });
}

let painting = Promise.resolve();
function goTo(k) {
  const max = S.play.steps.length;
  k = Math.max(0, Math.min(k, max));
  S.play.k = k;
  updatePlayLabel();
  painting = painting.then(() => paint(k)).catch((e) => toast(e.message, true));
  return painting;
}

async function togglePlay() {
  if (S.play.playing) return stopPlay();
  if (S.recording) await toggleRecording();
  preparePlay();
  if (!S.play.steps.length) return toast("No sequenced objects in the loaded models");
  if (S.play.k >= S.play.steps.length) { S.play.k = 0; S.play.painted = -1; }
  S.play.playing = true;
  $("#play-toggle").textContent = "⏸";
  const tick = async () => {
    if (!S.play.playing) return;
    await goTo(Math.max(S.play.k, 0) + 1);
    if (S.play.k >= S.play.steps.length) return stopPlay();
    S.play.timer = setTimeout(tick, Number($("#play-speed").value));
  };
  tick();
}

function stopPlay() {
  S.play.playing = false;
  clearTimeout(S.play.timer);
  $("#play-toggle").textContent = "▶";
}

async function resetView() {
  stopPlay();
  S.play.k = -1; S.play.painted = -1;
  await S.viewer.resetAll();
  updatePlayLabel();
}

/* ============================== video export ============================== */

function downloadBlob(name, blob) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 60000);
}

async function exportVideo() {
  if (S.video && S.video.running) return;
  stopPlay();
  if (S.recording) await toggleRecording();
  preparePlay();
  const steps = S.play.steps;
  if (!steps.length) return toast("No sequenced objects in the loaded models", true);

  const [W, H] = $("#vid-res").value.split("x").map(Number);
  const stepSec = Number($("#vid-step").value);
  const withCaption = $("#vid-caption").checked;
  const projectName = (S.project && S.project.name) || "";
  const now = new Date(); const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`; // local date
  S.video = { running: true, cancelled: false };
  S.exporting = true;
  const ui = (on) => {
    $("#vid-progress").hidden = !on;
    $("#vid-export").disabled = on;
    $$('section[data-tab="play"] .transport .btn, #play-slider').forEach((b) => (b.disabled = on));
  };
  ui(true);
  $("#vid-progress .progress > div").style.width = "0%";
  $("#vid-status").textContent = `Recording ${steps.length} steps…`;
  S.play.painted = -1;
  try {
    const out = await recordSequence({
      size: [W, H], fps: 20, stepSec, introSec: 1, outroSec: 2,
      count: steps.length,
      paint: async (k) => { S.play.k = k; updatePlayLabel(); await paint(k); },
      snapshot: () => S.viewer.snapshot(),
      caption: withCaption ? (k) => {
        const s = steps[k - 1];
        return {
          title: s ? s.seqId : "Start",
          name: s ? stepNames(s.items) : "",
          sub: s ? [`${s.items.length} object${s.items.length > 1 ? "s" : ""}`, s.phase, s.date].filter(Boolean).join("  ·  ") : `${steps.length} steps`,
          right: s ? `Step ${k} / ${steps.length}` : "",
          footer: [projectName, today].filter(Boolean).join("  ·  "),
          progress: k / steps.length,
          accent: S.settings.highlight,
        };
      } : null,
      onProgress: (f, k) => {
        $("#vid-progress .progress > div").style.width = `${Math.round(f * 100)}%`;
        $("#vid-status").textContent = `Recording step ${k} of ${steps.length}…`;
      },
      isCancelled: () => S.video.cancelled,
    });
    const name = `${(projectName || "sequence").replace(/[^\w-]+/g, "_")}_build_sequence.${out.ext}`;
    showVideo(out, name);
  } catch (e) {
    if (e.message === "cancelled") toast("Video export cancelled");
    else { console.error(e); toast("Video export failed: " + e.message, true); }
  } finally {
    S.video.running = false;
    S.exporting = false;
    ui(false);
  }
}

function showVideo(out, name) {
  const url = URL.createObjectURL(out.blob);
  const v = $("#video-preview");
  if (v.dataset.url) URL.revokeObjectURL(v.dataset.url);
  v.src = url; v.dataset.url = url;
  const mb = (out.blob.size / 1048576).toFixed(1);
  $("#video-info").textContent = `${name} · ${mb} MB${out.ext !== "mp4" ? " · this browser could only make a WebM file" : ""}` +
    (window.TC_SEQ_DEMO ? " · downloads are blocked on the demo page; right-click the video to save it." : " · if Download does nothing, right-click the video and choose Save Video As.");
  $("#video-download").onclick = () => downloadBlob(name, out.blob);
  $("#video-modal").hidden = false;
  if (!window.TC_SEQ_DEMO) downloadBlob(name, out.blob);
}

/* ============================== model property scan ============================== */

/**
 * Find every property on the model objects so the dropdowns can offer all of them.
 * Scans the sequenced objects (or, before anything is sequenced, objects from the loaded models).
 */
async function scanModelProps() {
  const status = $("#exp-status");
  // sequenced objects first, then an even spread across every loaded model so all object kinds are seen
  const LIMIT = 1500;
  const byModel = groupByModel([...S.items.values()].filter((i) => i.runtimeId !== undefined));
  const all = await S.viewer.getAllObjectIds();
  const pool = all.reduce((a, m) => a + m.ids.length, 0);
  let room = Math.max(0, LIMIT - Object.values(byModel).reduce((a, ids) => a + ids.length, 0));
  for (const m of all) {
    const share = Math.min(m.ids.length, Math.round(room * (m.ids.length / Math.max(pool, 1))));
    const stride = share ? m.ids.length / share : Infinity;
    const have = new Set(byModel[m.modelId] || []);
    for (let k = 0; k < share; k++) have.add(m.ids[Math.floor(k * stride)]);
    if (have.size) byModel[m.modelId] = [...have];
  }
  const total = Object.values(byModel).reduce((a, ids) => a + ids.length, 0);
  if (status) status.textContent = `Reading properties from ${total} objects…`;
  const found = new Map(); // "Set.Property" -> { set, prop, count }
  let done = 0;
  for (const [modelId, ids] of Object.entries(byModel)) {
    for (let i = 0; i < ids.length; i += 100) {
      const part = ids.slice(i, i + 100);
      const props = await S.viewer.api.viewer.getObjectProperties(modelId, part).catch(() => []);
      for (const o of props || []) for (const ps of o.properties || []) for (const pr of ps.properties || []) {
        const key = `${ps.name}.${pr.name}`;
        const e = found.get(key) || { set: ps.name, prop: pr.name, count: 0 };
        e.count++; found.set(key, e);
      }
      done += part.length;
      if (status) status.textContent = `Reading properties… ${done} / ${total} objects`;
    }
  }
  S.modelProps = [...found.values()].sort((a, b) => naturalCompare(a.set, b.set) || naturalCompare(a.prop, b.prop));
  S.modelPropsFrom = total;
  renderExportCols();
  return S.modelProps;
}

/* ============================== export ============================== */

/* Sequence data columns available for export: [id, CSV header, value(item, step)] */
const SEQ_EXPORT = [
  ["seq:guid", "GUID", (i) => i.guid],
  ["seq:ifc", "IFC_GUID", (i) => { const k = guidKey(i.guid); return /^[0-9a-f]{8}-/.test(k) ? uuidToIfc(k) : ""; }],
  ["seq:mark", "Mark", (i) => i.mark],
  ["seq:name", "Name", (i) => i.name],
  ["seq:seqId", "SequenceID", (i) => i.seqId],
  ["seq:step", "Step", (i, step) => step],
  ["seq:order", "Order", (i, step) => (byLayer() ? step : Number.isFinite(i.order) ? i.order : "")],
  ["seq:phase", "Phase", (i) => i.phase],
  ["seq:date", "PlannedDate", (i) => i.date],
  ["seq:layer", "Layer", (i) => (layerById(layerIdOf(i.key)) || {}).name || ""],
];

function exportCols() {
  if (!S.settings.exportCols) S.settings.exportCols = [...SEQ_EXPORT.map(([id]) => id), ...S.settings.columns.map((c) => "prop:" + c)];
  S.settings.exportCols = S.settings.exportCols.filter((id) => id !== "seq:written"); // column removed in v1.9.2
  return S.settings.exportCols;
}

/** The column chooser: sequence data, then every model property grouped by property set. */
function renderExportCols() {
  const list = $("#exp-list");
  if (!list) return;
  const chosen = new Set(exportCols());
  const q = $("#exp-filter").value.trim().toLowerCase();
  const groups = [["Sequence data", SEQ_EXPORT.map(([id, h]) => [id, h])]];
  const props = new Map((S.modelProps || []).map((e) => [`${e.set}.${e.prop}`, e]));
  for (const c of [...S.settings.columns, ...[...chosen].filter((x) => x.startsWith("prop:")).map((x) => x.slice(5))]) {
    if (!props.has(c)) { const d = c.indexOf("."); props.set(c, { set: d > 0 ? c.slice(0, d) : "Other", prop: d > 0 ? c.slice(d + 1) : c }); }
  }
  const bySet = new Map();
  for (const [path, e] of props) { if (!bySet.has(e.set)) bySet.set(e.set, []); bySet.get(e.set).push(["prop:" + path, e.prop]); }
  for (const set of [...bySet.keys()].sort(naturalCompare)) groups.push([set, bySet.get(set).sort((x, y) => naturalCompare(x[1], y[1]))]);
  list.innerHTML = groups.map(([g, items]) => {
    const shown = items.filter(([id, label]) => !q || `${g} ${label}`.toLowerCase().includes(q));
    if (!shown.length) return "";
    return `<div class="exp-group"><div class="exp-head"><b>${esc(g)}</b><span><button class="linkbtn" data-all="${esc(g)}">All</button> · <button class="linkbtn" data-none="${esc(g)}">None</button></span></div>
      ${shown.map(([id, label]) => `<label class="chk"><input type="checkbox" value="${esc(id)}" ${chosen.has(id) ? "checked" : ""} /> ${esc(label)}</label>`).join("")}</div>`;
  }).join("") || `<div class="muted small">No properties match.</div>`;
  list.dataset.groups = JSON.stringify(groups.map(([g, items]) => [g, items.map(([id]) => id)]));
  $("#exp-count").textContent = `${chosen.size} chosen`;
  $("#exp-status").textContent = S.modelProps ? `${props.size} model properties from ${S.modelPropsFrom} objects.` : "Model properties are read when you open this list.";
}

function setExportCols(ids) {
  // keep a stable order: sequence columns in their set order, then model properties in the order they were picked
  const seqOrder = SEQ_EXPORT.map(([id]) => id);
  const seq = seqOrder.filter((id) => ids.includes(id));
  const prev = exportCols().filter((id) => id.startsWith("prop:") && ids.includes(id));
  const added = ids.filter((id) => id.startsWith("prop:") && !prev.includes(id));
  S.settings.exportCols = [...seq, ...prev, ...added];
  store.set("mt-seq-settings", S.settings);
  renderExportCols();
}

async function exportCsv() {
  const cols = exportCols();
  if (!cols.length) return toast("Choose at least one column to export", true);
  const all = [...S.items.values()];
  if (!all.length) return toast("Nothing sequenced yet", true);
  const btn = $("#export-csv"); btn.disabled = true;
  try {
    // model values not already held for the table columns are read from the viewer
    const needProps = cols.some((c) => c.startsWith("prop:") && !S.settings.columns.includes(c.slice(5)));
    const propsByKey = new Map();
    if (needProps) {
      toast("Reading model properties…");
      for (const [modelId, ids] of Object.entries(groupByModel(all))) {
        for (let i = 0; i < ids.length; i += 200) {
          const part = ids.slice(i, i + 200);
          const res = await S.viewer.api.viewer.getObjectProperties(modelId, part).catch(() => []);
          for (const o of res || []) { const k = S.ridIndex.get(ridKey(modelId, o.id)); if (k) propsByKey.set(k, o); }
        }
      }
    }
    const seqDef = new Map(SEQ_EXPORT.map(([id, h, fn]) => [id, { h, fn }]));
    const headers = cols.map((c) => (seqDef.has(c) ? seqDef.get(c).h : c.slice(5)));
    const rows = [];
    allSteps().forEach((st, si) => st.items.forEach((i) => {
      const r = {};
      cols.forEach((c, idx) => {
        if (seqDef.has(c)) r[headers[idx]] = seqDef.get(c).fn(i, si + 1);
        else { const path = c.slice(5); r[headers[idx]] = ((i.cols || {})[path]) || findProperty(propsByKey.get(i.key), [path]) || ""; }
      });
      rows.push(r);
    }));
    const name = `sequence_${(S.project && S.project.name ? S.project.name : "project").replace(/[^\w-]+/g, "_")}.csv`;
    download(name, "\uFEFF" + toCsv(headers, rows));
    toast(`Exported ${rows.length} rows × ${headers.length} columns`);
  } finally { btn.disabled = false; }
}

/* ============================== settings ============================== */

function loadSettingsUI() {
  const s = S.settings;
  $("#set-mark").value = s.markPaths.join("\n");
  $("#set-name").value = s.namePaths.join("\n");
  $("#set-cols").value = s.columns.join("\n");
  $("#set-hl").value = s.highlight;
  $("#rec-phase").value = s.phase;
  $("#rec-template").value = s.template;
  $("#play-speed").value = s.play.speed; $("#play-future").value = s.play.future;
  $("#play-unseq").value = s.play.unseq; $("#play-built").value = s.play.built; $("#play-zoom").checked = s.play.zoom;
  $("#play-zoomfactor").value = String(s.play.zoomFactor || 2);
  $("#play-angle").value = s.play.zoomAngle || "current"; $("#play-move").value = s.play.zoomMove || "cut";
  $("#play-colorscale").value = s.play.colorScale || "auto";
  $("#play-ghost").value = Math.round((s.play.ghostOpacity ?? 0.15) * 100);
  $("#play-mode").value = s.play.mode || "custom"; updateModeUi();
  updateColorByUi();
  updateAngleInfo();
}

function saveSettings() {
  const s = S.settings;
  s.markPaths = $("#set-mark").value.split("\n").map((x) => x.trim()).filter(Boolean);
  s.namePaths = $("#set-name").value.split("\n").map((x) => x.trim()).filter(Boolean);
  s.columns = $("#set-cols").value.split("\n").map((x) => x.trim()).filter(Boolean);
  s.highlight = $("#set-hl").value;
  if (!L.active) s.phase = $("#rec-phase").value; // a layer's prefix is saved with the layer
  s.template = $("#rec-template").value;
  const choice = (sel) => $(sel).dataset.custom || $(sel).value; // the Custom choice, even while a preset overrides it
  s.play = { speed: Number($("#play-speed").value), future: choice("#play-future"), unseq: choice("#play-unseq"), built: choice("#play-built"), zoom: $("#play-zoom").checked, zoomFactor: Number($("#play-zoomfactor").value) || 2,
    zoomAngle: $("#play-angle").value, zoomMove: $("#play-move").value, savedAngle: (S.settings.play || {}).savedAngle || null,
    colorBy: $("#play-colorby").value || (S.settings.play || {}).colorBy || "", colorScale: $("#play-colorscale").value,
    ghostOpacity: Number($("#play-ghost").value) / 100, mode: $("#play-mode").value };
  S.markIndex = null;
  store.set("mt-seq-settings", s);
}

async function showPropPicker(obj) {
  const box = $("#prop-picker");
  box.hidden = false;
  if (!obj) {
    const sel = await S.viewer.getSelection();
    const byModel = {};
    for (const mo of sel) if (mo.objectRuntimeIds && mo.objectRuntimeIds.length) { byModel[mo.modelId] = [mo.objectRuntimeIds[0]]; break; }
    if (!Object.keys(byModel).length) { box.innerHTML = "<div>Select one object in the 3D view.</div>"; return; }
    [obj] = await describe(byModel);
  }
  const props = listProperties(obj.props);
  box.innerHTML = props.length
    ? props.map(([p, v]) => `<div data-path="${esc(p)}"><span class="pp"><b>${esc(p)}</b><span>${esc(v)}</span></span><span class="pa"><button class="btn sm" data-act="col">+ Column</button><button class="btn sm" data-act="mark">Mark</button></span></div>`).join("")
    : "<div>No properties on this object.</div>";
}

/* ============================== re-resolve on load ============================== */

async function resolveRuntimeIds() {
  S.models = await S.viewer.getLoadedModels();
  const items = [...S.items.values()].filter((i) => i.guid);
  const members = [...L.members.values()].filter((m) => m.guid);
  if (!(items.length || members.length) || !S.models.length) return;
  S.ridIndex.clear();
  const found = await S.viewer.resolveGuids([...items, ...members].map((i) => i.guid), S.models);
  for (const m of members) { const f = found.get(m.key); m.runtimeId = f ? f.runtimeId : undefined; if (f) m.modelId = f.modelId; }
  for (const it of items) {
    const f = found.get(it.key);
    if (f) { it.modelId = f.modelId; it.runtimeId = f.runtimeId; S.ridIndex.set(ridKey(f.modelId, f.runtimeId), it.key); }
    else it.runtimeId = undefined;
  }
  S.markIndex = null;
  await fillMissingMarks();
  renderList(); renderLayers();
}

async function fillMissingMarks() {
  const need = [...S.items.values()].filter((i) => i.runtimeId !== undefined && (!i.mark || !i.name || needsColumns(i)));
  const by = groupByModel(need);
  for (const [modelId, ids] of Object.entries(by)) {
    const objs = await S.viewer.describe(modelId, ids, S.settings.markPaths, S.settings.namePaths);
    for (const o of objs) {
      const it = S.items.get(S.ridIndex.get(ridKey(modelId, o.runtimeId)));
      if (it) { it.mark = it.mark || o.mark; it.name = it.name || o.name; it.cols = { ...(it.cols || {}), ...readColumns(o.props) }; }
    }
  }
}

/* ============================== drag & drop re-ordering ============================== */

function dragKeys(tr, kind) {
  const key = tr.dataset.key;
  const it = S.items.get(key);
  if (!it) return [];
  if (kind === "step") return [...S.items.values()].filter((i) => sameStep(i, it)).map((i) => i.key);
  if (S.selectedKeys.has(key) && S.selectedKeys.size > 1) return [...S.selectedKeys].filter((k) => S.items.has(k) && inScope(S.items.get(k)));
  return [key];
}

function dropZone(tr, clientY) {
  const r = tr.getBoundingClientRect();
  const f = (clientY - r.top) / r.height;
  return f < 0.3 ? "before" : f > 0.7 ? "after" : "join";
}

function clearDropMarks() {
  $$("#seq-table tr.drop-before, #seq-table tr.drop-after, #seq-table tr.drop-join, #seq-table tr.dragging")
    .forEach((r) => r.classList.remove("drop-before", "drop-after", "drop-join", "dragging"));
}

// Pointer-based dragging (mouse, pen and touch). The browser's native drag-and-drop is
// unreliable inside Trimble Connect's extension frame, so rows are moved by hand here.
function finishDrop(keys, targetKey, mode) {
  const res = moveInSequence(scopeItems(), keys, targetKey, mode, $("#rec-template").value, $("#rec-phase").value.trim());
  if (!res) return;
  const moved = S.items.get(keys[0]);
  $("#rec-next").value = maxOrder() + 1;
  S.holdN = null; $("#rec-nextstep").disabled = true;
  S.play.painted = -1;
  $("#inspector").hidden = true;
  toast(`${keys.length > 1 ? keys.length + " objects" : moved.mark || "Object"} ${mode === "join" ? "joined" : "moved to"} step ${moved.order} (${moved.seqId}) · ${res.changed} updated`);
  persist(); renderList();
  if (S.recording) S.viewer.setState(groupByModel(keys.map((k) => S.items.get(k))), { color: RECORDED });
}

function wireDrag(tb) {
  const wrap = tb.closest(".table-wrap");
  let d = null; // active drag state

  const rowAt = (x, y) => {
    const el = document.elementFromPoint(x, y);
    const tr = el && el.closest && el.closest("#seq-table tbody tr");
    return tr && tr.dataset.key ? tr : null;
  };
  const markTarget = (tr, zone) => {
    $$("#seq-table tr.drop-before, #seq-table tr.drop-after, #seq-table tr.drop-join").forEach((r) => r.classList.remove("drop-before", "drop-after", "drop-join"));
    if (tr) tr.classList.add("drop-" + zone);
  };
  const autoScroll = () => {
    if (!d || !d.active) return;
    const r = wrap.getBoundingClientRect();
    const edge = 36;
    let dy = 0;
    if (d.y < r.top + edge) dy = -Math.ceil((r.top + edge - d.y) / 4);
    else if (d.y > r.bottom - edge) dy = Math.ceil((d.y - (r.bottom - edge)) / 4);
    if (dy) { wrap.scrollTop += dy; update(); }
    d.raf = requestAnimationFrame(autoScroll);
  };
  const update = () => {
    d.ghost.style.transform = `translate(${d.x + 14}px, ${d.y + 10}px)`;
    const tr = rowAt(d.x, d.y);
    if (!tr || d.keys.includes(tr.dataset.key)) { d.target = null; markTarget(null); return; }
    d.target = tr.dataset.key;
    d.zone = dropZone(tr, d.y);
    markTarget(tr, d.zone);
    d.ghost.lastChild.textContent = d.zone === "join" ? `join step ${tr.dataset.step}` : `${d.zone} step ${tr.dataset.step}`;
  };
  const start = () => {
    d.active = true;
    d.keys.forEach((k) => { const r = tb.querySelector(`tr[data-key="${CSS.escape(k)}"]`); if (r) r.classList.add("dragging"); });
    const first = S.items.get(d.keys[0]);
    const g = document.createElement("div");
    g.className = "drag-ghost";
    g.innerHTML = `<b>${esc(d.kind === "step" ? first.seqId : first.mark || first.seqId)}${d.keys.length > 1 ? ` <span>+${d.keys.length - 1}</span>` : ""}</b><small></small>`;
    document.body.appendChild(g);
    d.ghost = g;
    document.body.classList.add("is-dragging");
    d.raf = requestAnimationFrame(autoScroll);
  };
  const end = (commit) => {
    if (!d) return;
    const done = d;
    d = null;
    cancelAnimationFrame(done.raf);
    if (done.ghost) done.ghost.remove();
    document.body.classList.remove("is-dragging");
    clearDropMarks();
    try { done.handle.releasePointerCapture(done.pointerId); } catch { /* already released */ }
    if (done.active) {
      S.suppressClick = true;
      setTimeout(() => (S.suppressClick = false), 0);
      if (commit && done.target) finishDrop(done.keys, done.target, done.zone);
    }
  };

  tb.addEventListener("pointerdown", (e) => {
    const handle = e.target.closest && e.target.closest("[data-drag]");
    if (!handle || e.button > 0) return;
    if (!L.active && byLayer()) return toast("Choose a layer above to re-order its steps");
    const tr = handle.closest("tr");
    const keys = dragKeys(tr, handle.dataset.drag);
    if (!keys.length) return;
    e.preventDefault();
    d = { keys, kind: handle.dataset.drag, handle, pointerId: e.pointerId, x0: e.clientX, y0: e.clientY, x: e.clientX, y: e.clientY, active: false };
    try { handle.setPointerCapture(e.pointerId); } catch { /* not supported */ }
  });
  tb.addEventListener("pointermove", (e) => {
    if (!d || e.pointerId !== d.pointerId) return;
    d.x = e.clientX; d.y = e.clientY;
    if (!d.active && Math.hypot(d.x - d.x0, d.y - d.y0) > 4) start();
    if (d.active) { e.preventDefault(); update(); }
  });
  tb.addEventListener("pointerup", (e) => { if (d && e.pointerId === d.pointerId) end(true); });
  tb.addEventListener("pointercancel", () => end(false));
  tb.addEventListener("lostpointercapture", () => { if (d && d.active) end(true); else d = null; });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && d) end(false); });
  // stop the browser starting its own text/element drag
  tb.addEventListener("dragstart", (e) => { if (e.target.closest && e.target.closest("[data-drag]")) e.preventDefault(); });
}

/* ============================== confirm dialog ============================== */
// In-panel dialog: browser confirm() is often blocked inside Trimble Connect's iframe.
function askConfirm(title, detail = "") {
  return new Promise((resolve) => {
    const box = $("#confirm");
    $("#confirm-title").textContent = title;
    $("#confirm-detail").textContent = detail;
    box.hidden = false;
    const done = (v) => { box.hidden = true; $("#confirm-ok").onclick = $("#confirm-cancel").onclick = null; resolve(v); };
    $("#confirm-ok").onclick = () => done(true);
    $("#confirm-cancel").onclick = () => done(false);
    $("#confirm-ok").focus();
  });
}

/* ============================== wiring ============================== */

function showTab(tab) {
  $$(".tabs button").forEach((x) => x.classList.toggle("active", x.dataset.tab === tab));
  $$(".tab-body").forEach((s) => (s.hidden = s.dataset.tab !== tab));
  if (tab === "play") preparePlay();
  if (tab === "layers") renderLayers();
}

function wire() {
  $$(".tabs button").forEach((b) => b.addEventListener("click", () => showTab(b.dataset.tab)));

  // layers
  const run = (fn) => (...a) => Promise.resolve(fn(...a)).catch((e) => { console.error(e); toast(e.message, true); });
  $("#lay-list").addEventListener("click", run((e) => { const b = e.target.closest("button[data-act]"); return b && layerAction(b.closest("[data-layer]").dataset.layer, b.dataset.act); }));
  $("#lay-list").addEventListener("change", (e) => { if (e.target.dataset.f) editLayer(e.target.closest("[data-layer]").dataset.layer, e.target.dataset.f, e.target.value); });
  $("#lay-add").onclick = addLayer;
  $("#lay-new").addEventListener("keydown", (e) => { if (e.key === "Enter") addLayer(); });
  $("#lay-unassign").onclick = run(unassignSelected);
  $("#lay-color").onclick = run(colorLayers);
  $("#lay-reset").onclick = run(() => (S.recording ? toast("Stop recording first", true) : resetView()));
  $("#lay-byprop").addEventListener("toggle", () => { if (!$("#lay-byprop").open) return; fillLayerProps(); if (!S.modelProps) scanModelProps().then(fillLayerProps).catch(console.warn); });
  $("#lay-prop").onchange = () => { L.values = null; $("#lay-values").innerHTML = ""; $("#lay-prop-add").hidden = true; };
  $("#lay-read").onclick = run(readLayerValues);
  $("#lay-tick-select").onclick = run(async () => { if (S.recording) return toast("Stop recording first", true); await S.viewer.setSelection(tickedObjects(), "set"); });
  $("#lay-tick-add").onclick = run(addTicked);
  $("#lay-save").onclick = saveLayersFile;
  $("#lay-load").onchange = run(async (e) => { const f = e.target.files[0]; e.target.value = ""; if (f) await loadLayersFile(f); });
  $("#rec-layer").onchange = run((e) => setActiveLayer(e.target.value));
  $("#play-scope").onchange = () => { stopPlay(); L.playScope = $("#play-scope").value; layersChanged(); preparePlay(); if (S.play.k >= 0) goTo(0); };

  // record
  $("#rec-toggle").onclick = toggleRecording;
  $("#rec-nextstep").onclick = nextHeldStep;
  $("#rec-hold").onchange = () => { if (!$("#rec-hold").checked) nextHeldStep(); };
  ["#rec-phase", "#rec-template", "#rec-next"].forEach((s) => $(s).addEventListener("input", () => { updatePreview(); const l = layerById(L.active);
    if (l) { l.prefix = $("#rec-phase").value; saveLayers(); } else S.settings.phase = $("#rec-phase").value;
    S.settings.template = $("#rec-template").value; store.set("mt-seq-settings", S.settings); }));
  $("#rec-undo").onclick = undoLastStep;
  $("#rec-remove").onclick = removeSelected;
  $("#rec-renumber").onclick = doRenumber;
  $("#rec-clear").onclick = clearAll;
  $("#list-filter").oninput = renderList;

  const tb = $("#seq-table tbody");
  wireDrag(tb);
  tb.addEventListener("change", (e) => {
    const k = e.target.dataset && e.target.dataset.edit;
    if (!k) return;
    const it = S.items.get(k);
    if (it) { it.seqId = e.target.value.trim(); it.dirty = true; if (it.source === "click") it.source = "edit"; persist(); renderList(); }
  });
  tb.addEventListener("click", async (e) => {
    if (e.target.tagName === "INPUT" || S.suppressClick) return;
    const tr = e.target.closest("tr");
    if (!tr) return;
    if (!tr) return;
    const it = S.items.get(tr.dataset.key);
    if (!it || it.runtimeId === undefined) return;
    // select every object in the same step
    const step = [...S.items.values()].filter((x) => sameStep(x, it) && x.runtimeId !== undefined);
    await S.viewer.setSelection(groupByModel(step), "set");
    await S.viewer.zoomTo(groupByModel(step));
  });

  // CSV
  const drop = $("#csv-drop"), file = $("#csv-file");
  const readFile = (f) => { const r = new FileReader(); r.onload = () => loadCsvText(r.result, f.name); r.readAsText(f); };
  file.onchange = () => file.files[0] && readFile(file.files[0]);
  drop.addEventListener("dragover", (e) => { e.preventDefault(); drop.classList.add("over"); });
  drop.addEventListener("dragleave", () => drop.classList.remove("over"));
  drop.addEventListener("drop", (e) => { e.preventDefault(); drop.classList.remove("over"); const f = e.dataTransfer.files[0]; if (f) readFile(f); });
  $$("#csv-map select[data-col]").forEach((s) => (s.onchange = () => { prepareSchedule(); $("#csv-report").hidden = true; }));
  $("#csv-apply").onclick = () => applySchedule().catch((e) => toast(e.message, true));
  $("#csv-sample").onclick = () => loadCsvText(SAMPLE_SCHEDULE, "schedule_template.csv");
  $("#export-close").onclick = () => ($("#export-modal").hidden = true);
  $("#export-copy").onclick = async () => {
    const ta = $("#export-text");
    try { await navigator.clipboard.writeText(ta.value); toast("Copied"); }
    catch { ta.focus(); ta.select(); toast("Press Ctrl+C to copy"); }
  };
  $("#auto-assign").onchange = () => {
    if ($("#auto-assign").checked) {
      prepareSchedule();
      if (S.recording) toggleRecording();
      toast("Auto-assign on: select objects in the 3D view");
    }
  };

  // play
  $("#play-toggle").onclick = togglePlay;
  $("#play-next").onclick = () => { stopPlay(); preparePlay(); goTo(Math.max(S.play.k, 0) + 1); };
  $("#play-prev").onclick = () => { stopPlay(); preparePlay(); goTo(Math.max(S.play.k - 1, 0)); };
  $("#play-first").onclick = () => { stopPlay(); preparePlay(); S.play.painted = -1; goTo(0); };
  $("#play-last").onclick = () => { stopPlay(); preparePlay(); S.play.painted = -1; goTo(S.play.steps.length); };
  $("#play-slider").oninput = (e) => { stopPlay(); S.play.painted = -1; goTo(Number(e.target.value)); };
  const repaint = () => { saveSettings(); S.play.colorKey = null; if (S.play.k >= 0) { S.play.painted = -1; goTo(S.play.k); } else ensurePlayData().catch(console.warn); };
  ["#play-colorby", "#play-colorscale"].forEach((s) => ($(s).onchange = repaint));
  ["#play-future", "#play-unseq"].forEach((s) => ($(s).onchange = () => { updateGhostUi(); repaint(); }));
  $("#play-mode").onchange = () => { updateModeUi(); updateColorByUi(); repaint(); };
  let ghostT;
  $("#play-ghost").oninput = () => { updateGhostUi(); clearTimeout(ghostT); ghostT = setTimeout(repaint, 150); };
  $("#play-built").onchange = () => { updateColorByUi(); repaint(); };
  ["#play-speed", "#play-zoomfactor", "#play-move"].forEach((s) => ($(s).onchange = saveSettings));
  $("#play-zoom").onchange = () => { saveSettings(); updateAngleInfo(); };
  $("#play-angle").onchange = () => { saveSettings(); updateAngleInfo(); };
  $("#play-saveangle").onclick = () => saveAngle().catch((e) => toast(e.message, true));
  $("#play-previewangle").onclick = () => previewAngle().catch((e) => toast(e.message, true));
  $("#play-reset").onclick = resetView;
  $("#vid-export").onclick = exportVideo;
  $("#vid-cancel").onclick = () => { if (S.video) S.video.cancelled = true; $("#vid-status").textContent = "Cancelling…"; };
  $("#video-close").onclick = () => { $("#video-modal").hidden = true; $("#video-preview").pause(); };

  $("#export-csv").onclick = () => exportCsv().catch((e) => toast(e.message, true));
  $("#exp-cols").addEventListener("toggle", () => { if ($("#exp-cols").open) { renderExportCols(); if (!S.modelProps) { $("#exp-status").textContent = "Reading model properties…"; scanModelProps().catch((e) => toast(e.message, true)); } } });
  $("#exp-filter").oninput = renderExportCols;
  $("#exp-rescan").onclick = () => { $("#exp-status").textContent = "Reading model properties…"; scanModelProps().catch((e) => toast(e.message, true)); };
  $("#exp-list").addEventListener("change", (e) => {
    if (e.target.type !== "checkbox") return;
    const ids = new Set(exportCols());
    e.target.checked ? ids.add(e.target.value) : ids.delete(e.target.value);
    setExportCols([...ids]);
  });
  $("#exp-list").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-all], button[data-none]");
    if (!b) return;
    const g = b.dataset.all || b.dataset.none;
    const groups = JSON.parse($("#exp-list").dataset.groups || "[]");
    const ids = (groups.find(([name]) => name === g) || [, []])[1];
    const q = $("#exp-filter").value.trim().toLowerCase();
    const visible = $$("#exp-list input[type=checkbox]").map((x) => x.value).filter((v) => ids.includes(v));
    const target = q ? visible : ids;
    const cur = new Set(exportCols());
    target.forEach((id) => (b.dataset.all ? cur.add(id) : cur.delete(id)));
    setExportCols([...cur]);
  });

  // settings
  $("#set-save").onclick = () => { saveSettings(); toast("Settings saved"); renderList(); resolveRuntimeIds(); };
  $("#set-pick").onclick = () => showPropPicker().catch((e) => toast(e.message, true));
  $("#prop-picker").addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-act]");
    const row = e.target.closest("[data-path]");
    if (!btn || !row) return;
    const path = row.dataset.path;
    if (btn.dataset.act === "mark") {
      const ta = $("#set-mark");
      const lines = ta.value.split("\n").filter((l) => l.trim() && l.trim() !== path);
      ta.value = [path, ...lines].join("\n");
      toast(`"${path}" will be used as the Mark — press Save`);
    } else {
      const ta = $("#set-cols");
      const lines = ta.value.split("\n").map((l) => l.trim()).filter(Boolean);
      if (!lines.includes(path)) ta.value = [...lines, path].join("\n");
      toast(`"${path}" added as a table column — press Save`);
    }
  });
}

/* ============================== boot ============================== */

async function boot() {
  $("#app-version").textContent = "v" + APP_VERSION;
  wire();
  const savedSettings = store.get("mt-seq-settings", {});
  S.settings = { ...structuredClone(DEFAULT_SETTINGS), ...savedSettings };
  S.settings.play = { ...DEFAULT_SETTINGS.play, ...(S.settings.play || {}) };
  if (!savedSettings.rev) { // first run of v1.10: start on "hide future, ghost past" and offer the Layer column
    S.settings.play.mode = "focus";
    if (S.settings.exportCols) S.settings.exportCols.push("seq:layer");
    S.settings.rev = 10;
    store.set("mt-seq-settings", S.settings);
  }
  if (JSON.stringify(S.settings.columns) === JSON.stringify(["MT.Type", "MT.Phase"])) S.settings.columns = [...DEFAULT_SETTINGS.columns]; // v1.4.0 default
  loadSettingsUI();

  const params = new URLSearchParams(location.search);
  let mockApi = null;
  if (params.has("mock") || window.TC_SEQ_DEMO || window.parent === window) {
    document.body.classList.add("mock");
    $("#demo-banner").hidden = false;
    $("#csv-sample").hidden = false;
    $("#mock-viewer").hidden = false;
    mockApi = (await import("./mock.js?v=1.10.0")).createMock($("#mock-viewer"));
  }

  try {
    S.viewer.on("viewer.onSelectionChanged", onSelectionChanged);
    S.viewer.on("app.viewReset", () => { if (L.hidden.size) { L.hidden.clear(); renderLayers(); } });
    S.viewer.on("viewer.onModelStateChanged", () => { L.values = null; $("#lay-values").innerHTML = ""; $("#lay-prop-add").hidden = true; S.modelProps = null; S.play.allIds = null; S.propCache.clear(); S.play.colorKey = null; setTimeout(resolveRuntimeIds, 500); });
    await S.viewer.connect({ mockApi });
    $("#conn-dot").className = "dot on";
    S.project = await S.viewer.getProject();
    $("#project-name").textContent = S.project ? S.project.name : "Trimble Connect";

    const saved = store.get(seqKey(), null);
    if (saved && saved.items) {
      for (const it of saved.items) S.items.set(it.key, { ...it, order: it.order === null ? NaN : it.order, runtimeId: undefined });
      $("#rec-next").value = saved.nextN || maxOrder() + 1;
    }
    restoreLayers();
    if (L.active) syncRecordScope();
    await resolveRuntimeIds();
    renderList();
    renderLayers();
    renderExportCols();
    if (S.items.size) toast(`Restored ${S.items.size} sequenced objects`);
  } catch (e) {
    console.error(e);
    $("#conn-dot").className = "dot err";
    $("#project-name").textContent = "Not connected: " + e.message;
  }
  updatePreview();
}

boot();
