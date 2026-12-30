// app.js — MT_Sequencer panel for the Trimble Connect 3D Viewer.
import {
  guidKey, uuidToIfc, formatSeqId, parseCsv, toCsv, guessColumns, buildSchedule, buildSteps,
  renumber, findProperty, listProperties, matchSchedule, fillLink, inferLinkTemplate, linkContext,
  hexToRgba, PHASE_COLORS, DEFAULT_LINK_TEMPLATE, naturalCompare, moveInSequence, colorScale, layeredSteps, layerPrefix,
} from "./seqcore.js?v=1.12.0";
import { Viewer, groupByModel } from "./tc.js?v=1.12.0";
const APP_VERSION = "1.12.0";
import { recordSequence } from "./video.js?v=1.12.0";
import { angleOf } from "./camera.js?v=1.12.0";
import { DEFAULT_DENSITY, measurePiece, typedSize, pieceWeight, truckLoad, cranePick, feetInches, fmt } from "./trucks.js?v=1.12.0";
import { zipChunks, safeName } from "./zip.js?v=1.12.0";
import { buildWorkbook } from "./workbook.js?v=1.12.0";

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
const byLayer = () => L.members.size > 0 && !["steps", "trucks"].includes(L.playScope) && !truckById(L.playScope);
const byTruck = () => T.members.size > 0 && (L.playScope === "trucks" || !!truckById(L.playScope));
/** What the steps are grouped by in playback: "trucks", "layers" or "" (one list). */
const playGroup = () => (byTruck() ? "trucks" : byLayer() ? "layers" : "");
/** The layer or truck with this id. */
const scopeById = (id) => layerById(id) || truckById(id);
const scopeMembers = (id) => (truckById(id) ? truckMembers(id) : layerMembers(id));

const inScope = (it) => !L.active || (truckById(L.active) ? truckIdOf(it.key) : layerIdOf(it.key)) === L.active;
const scopeItems = () => [...S.items.values()].filter(inScope);
const layerSteps = (items) => layeredSteps(items, L.list.map((l) => l.id), (i) => layerIdOf(i.key));
/** Every step of the project in playback order. */
const groupSteps = (items) => (byTruck() ? layeredSteps(items, T.list.map((t) => t.id), (i) => truckIdOf(i.key)) : byLayer() ? layerSteps(items) : buildSteps(items));
const allSteps = () => groupSteps([...S.items.values()]);
/** Steps shown in the Record list. */
const listSteps = () => (L.active ? buildSteps(scopeItems()) : allSteps());
const sameStep = (a, b) => {
  if (a.seqId !== b.seqId) return false;
  if (truckById(L.active) || (!L.active && byTruck())) return truckIdOf(a.key) === truckIdOf(b.key);
  return !(L.active || byLayer()) || layerIdOf(a.key) === layerIdOf(b.key);
};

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
    L.active = scopeById(d.active) ? d.active : "";
    L.playScope = ["steps", "trucks"].includes(d.playScope) || scopeById(d.playScope) ? d.playScope : "layers";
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
  $("#rec-layer").innerHTML = opt("", "Whole model (no layer)", L.active) + L.list.map((l) => opt(l.id, l.name, L.active)).join("") + T.list.map((t) => opt(t.id, `Truck: ${t.name}`, L.active)).join("");
  $("#play-scope").innerHTML = opt("layers", "All layers, one after another", L.playScope) + opt("steps", "All layers together, by step number", L.playScope) + (T.list.length ? opt("trucks", "All trucks, one after another", L.playScope) : "") + L.list.map((l) => opt(l.id, `Only ${l.name}`, L.playScope)).join("") + T.list.map((t) => opt(t.id, `Only ${t.name}`, L.playScope)).join("");
  $("#play-scope-row").hidden = !(L.members.size || T.members.size);
  const target = $("#lay-target").value;
  $("#lay-target").innerHTML = L.list.map((l) => opt(l.id, l.name, target)).join("");
  $("#rec-solo-row").hidden = !L.active;
}

/** Layers or their contents changed: save, and redraw everything that depends on them. */
function layersChanged() {
  S.play.painted = -1;
  if (L.active && !scopeById(L.active)) L.active = "";
  if (!["layers", "steps", "trucks"].includes(L.playScope) && !scopeById(L.playScope)) L.playScope = "layers";
  if (L.playScope === "trucks" && !T.list.length) L.playScope = "layers";
  saveLayers(); renderLayers(); renderList();
}

/** Point the Record tab at the active layer: its prefix and its next step number. */
function syncRecordScope() {
  const l = scopeById(L.active);
  S.holdN = null; S.lastStepKeys = []; $("#rec-nextstep").disabled = true;
  $("#rec-phase").value = l ? l.prefix : S.settings.phase;
  $("#rec-next").value = maxOrder() + 1;
  updatePreview();
}

async function setActiveLayer(id) {
  if (S.recording) await toggleRecording();
  L.active = scopeById(id) ? id : "";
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

/* ============================== trucks ============================== */
// A truck is a named load. A piece rides on one truck at most, whatever its layer. Weight is volume × density
// (from the piece's material, or its layer's material) unless a weight was typed for the piece.

const T = {
  list: [],              // [{ id, name, prefix, date, time, maxLb, deckL, deckW, maxH, note }] in delivery order; blank limits use cfg
  members: new Map(),    // object key -> { key, guid, modelId, runtimeId, truckId }
  typed: new Map(),      // object key -> typed weight in lb
  mat: new Map(),        // object key -> material id chosen for that piece
  dims: new Map(),       // object key -> typed [length, width, thickness] in feet
  editing: "",           // piece whose size boxes are open
  info: new Map(),       // object key -> { name, mark, size } read from the model
  cfg: { materials: [{ id: "timber", name: "Timber", density: DEFAULT_DENSITY }, { id: "steel", name: "Steel", density: 490 }], layerMat: {}, maxLb: "", deckL: 48, deckW: 8.5, maxH: 8.5, capacity: "", rigging: "" },
  views: [],             // [{ id, name, on, cam }]
  sel: [],               // pieces selected in the 3D view
  open: new Set(),       // trucks whose piece list is open
};
const truckById = (id) => T.list.find((t) => t.id === id);
const truckIdOf = (key) => { const m = T.members.get(key); return m ? m.truckId : ""; };
const truckMembers = (id) => [...T.members.values()].filter((m) => m.truckId === id);
const truckColor = (id) => PHASE_COLORS[Math.max(0, T.list.findIndex((t) => t.id === id)) % PHASE_COLORS.length];
const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
const savedKey = (k) => !k.startsWith("rt:");

const materialById = (id) => T.cfg.materials.find((m) => m.id === id);
/** A layer's material: the one chosen, or Steel for layers named steel or hardware, or the first in the list. */
const layerMaterial = (l) => (l && (materialById(T.cfg.layerMat[l.id]) || (/steel|hardware/i.test(l.name) && materialById("steel")))) || T.cfg.materials[0];
const materialOf = (key) => materialById(T.mat.get(key)) || layerMaterial(layerById(layerIdOf(key)));
const densityOf = (key) => Number(materialOf(key).density) || 0;
const sizeOf = (key) => (T.dims.has(key) ? typedSize(T.dims.get(key)) : (T.info.get(key) || {}).size);
const limitOf = (t, f) => Number(t[f]) || Number(T.cfg[f]) || 0; // the truck's own limit, or the default one
const lbOf = (key) => pieceWeight(sizeOf(key), densityOf(key), T.typed.get(key));
const loadOf = (t) => truckLoad(truckMembers(t.id).map((m) => ({ size: sizeOf(m.key), lb: lbOf(m.key) })),
  { maxLb: limitOf(t, "maxLb"), deckL: limitOf(t, "deckL"), deckW: limitOf(t, "deckW"), maxH: limitOf(t, "maxH") });

/* ---- saving ---- */

const trucksKey = () => `mt-seq-trucks:${S.project ? S.project.id : "none"}`;
const trucksData = () => ({ type: "mt-trucks", v: 1, cfg: T.cfg, views: T.views, typed: [...T.typed].filter(([k]) => savedKey(k)), dims: [...T.dims].filter(([k]) => savedKey(k)), mat: [...T.mat].filter(([k]) => savedKey(k)),
  trucks: T.list.map((t) => ({ ...t, guids: truckMembers(t.id).map((m) => m.guid).filter(Boolean) })) });
function saveTrucks() {
  try { localStorage.setItem(trucksKey(), JSON.stringify(trucksData())); }
  catch { toast("Your browser couldn't save the trucks. Use Save trucks to file to keep them.", true); }
}
function setTrucks(d) {
  T.cfg = { ...T.cfg, ...(d.cfg || {}) };
  T.views = Array.isArray(d.views) ? d.views.filter((v) => v && v.cam) : [];
  T.typed = new Map(d.typed || []);
  T.dims = new Map(d.dims || []);
  T.mat = new Map(d.mat || []);
  if (!Array.isArray(T.cfg.materials) || !T.cfg.materials.length) T.cfg.materials = [{ id: "timber", name: "Timber", density: DEFAULT_DENSITY }];
  T.members = new Map();
  T.list = d.trucks.map(({ guids, ...t }) => t);
  d.trucks.forEach((t) => (t.guids || []).forEach((guid) => { const key = guidKey(guid); if (key) T.members.set(key, { key, guid, modelId: "", runtimeId: undefined, truckId: t.id }); }));
}
function restoreTrucks() {
  const d = store.get(trucksKey(), null);
  if (d && Array.isArray(d.trucks)) setTrucks(d);
}
async function loadTrucksFile(file) {
  let d = null;
  try { d = JSON.parse(await file.text()); } catch { /* reported below */ }
  if (!d || d.type !== "mt-trucks" || !Array.isArray(d.trucks) || !d.trucks.every((t) => t && t.id && t.name)) return toast("That isn't a trucks file saved from this app", true);
  if (T.members.size && !(await askConfirm("Replace your trucks with the ones in this file?", "Typed weights, limits and saved views are replaced too. Recorded steps are kept."))) return;
  if (S.recording) await toggleRecording();
  if (truckById(L.active)) L.active = "";
  setTrucks(d);
  await resolveRuntimeIds();
  syncRecordScope(); trucksChanged(); layersChanged(); renderViews();
  toast(`Loaded ${plural(T.list.length, "truck")}, ${loaded([...T.members.values()]).length} of ${T.members.size} pieces found in the model`);
}

/** Trucks, loads, weights or limits changed: save and redraw. */
function trucksChanged() {
  S.play.painted = -1;
  saveTrucks();
  const draw = () => {
    const back = focusMark();
    renderTrucks(); renderTruckSelection(); layersChanged();
    if (back) back();
  };
  // leaving a box by pressing a button: redraw after the click, or the button is replaced under the mouse
  if (S.pointerDown) document.addEventListener("click", () => setTimeout(draw), { once: true, capture: true }); else setTimeout(draw); // after focus has moved to the next box
}

/** Remember which box on the Trucks tab has the cursor, to put it back after a redraw. */
function focusMark() {
  const el = document.activeElement, host = el && el.closest("#trk-sel, #trk-list, #mat-list");
  if (!host || el.tagName !== "INPUT") return null;
  const sel = ["truck", "key", "mat"].map((k) => { const p = el.closest(`[data-${k}]`); return p ? `[data-${k}="${CSS.escape(p.dataset[k])}"] ` : ""; }).join("");
  const own = ["f", "piece", "dim", "mf"].filter((k) => el.dataset[k]).map((k) => `[data-${k}="${el.dataset[k]}"]`).join("");
  if (!own) return null;
  return () => { const n = host.querySelector(sel + "input" + own); if (n) { n.focus(); n.select(); } };
}

/* ---- reading pieces ---- */

/** Read name, mark, size and volume of pieces not read yet. */
async function measure(objs, progress) {
  const need = objs.filter((o) => o.runtimeId !== undefined && !T.info.has(objKey(o)));
  let done = 0;
  for (const [modelId, ids] of Object.entries(groupByModel(need))) for (let i = 0; i < ids.length; i += 200) {
    const part = ids.slice(i, i + 200);
    const [desc, boxes] = await Promise.all([S.viewer.describe(modelId, part, S.settings.markPaths, S.settings.namePaths), S.viewer.boxesById(modelId, part)]);
    for (const o of desc) T.info.set(objKey(o), { name: o.name, mark: o.mark, size: measurePiece(boxes.get(o.runtimeId), o.props) });
    done += part.length;
    if (progress) progress(done, need.length);
  }
}

/** Leave out assemblies and other containers when their parts are there too, so nothing is weighed twice. */
async function withoutContainers(objs) {
  if (objs.length < 2) return objs;
  const parents = await S.viewer.ancestors(groupByModel(objs));
  const leaves = objs.filter((o) => !parents.has(ridKey(o.modelId, o.runtimeId)));
  return leaves.length ? leaves : objs;
}

let selTurn = 0;
async function refreshTruckSelection() {
  const turn = ++selTurn;
  const objs = await withoutContainers(await S.viewer.identify(await selectedByModel()));
  if (objs.some((o) => !T.info.has(objKey(o)))) $("#trk-sel").innerHTML = `<span class="muted">Reading ${plural(objs.length, "piece")}…</span>`;
  await measure(objs);
  if (turn !== selTurn) return; // a newer selection is on its way
  T.sel = objs;
  renderTruckSelection();
}

/* ---- drawing ---- */

const PIECE_LIMIT = 200;
/** Rows of pieces with a weight box and a ✕. */
function pieceRows(objs, removeTitle) {
  return `<div class="pieces">${objs.slice(0, PIECE_LIMIT).map((o) => {
    const key = objKey(o), i = T.info.get(key) || {}, z = sizeOf(key), own = T.dims.has(key), typed = T.typed.get(key), calc = pieceWeight(z, densityOf(key));
    const t = truckById(truckIdOf(key));
    return `<div class="piece" data-key="${esc(key)}">
      <button class="pname" data-piece="find" title="Show this piece in the 3D view"><b>${esc(i.name || i.mark || (o.runtimeId === undefined ? "Not in the loaded models" : "Piece"))}${i.mark && i.name ? ` · ${esc(i.mark)}` : ""}</b>
      <span class="muted">${z && z.l ? `${feetInches(z.l)} × ${feetInches(z.w)} × ${feetInches(z.t)}${z.loose ? ' <span class="warn" title="Turned or irregular piece: this is the box around it, so the real size is smaller">approx.</span>' : ""} · ${fmt(z.ft3, 1)} ft³ · ${esc(materialOf(key).name)}${own ? " · edited" : ""}` : "No size"}${t && removeTitle.startsWith("Des") ? ` · on ${esc(t.name)}` : ""}</span></button>
      <button class="linkbtn" data-piece="size" title="Edit length, width and thickness" aria-expanded="${T.editing === key}">Size</button>
      <input type="number" min="0" step="any" data-piece="lb" class="${typed ? "typed" : ""}" value="${typed ?? ""}" placeholder="${Number.isFinite(calc) ? Math.round(calc) : "lb?"}" title="Weight in lb. Type a number to replace the calculated weight; clear it to go back." aria-label="Weight in pounds" />
      <button class="linkbtn" data-piece="remove" title="${removeTitle}" aria-label="${removeTitle}">✕</button>${T.editing === key ? `
      <div class="dims">${[["Length (ft)", "l", 1], ["Width (ft)", "w", 1], ["Thickness (in)", "t", 12]].map(([label, d, k]) => `<label>${label}<input type="number" min="0" step="any" data-piece="dim" data-dim="${d}" value="${z && z[d] ? +(z[d] * k).toFixed(3) : ""}" /></label>`).join("")}
      ${own ? `<button class="btn sm" data-piece="undim" title="Go back to the size read from the model">Use model size</button>` : ""}</div>` : ""}</div>`;
  }).join("")}${objs.length > PIECE_LIMIT ? `<div class="muted small">Showing the first ${PIECE_LIMIT} of ${objs.length}.</div>` : ""}</div>`;
}

const matOptions = (cur) => T.cfg.materials.map((m) => `<option value="${esc(m.id)}" ${m.id === cur ? "selected" : ""}>${esc(m.name)} (${esc(m.density)} lb/ft³)</option>`).join("");

function renderTruckSelection() {
  const box = $("#trk-sel"), sel = T.sel;
  if (!sel.length) { box.innerHTML = `<span class="muted">Nothing selected. Click or box-select pieces in the 3D view.</span>`; return; }
  const load = truckLoad(sel.map((o) => ({ size: sizeOf(objKey(o)), lb: lbOf(objKey(o)) })));
  const target = ($("#trk-target") || {}).value, open = ($("#trk-sel-list") || {}).open;
  const onTruck = sel.filter((o) => truckIdOf(objKey(o))).length;
  box.innerHTML = `<div class="sel-lb">${fmt(load.lb)} lb</div>
    <div>${plural(load.n, "piece")} · ${fmt(load.ft3, 1)} ft³ · longest ${feetInches(load.longest)} · widest ${feetInches(load.widest)}</div>
    ${load.noWeight ? `<div class="warn">${load.warnings[0]}, so the real total is higher</div>` : ""}
    ${onTruck ? `<div class="muted small">${onTruck} already on a truck. Adding moves ${onTruck === 1 ? "it" : "them"}.</div>` : ""}
    <div class="row wrap" style="margin:8px 0 4px">
      <button class="btn sm primary" data-sel="new">New truck</button>
      ${T.list.length ? `<select id="trk-target" class="inline-select" aria-label="Truck">${T.list.map((t) => `<option value="${esc(t.id)}" ${t.id === target ? "selected" : ""}>${esc(t.name)}</option>`).join("")}</select><button class="btn sm" data-sel="add">Add to truck</button>` : ""}
      ${onTruck ? `<button class="btn sm" data-sel="off">Take off truck</button>` : ""}
    </div>
    <details id="trk-sel-list" ${open ? "open" : ""}><summary>Pieces and weights</summary>
      <div class="row" style="margin:6px 0"><input id="trk-each" type="number" min="0" step="any" placeholder="Weight of each piece (lb)" aria-label="Weight of each selected piece" /><button class="btn sm" data-sel="each">Set for all</button></div>
      <label>Material of the selected pieces<select id="trk-mat"><option value="">${new Set(sel.map((o) => materialOf(objKey(o)).id)).size > 1 ? "Mixed" : `${esc(materialOf(objKey(sel[0])).name)}`}: change to…</option><option value="layer">Same as the layer</option>${matOptions("")}</select></label>
      ${pieceRows(sel, "Deselect this piece")}</details>`;
}

function renderTrucks() {
  $("#trk-list").innerHTML = T.list.map((t, i) => {
    const d = loadOf(t), max = limitOf(t, "maxLb"), off = d.n ? "" : "disabled";
    const missing = truckMembers(t.id).filter((m) => m.runtimeId === undefined).length;
    return `<div class="layer${t.id === L.active ? " active" : ""}" data-truck="${esc(t.id)}">
      <div class="layer-top">
        <span class="dot" style="background:${truckColor(t.id)};margin:0"></span>
        <input data-f="name" value="${esc(t.name)}" aria-label="Truck name" title="Click to rename" />
        <span class="muted small">${plural(d.n, "piece")}</span>
        <button class="linkbtn" data-act="up" title="Deliver earlier" aria-label="Move ${esc(t.name)} up" ${i ? "" : "disabled"}>▲</button>
        <button class="linkbtn" data-act="down" title="Deliver later" aria-label="Move ${esc(t.name)} down" ${i < T.list.length - 1 ? "" : "disabled"}>▼</button>
        <button class="linkbtn" data-act="delete" title="Delete truck" aria-label="Delete ${esc(t.name)}">✕</button>
      </div>
      <div class="trk-load"><b>${fmt(d.lb)} lb${max ? ` <span class="muted">of ${fmt(max)}</span>` : ""}</b><span class="muted">${d.n ? `longest ${feetInches(d.longest)}` : ""}</span></div>
      ${max ? `<div class="trk-bar${d.lb > max ? " over" : ""}"><i style="width:${Math.min(100, (d.lb / max) * 100)}%"></i></div>` : ""}
      ${d.warnings.map((w) => `<div class="warn small">${esc(w)}</div>`).join("")}
      ${missing ? `<div class="warn small">${plural(missing, "piece")} not found in the loaded models</div>` : ""}
      <div class="trk-grid"><label>Delivery date<input type="date" data-f="date" value="${esc(t.date)}" /></label><label>Time<input type="time" data-f="time" value="${esc(t.time)}" /></label><label>Capacity (lb)<input type="number" min="0" step="any" data-f="maxLb" value="${esc(t.maxLb)}" placeholder="${esc(T.cfg.maxLb || "None")}" /></label>
        ${[["Deck length (ft)", "deckL"], ["Deck width (ft)", "deckW"], ["Load height (ft)", "maxH"]].map(([label, f]) => `<label>${label}<input type="number" min="0" step="any" data-f="${f}" value="${esc(t[f])}" placeholder="${esc(T.cfg[f] || "None")}" /></label>`).join("")}</div>
      <div class="layer-btns">
        <button class="btn sm" data-act="add" title="Put the pieces selected in the 3D view on this truck">+ Selected</button>
        <button class="btn sm" data-act="off" title="Take the pieces selected in the 3D view off this truck" ${off}>− Selected</button>
        <button class="btn sm" data-act="select" title="Select this load in the 3D view" ${off}>Select</button>
        <button class="btn sm" data-act="only" title="Show only this load" ${off}>Only</button>
        <button class="btn sm primary" data-act="sequence" title="Record the order of this truck" ${off}>Sequence ›</button>
      </div>
      <details data-open="${esc(t.id)}" ${T.open.has(t.id) ? "open" : ""}><summary class="small">Pieces, weights and notes</summary>
        <label style="margin-top:6px">Notes<input data-f="note" value="${esc(t.note)}" placeholder="Gate, laydown, permit…" /></label>
        ${pieceRows(truckMembers(t.id), "Take off this truck")}</details>
    </div>`;
  }).join("") || `<div class="muted small" style="margin-bottom:8px">No trucks yet. Select pieces and press New truck.</div>`;
  const all = [...T.members.keys()].map(lbOf).filter(Number.isFinite).reduce((a, b) => a + b, 0);
  const left = [...L.members.keys()].filter((k) => !T.members.has(k)).length;
  $("#trk-total").textContent = T.list.length ? `${plural(T.list.length, "truck")} · ${plural(T.members.size, "piece")} · ${fmt(all)} lb${L.members.size ? ` · ${left ? `${plural(left, "layered piece")} not on a truck` : "every layered piece is on a truck"}` : ""}` : "";
  const cur = $("#trk-left-layer").value;
  $("#trk-left-layer").innerHTML = `<option value="">All layers</option>` + L.list.map((l) => `<option value="${esc(l.id)}" ${l.id === cur ? "selected" : ""}>${esc(l.name)}</option>`).join("");
  $$("#trk-cfg [data-cfg]").forEach((i) => { if (document.activeElement !== i) i.value = T.cfg[i.dataset.cfg] ?? ""; });
  $("#mat-list").innerHTML = T.cfg.materials.map((m, i) => `<div class="matrow" data-mat="${esc(m.id)}"><input data-mf="name" value="${esc(m.name)}" aria-label="Material name" /><input data-mf="density" type="number" min="0" step="any" value="${esc(m.density)}" aria-label="Weight of ${esc(m.name)} in lb per cubic foot" /><span class="muted small">lb/ft³</span><button class="linkbtn" data-mdel title="${i ? "Delete material" : "The first material is the default and can't be deleted"}" aria-label="Delete ${esc(m.name)}" ${i ? "" : "disabled"}>✕</button></div>`).join("");
  $("#trk-density").innerHTML = L.list.map((l) => `<label>${esc(l.name)}<select data-layer-mat="${esc(l.id)}">${matOptions(layerMaterial(l).id)}</select></label>`).join("");
}

/* ---- changing loads ---- */

/** Steps recorded inside a truck no longer apply once the piece leaves it. Returns how many were dropped. */
function dropTruckSteps(keys) {
  const gone = keys.filter((k) => { const it = S.items.get(k), t = truckIdOf(k); return it && t && it.scope === t; });
  gone.forEach(removeItem);
  if (gone.length) persist();
  return gone.length;
}
const droppedNote = (n) => (n ? ` · ${plural(n, "recorded step")} removed` : "");

function putOnTruck(id, objs) {
  const move = objs.filter((o) => truckIdOf(objKey(o)) !== id);
  const dropped = dropTruckSteps(move.map(objKey));
  for (const o of move) { const key = objKey(o); T.members.set(key, { key, guid: o.guid || "", modelId: o.modelId, runtimeId: o.runtimeId, truckId: id }); }
  trucksChanged();
  const t = truckById(id), noGuid = move.filter((o) => !o.guid).length;
  toast(move.length ? `${plural(move.length, "piece")} put on ${t.name}: ${fmt(loadOf(t).lb)} lb${droppedNote(dropped)}${noGuid ? ` · ${noGuid} have no GUID, so they won't be saved` : ""}` : `Already on ${t.name}`, noGuid > 0);
}

function takeOffTruck(keys) {
  keys = keys.filter((k) => T.members.has(k));
  if (!keys.length) return toast("None of those pieces are on this truck");
  const dropped = dropTruckSteps(keys);
  keys.forEach((k) => T.members.delete(k));
  trucksChanged();
  toast(`${plural(keys.length, "piece")} taken off${droppedNote(dropped)}`);
}

function newTruck() {
  let n = T.list.length + 1;
  while (T.list.some((t) => t.name.toLowerCase() === `truck ${n}`)) n++;
  const t = { id: "T" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), name: `Truck ${n}`, prefix: `T${n}`, date: "", time: "", maxLb: "", note: "" };
  T.list.push(t);
  return t;
}

async function truckSelectionAction(act) {
  if (S.recording) return toast("Stop recording first", true);
  const sel = T.sel;
  if (!sel.length) return toast("Select pieces in the 3D view first");
  if (act === "new") return putOnTruck(newTruck().id, sel);
  if (act === "add") return putOnTruck($("#trk-target").value, sel);
  if (act === "off") return takeOffTruck(sel.map(objKey));
  if (act === "each") {
    const lb = Number($("#trk-each").value);
    sel.forEach((o) => (lb > 0 ? T.typed.set(objKey(o), lb) : T.typed.delete(objKey(o))));
    trucksChanged();
    toast(lb > 0 ? `${plural(sel.length, "piece")} set to ${fmt(lb)} lb each` : "Back to calculated weights");
  }
}

async function truckAction(id, act) {
  const t = truckById(id), i = T.list.indexOf(t);
  if (!t) return;
  if (act === "sequence") { await setActiveLayer(id); return showTab("record"); }
  if (S.recording) return toast("Stop recording first", true);
  if (act === "up" || act === "down") {
    const j = i + (act === "up" ? -1 : 1);
    if (T.list[j]) [T.list[i], T.list[j]] = [T.list[j], T.list[i]];
    return trucksChanged();
  }
  const members = truckMembers(id);
  if (act === "delete") {
    if (members.length && !(await askConfirm(`Delete ${t.name}?`, `Its ${plural(members.length, "piece")} go back to having no truck, and steps recorded in this truck are removed.`))) return;
    dropTruckSteps(members.map((m) => m.key));
    members.forEach((m) => T.members.delete(m.key));
    T.list.splice(i, 1);
    const wasActive = L.active === id;
    trucksChanged();
    if (wasActive) syncRecordScope();
    return;
  }
  if (act === "add") { await refreshTruckSelection(); return T.sel.length ? putOnTruck(id, T.sel) : toast("Select pieces in the 3D view first"); }
  if (act === "off") { await refreshTruckSelection(); return T.sel.length ? takeOffTruck(T.sel.map(objKey).filter((k) => truckIdOf(k) === id)) : toast("Select the pieces to take off first"); }
  const objs = loaded(members);
  if (!objs.length) return toast(`Nothing on ${t.name} is in the loaded models`, true);
  if (act === "select") { await S.viewer.setSelection(groupByModel(objs), "set"); return refreshTruckSelection(); }
  if (act === "only") { stopPlay(); S.play.painted = -1; await showOnly(objs); }
}

function editTruck(id, field, value) {
  const t = truckById(id);
  if (!t) return;
  if (field === "name") {
    value = value.trim();
    if (!value || T.list.some((x) => x !== t && x.name.toLowerCase() === value.toLowerCase())) { toast(value ? `There's already a truck called ${value}` : "A truck needs a name", true); return renderTrucks(); }
  }
  t[field] = value;
  if (["date", "time", "note"].includes(field)) return saveTrucks(); // nothing else shows these, and a redraw would interrupt typing
  trucksChanged();
}

async function pieceAction(el, e) {
  const row = el.closest("[data-key]"), key = row.dataset.key, truck = el.closest("[data-truck]");
  const act = el.dataset.piece;
  if (act === "lb") {
    if (e.type !== "change") return;
    Number(el.value) > 0 ? T.typed.set(key, Number(el.value)) : T.typed.delete(key);
    return trucksChanged();
  }
  if (act === "dim") {
    if (e.type !== "change") return;
    const box = (d) => Number(row.querySelector(`[data-dim="${d}"]`).value);
    const d = [box("l"), box("w"), box("t") / 12];
    if (d.every((n) => n > 0)) { T.dims.set(key, d); trucksChanged(); } // wait until all three are filled in
    return;
  }
  if (e.type !== "click") return;
  if (act === "size") { T.editing = T.editing === key ? "" : key; renderTrucks(); return renderTruckSelection(); }
  if (act === "undim") { T.dims.delete(key); return trucksChanged(); }
  if (S.recording) return toast("Stop recording first", true);
  if (act === "remove" && truck) return takeOffTruck([key]);
  const o = act === "remove" ? null : T.members.get(key) || T.sel.find((x) => objKey(x) === key);
  if (act === "remove") {
    await S.viewer.setSelection(groupByModel(T.sel.filter((x) => objKey(x) !== key)), "set");
    return refreshTruckSelection();
  }
  if (!o || o.runtimeId === undefined) return toast("That piece isn't in the loaded models", true);
  await S.viewer.zoomTo(groupByModel([o]), { factor: 3 });
}

async function colorTrucks() {
  if (S.recording) return toast("Stop recording first", true);
  if (!T.members.size) return toast("Put some pieces on a truck first");
  stopPlay(); S.play.painted = -1;
  await S.viewer.resetAll();
  await S.viewer.setAll(ghostState());
  for (const t of T.list) await S.viewer.setState(groupByModel(loaded(truckMembers(t.id))), { visible: true, color: hexToRgba(truckColor(t.id)), opacity: 1 });
}

async function showNotOnTruck() {
  if (S.recording) return toast("Stop recording first", true);
  const id = $("#trk-left-layer").value;
  const objs = loaded([...L.members.values()]).filter((m) => (!id || m.layerId === id) && !T.members.has(m.key));
  if (!L.members.size) return toast("Put pieces on layers first");
  if (!objs.length) return toast(id ? `Every ${layerById(id).name} piece is on a truck` : "Every layered piece is on a truck");
  stopPlay(); S.play.painted = -1;
  await showOnly(objs);
  toast(`Showing ${plural(objs.length, "piece")} not on a truck`);
}

/* ---- crane picks ---- */

const craneCfg = () => ({ rigging: Number(T.cfg.rigging) || 0, capacity: Number(T.cfg.capacity) || 0 });
/** Weight of the step just recorded, shown under the step ID. */
async function showPick(items) {
  await measure(items);
  const el = $("#pick-info");
  if (!el) return;
  const p = cranePick(items.map((i) => lbOf(i.key)), craneCfg());
  el.innerHTML = `Pick: <b class="${p.over ? "bad" : ""}">${fmt(p.lb)} lb</b>${craneCfg().rigging ? " with rigging" : ""}${p.over ? ` <span class="bad">over the ${fmt(craneCfg().capacity)} lb capacity</span>` : ""}${p.missing ? ` <span class="warn">${p.missing} without a weight</span>` : ""}`;
}

async function checkPicks() {
  const out = $("#trk-crane-out"), steps = allSteps(), cfg = craneCfg();
  if (!steps.length) { out.textContent = "No steps recorded yet. Sequence a truck or layer first."; return; }
  out.textContent = "Checking…";
  await measure([...S.items.values()]);
  const picks = steps.map((s) => ({ s, ...cranePick(s.items.map((i) => lbOf(i.key)), cfg) }));
  const heavy = picks.reduce((a, b) => (b.lb > a.lb ? b : a)), over = picks.filter((p) => p.over), blank = picks.filter((p) => p.missing);
  out.innerHTML = `<div>${plural(steps.length, "pick")} · heaviest ${fmt(heavy.lb)} lb (${esc(heavy.s.seqId)})</div>
    ${!cfg.capacity ? `<div class="muted">Enter a crane capacity to check against it.</div>` : over.length ? `<div class="warn">Over capacity: ${over.slice(0, 30).map((p) => `${esc(p.s.seqId)} (${fmt(p.lb)} lb)`).join(", ")}${over.length > 30 ? ` +${over.length - 30} more` : ""}</div>` : `<div>${blank.length ? "No pick with known weights is over capacity" : "Every pick is within the capacity entered"}.</div>`}
    ${blank.length ? `<div class="warn">${plural(blank.length, "pick")} can't be checked fully: a piece has no weight.</div>` : ""}`;
}

/* ============================== saved views, pictures and Excel ============================== */

function renderViews() {
  $("#view-list").innerHTML = T.views.map((v) => `<div class="viewrow" data-view="${esc(v.id)}"><label class="chk"><input type="checkbox" ${v.on ? "checked" : ""} /> ${esc(v.name)}</label>
    <button class="btn sm" data-act="go">Go to</button><button class="btn sm" data-act="update" title="Replace with the current 3D view">Update</button><button class="linkbtn" data-act="delete" title="Delete view" aria-label="Delete ${esc(v.name)}">✕</button></div>`).join("")
    || `<div class="muted small" style="margin-bottom:6px">No saved views yet. Pictures will use the angle on screen.</div>`;
}

async function saveView() {
  const cam = await S.viewer.getCamera();
  if (!cam) return toast("Couldn't read the 3D view's camera", true);
  const typed = $("#view-name").value.trim();
  let name = typed, n = T.views.length + 1;
  if (!name) do name = `View ${n++}`; while (T.views.some((v) => v.name === name));
  if (T.views.some((v) => v.name.toLowerCase() === name.toLowerCase())) return toast(`There's already a view called ${name}. Press Update beside it to replace it.`, true);
  T.views.push({ id: "V" + Date.now().toString(36), name, on: true, cam });
  $("#view-name").value = "";
  saveTrucks(); renderViews();
  toast(`Saved ${name}`);
}

async function viewAction(id, act) {
  const v = T.views.find((x) => x.id === id);
  if (!v) return;
  if (act === "go") return S.viewer.setCamera(v.cam);
  if (act === "update") { v.cam = await S.viewer.getCamera(); toast(`${v.name} updated`); }
  if (act === "delete") T.views = T.views.filter((x) => x !== v);
  saveTrucks(); renderViews();
}

const loadImg = (src) => new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error("Couldn't read the 3D view's picture.")); i.src = src; });
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

/** Picture of the 3D view with a caption band underneath. */
async function takePicture(title, sub, view) {
  const img = await loadImg(await S.viewer.snapshot());
  const k = Math.min(1, 1920 / img.width), w = Math.round(img.width * k), h = Math.round(img.height * k), u = Math.max(w / 1280, 0.55), band = Math.round(74 * u);
  const c = document.createElement("canvas"); c.width = w; c.height = h + band;
  const x = c.getContext("2d");
  x.fillStyle = "#ffffff"; x.fillRect(0, 0, w, h + band);
  x.drawImage(img, 0, 0, w, h);
  x.fillStyle = "#1b232c"; x.fillRect(0, h, w, band);
  const font = (wt, px) => `${wt} ${Math.round(px * u)}px "Open Sans", "Segoe UI", Arial, sans-serif`;
  const fit = (t, max) => { t = String(t); if (x.measureText(t).width <= max) return t; while (t && x.measureText(t + "…").width > max) t = t.slice(0, -1); return t + "…"; };
  const pad = 20 * u, right = [S.project && S.project.name, new Date().toLocaleDateString()].filter(Boolean).join(" · ");
  x.fillStyle = "#ffffff"; x.font = font(700, 25); x.fillText(fit(title, w * 0.6), pad, h + 32 * u);
  x.fillStyle = "#c4ced8"; x.font = font(400, 17); x.fillText(fit(sub, w * 0.6), pad, h + 58 * u);
  x.textAlign = "right"; x.fillText(fit(view, w * 0.3), w - pad, h + 32 * u); x.fillText(fit(right, w * 0.33), w - pad, h + 58 * u);
  const b64 = c.toDataURL("image/jpeg", 0.9).split(",")[1];
  return { title, view, b64, w: c.width, h: c.height };
}
const b64Bytes = (b) => Uint8Array.from(atob(b), (c) => c.charCodeAt(0));

/** The ticked stages as lists of groups to show one after another. */
function pictureStages() {
  const sum = (items) => { const lb = items.map((i) => lbOf(objKey(i))).filter(Number.isFinite).reduce((a, b) => a + b, 0); return `${plural(items.length, "piece")} · ${fmt(lb)} lb`; };
  const out = [];
  if ($("#pic-layers").checked) out.push({ name: "Layers", groups: L.list.map((l) => ({ title: l.name, items: loaded(layerMembers(l.id)), color: l.color, after: l.color, sub: "" })) });
  if ($("#pic-trucks").checked) out.push({ name: "Trucks", groups: T.list.map((t) => ({ title: t.name, items: loaded(truckMembers(t.id)), color: truckColor(t.id), after: truckColor(t.id), sub: [t.date, t.time].filter(Boolean).join(" ") })) });
  if ($("#pic-steps").checked) out.push({ name: "Steps", groups: allSteps().map((s) => {
    const items = loaded(s.items), first = items[0], g = byTruck() ? truckById(truckIdOf(first && first.key)) : layerById(layerIdOf(first && first.key));
    return { title: s.seqId, items, color: S.settings.highlight, after: g ? (g.color || truckColor(g.id)) : "#2E7D9A", sub: [stepNames(items), g && g.name].filter(Boolean).join(" · ") };
  }) });
  for (const s of out) { s.groups = s.groups.filter((g) => g.items.length); s.groups.forEach((g) => (g.sub = [sum(g.items), g.sub].filter(Boolean).join(" · "))); }
  return out.filter((s) => s.groups.length);
}

function picProgress(on, text = "", f = 0) {
  $("#pic-progress").hidden = !on;
  $("#pic-status").textContent = text;
  $("#pic-progress .progress > div").style.width = `${Math.round(f * 100)}%`;
}

/** Show each group of each ticked stage and picture it from every ticked view. */
async function makePictures() {
  const stages = pictureStages(), style = $("#pic-style").value, zoom = $("#pic-frame").value === "zoom";
  const before = await S.viewer.getCamera();
  const ticked = T.views.filter((v) => v.on);
  const views = ticked.length ? ticked : [{ name: "Current view", cam: before }];
  const total = stages.reduce((a, s) => a + s.groups.length, 0) * views.length;
  if (!total) throw new Error("Nothing to picture yet. Tick a stage that has pieces on it.");
  if (total > 150 && !(await askConfirm(`Take ${total} pictures?`, `That's about ${Math.ceil(total / 60)} minutes. Leave the 3D view alone while it runs.`))) return null;
  const pics = [], paintIt = (items, st) => S.viewer.setState(groupByModel(items), st);
  try {
    for (const stage of stages) {
      await S.viewer.resetAll();
      if (style === "ghost") await S.viewer.setAll(ghostState());
      for (let i = 0; i < stage.groups.length; i++) {
        const g = stage.groups[i], prev = stage.groups[i - 1];
        if (style === "only") await showOnly(g.items);
        else if (style !== "ghost") await showOnly(stage.groups.slice(0, i + 1).flatMap((x) => x.items));
        if (prev && style !== "only") await paintIt(prev.items, style === "build" ? { visible: true, color: hexToRgba(prev.after), opacity: 1 } : ghostState());
        await paintIt(g.items, { visible: true, color: hexToRgba(g.color), opacity: 1 });
        for (const v of views) {
          if (S.picCancel) throw new Error("cancelled");
          picProgress(true, `Picture ${pics.length + 1} of ${total}…`, pics.length / total);
          await S.viewer.setCamera(v.cam);
          if (zoom) await S.viewer.zoomTo(groupByModel(g.items), { factor: 1.5, angle: angleOf(v.cam) });
          await pause(400); // let the 3D view finish drawing
          const p = await takePicture(g.title, g.sub, v.name);
          pics.push({ ...p, title: `${stage.name}: ${g.title}`, file: `${stage.name}/${safeName(v.name)}/${String(i + 1).padStart(3, "0")} ${safeName(g.title)}.jpg` });
        }
      }
    }
  } finally {
    S.play.painted = -1; S.play.k = -1; updatePlayLabel();
    await S.viewer.resetAll();
    await S.viewer.setCamera(before).catch(() => {});
  }
  return pics;
}

let excelLib;
function loadExcel() {
  return (excelLib ||= new Promise((res, rej) => {
    const s = document.createElement("script");
    s.src = "js/vendor/exceljs.min.js"; s.onload = () => res(window.ExcelJS);
    s.onerror = () => { excelLib = null; rej(new Error("Couldn't load the Excel writer. Check your connection and try again.")); };
    document.head.appendChild(s);
  }));
}

/** Everything the workbook needs, as plain data. */
function workbookData(pictures) {
  const objs = new Map([...L.members, ...T.members, ...S.items].map(([k, o]) => [k, o]));
  const steps = allSteps(), stepNo = new Map();
  steps.forEach((s, i) => s.items.forEach((it) => stepNo.set(it.key, i + 1)));
  const layerName = (k) => (layerById(layerIdOf(k)) || { name: "(no layer)" }).name, truckName = (k) => (truckById(truckIdOf(k)) || { name: "(no truck)" }).name;
  const order = (list, id) => { const i = list.findIndex((x) => x.id === id); return i < 0 ? 1e6 : i; };
  const pieces = [...objs].map(([key, o]) => {
    const i = T.info.get(key) || {}, z = sizeOf(key) || {}, it = S.items.get(key) || {};
    return { key, truck: truckName(key), layer: layerName(key), step: stepNo.get(key) || 0, name: i.name || it.name || "", mark: i.mark || it.mark || "", l: z.l, w: z.w, t: z.t, ft3: z.ft3,
      material: materialOf(key).name, density: densityOf(key), typed: T.typed.get(key), lb: lbOf(key), volSource: z.volSource || "", guid: o.guid || "" };
  }).sort((a, b) => order(T.list, truckIdOf(a.key)) - order(T.list, truckIdOf(b.key)) || (a.step || 1e6) - (b.step || 1e6) || order(L.list, layerIdOf(a.key)) - order(L.list, layerIdOf(b.key)) || naturalCompare(a.mark, b.mark));
  const names = (items, f) => [...new Set(items.map((i) => f(i.key)))].join(", ");
  return {
    project: (S.project && S.project.name) || "", date: new Date().toLocaleString(), settings: { materials: T.cfg.materials, ...craneCfg() },
    layers: [...L.list.map((l) => ({ name: l.name })), ...(pieces.some((p) => p.layer === "(no layer)") ? [{ name: "(no layer)" }] : [])],
    trucks: T.list.map((t) => { const d = loadOf(t); return { ...t, maxLb: limitOf(t, "maxLb"), deckL: limitOf(t, "deckL"), deckW: limitOf(t, "deckW"), maxH: limitOf(t, "maxH"), longest: d.longest, widest: d.widest, minHeight: d.minHeight, warnings: d.warnings }; }),
    pieces: pieces.map(({ key, ...p }) => p),
    steps: steps.map((s, i) => { const w = s.items.map((x) => lbOf(x.key)), p = cranePick(w); return { n: i + 1, seqId: s.seqId, truck: names(s.items, truckName), layer: names(s.items, layerName), count: s.items.length, names: stepNames(s.items), lb: p.lb, missing: p.missing, date: s.date }; }),
    pictures: (pictures || []).map((p) => ({ title: p.title, view: p.view, data: p.b64, w: p.w, h: p.h })),
  };
}

async function exportStages(kind) {
  if (S.picBusy) return;
  if (S.recording) await toggleRecording();
  stopPlay();
  const objs = [...new Map([...L.members, ...T.members, ...S.items]).values()];
  if (!objs.length) return toast("Put some pieces on a layer or truck first", true);
  S.picBusy = true; S.picCancel = false; S.exporting = true;
  const btns = ["#xls-export", "#pic-export", "#pic-one"].map((b) => $(b));
  btns.forEach((b) => (b.disabled = true));
  const base = safeName((S.project && S.project.name) || "project");
  try {
    picProgress(true, "Reading pieces…");
    await measure(objs, (d, n) => picProgress(true, `Reading pieces… ${d} / ${n}`, d / n));
    if (kind === "zip") {
      const pics = await makePictures();
      if (!pics) return;
      downloadBlob(`${base} pictures.zip`, new Blob(zipChunks(pics.map((p) => ({ name: p.file, data: b64Bytes(p.b64) }))), { type: "application/zip" }));
      return toast(`${plural(pics.length, "picture")} saved`);
    }
    const pics = $("#pic-inxls").checked && pictureStages().length ? await makePictures() : [];
    if (!pics) return;
    picProgress(true, "Writing the workbook…", 1);
    const wb = buildWorkbook(await loadExcel(), workbookData(pics));
    downloadBlob(`${base} sequencing.xlsx`, new Blob([await wb.xlsx.writeBuffer()], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }));
    toast(`Excel saved${pics.length ? ` with ${plural(pics.length, "picture")}` : ""}`);
  } catch (e) {
    if (e.message === "cancelled") toast("Export cancelled"); else throw e;
  } finally {
    S.picBusy = false; S.exporting = false;
    btns.forEach((b) => (b.disabled = false));
    picProgress(false);
  }
}

async function pictureOnScreen() {
  const p = await takePicture((S.project && S.project.name) || "Model", $("#view-name").value.trim(), "");
  downloadBlob(`${safeName((S.project && S.project.name) || "model")} view.jpg`, new Blob([b64Bytes(p.b64)], { type: "image/jpeg" }));
}

function wireTrucks(run) {
  const sel = $("#trk-sel"), list = $("#trk-list");
  document.addEventListener("pointerdown", () => (S.pointerDown = true), true);
  ["pointerup", "pointercancel"].forEach((n) => document.addEventListener(n, () => (S.pointerDown = false), true));
  const onPiece = run((e) => { const el = e.target.closest("[data-piece]"); return el && pieceAction(el, e); });
  for (const box of [sel, list]) { box.addEventListener("click", onPiece); box.addEventListener("change", onPiece); }
  sel.addEventListener("click", run((e) => { const b = e.target.closest("[data-sel]"); return b && truckSelectionAction(b.dataset.sel); }));
  list.addEventListener("click", run((e) => { const b = e.target.closest("button[data-act]"); return b && truckAction(b.closest("[data-truck]").dataset.truck, b.dataset.act); }));
  list.addEventListener("change", (e) => { if (e.target.dataset.f) editTruck(e.target.closest("[data-truck]").dataset.truck, e.target.dataset.f, e.target.value); });
  list.addEventListener("toggle", (e) => { const id = e.target.dataset.open; if (id) e.target.open ? T.open.add(id) : T.open.delete(id); }, true);
  $("#trk-add").onclick = () => { newTruck(); trucksChanged(); };
  $("#trk-color").onclick = run(colorTrucks);
  $("#trk-reset").onclick = run(() => (S.recording ? toast("Stop recording first", true) : resetView()));
  $("#trk-left").onclick = run(showNotOnTruck);
  $("#trk-crane").onclick = run(checkPicks);
  $("#trk-cfg").addEventListener("change", (e) => {
    const { cfg } = e.target.dataset;
    if (cfg) T.cfg[cfg] = e.target.value === "" ? "" : Math.max(0, Number(e.target.value) || 0);
    else return;
    $("#trk-crane-out").textContent = "";
    trucksChanged();
  });
  $("#trk-mats").addEventListener("change", (e) => {
    const el = e.target, m = el.dataset.mf && materialById(el.closest("[data-mat]").dataset.mat);
    if (el.dataset.layerMat) T.cfg.layerMat[el.dataset.layerMat] = el.value;
    else if (m && el.dataset.mf === "density") { if (Number(el.value) > 0) m.density = Number(el.value); else toast("Enter a weight above zero", true); }
    else if (m) { if (el.value.trim()) m.name = el.value.trim(); else toast("A material needs a name", true); }
    else return;
    trucksChanged();
  });
  $("#trk-mats").addEventListener("click", (e) => {
    const b = e.target.closest("[data-mdel]");
    if (!b) return;
    const id = b.closest("[data-mat]").dataset.mat, m = materialById(id);
    T.cfg.materials = T.cfg.materials.filter((x) => x.id !== id);
    for (const [k, v] of [...T.mat]) if (v === id) T.mat.delete(k);
    for (const [k, v] of Object.entries(T.cfg.layerMat)) if (v === id) delete T.cfg.layerMat[k];
    trucksChanged();
    toast(`${m.name} deleted. Its pieces now use their layer's material.`);
  });
  $("#mat-add").onclick = () => {
    const name = $("#mat-name").value.trim(), density = Number($("#mat-density").value);
    if (!name || !(density > 0)) return toast("Enter a name and a weight in lb per cubic foot", true);
    if (T.cfg.materials.some((m) => m.name.toLowerCase() === name.toLowerCase())) return toast(`${name} is already in the list`, true);
    T.cfg.materials.push({ id: "M" + Date.now().toString(36), name, density });
    $("#mat-name").value = $("#mat-density").value = "";
    trucksChanged();
  };
  sel.addEventListener("change", (e) => {
    if (e.target.id !== "trk-mat" || !e.target.value) return;
    const v = e.target.value;
    T.sel.forEach((o) => (v === "layer" ? T.mat.delete(objKey(o)) : T.mat.set(objKey(o), v)));
    trucksChanged();
  });
  $("#trk-save").onclick = () => download(`trucks_${safeName((S.project && S.project.name) || "project")}.json`, JSON.stringify(trucksData(), null, 1), "application/json");
  $("#trk-load").onchange = run(async (e) => { const f = e.target.files[0]; e.target.value = ""; if (f) await loadTrucksFile(f); });
  $("#view-save").onclick = run(saveView);
  $("#view-list").addEventListener("click", run((e) => { const b = e.target.closest("button[data-act]"); return b && viewAction(b.closest("[data-view]").dataset.view, b.dataset.act); }));
  $("#view-list").addEventListener("change", (e) => { const v = T.views.find((x) => x.id === e.target.closest("[data-view]").dataset.view); if (v) { v.on = e.target.checked; saveTrucks(); } });
  $("#xls-export").onclick = run(() => exportStages("xlsx"));
  $("#pic-export").onclick = run(() => exportStages("zip"));
  $("#pic-one").onclick = run(pictureOnScreen);
  $("#pic-cancel").onclick = () => { S.picCancel = true; $("#pic-status").textContent = "Cancelling…"; };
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
  $("#list-more").textContent = rows.length > LIST_LIMIT ? `Showing first ${LIST_LIMIT} of ${rows.length} — use the filter.` : rows.length ? "" : L.active ? `No steps on ${scopeById(L.active).name} yet.` : "No sequenced objects yet.";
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
    ${truckById(truckIdOf(objKey(first))) ? `<div class="small">Truck: <b>${esc(truckById(truckIdOf(objKey(first))).name)}</b></div>` : ""}
    <div id="pick-info" class="small"></div>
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
  if (!$('.tab-body[data-tab="trucks"]').hidden) await refreshTruckSelection();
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
  const truck = truckById(L.active);
  if (truck) {
    // within a truck: only its own pieces can be sequenced, so a stray click never changes the load
    const other = objs.filter((o) => truckIdOf(objKey(o)) !== truck.id);
    elsewhere = other.length;
    objs = objs.filter((o) => !other.includes(o));
    if (!objs.length) { const t = truckById(truckIdOf(objKey(other[0]))); return showInspector(other, `<span class="warn">Not recorded: this is ${t ? `on ${esc(t.name)}` : "not on a truck"}, and you're sequencing ${esc(truck.name)}. Change the load in the Trucks tab.</span>`); }
    if (!byTruck()) { L.playScope = "trucks"; saveLayers(); }
  } else if (L.active) {
    if (byTruck()) { L.playScope = "layers"; saveLayers(); }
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
  for (const o of fresh) upsertItem(o, { seqId, order: n, phase, source: "click", dirty: true, scope: L.active });

  if (hold) { S.holdN = n; $("#rec-nextstep").disabled = false; }
  else $("#rec-next").value = n + 1;

  // visual: previous latest -> recorded colour, this step -> highlight
  const prev = S.lastStepKeys.map((k) => S.items.get(k)).filter(Boolean).filter((i) => i.order !== n && inScope(i));
  await S.viewer.setState(groupByModel(prev), { color: RECORDED, visible: true });
  const now = scopeItems().filter((i) => i.order === n);
  await S.viewer.setState(groupByModel(now), { color: hl(), visible: true });
  S.lastStepKeys = now.map((i) => i.key);

  const noGuid = fresh.filter((o) => !o.guid).length;
  showInspector(fresh, `<span class="ok">✓ Assigned step ${n}</span>${already.length ? ` <span class="muted">(${already.length} already sequenced, skipped)</span>` : ""}${elsewhere ? ` <span class="muted">(${elsewhere} not on this ${truck ? "truck" : "layer"}, skipped)</span>` : ""}${noGuid ? ` <span class="bad">${noGuid} without GUID</span>` : ""}`);
  S.viewer.status(`Recorded ${seqId}`);
  showPick(now).catch(console.warn);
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
    const objs = L.active ? loaded(scopeMembers(L.active)) : [];
    if (objs.length && $("#rec-solo").checked) await showOnly(objs);
    await S.viewer.setState(groupByModel(scopeItems()), { color: RECORDED });
    toast(L.active ? `Recording ${scopeById(L.active).name}: click objects in erection order` : "Recording — click objects in erection order");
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
  } else if (playGroup()) {
    // each layer or truck counts from 1 on its own
    const t = byTruck(), idOf = t ? truckIdOf : layerIdOf;
    for (const id of [...(t ? T : L).list.map((l) => l.id), ""]) n += renumber([...S.items.values()].filter((i) => idOf(i.key) === id), template, phase);
  } else n = renumber([...S.items.values()], template, phase);
  $("#rec-next").value = maxOrder() + 1;
  S.play.painted = -1;
  toast(`Renumbered ${n} steps`);
  persist(); renderList(); renderLayers();
}

async function clearAll() {
  const l = scopeById(L.active);
  if (!(await askConfirm(l ? `Remove every step on ${l.name}?` : "Remove every object from the sequence?", l ? "The objects stay where they are. Steps on other layers and trucks aren't changed." : "Your layers and trucks are kept."))) return;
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
  const only = scopeById(L.playScope);
  const steps = only ? buildSteps(items.filter((i) => (truckById(only.id) ? truckIdOf : layerIdOf)(i.key) === only.id)) : groupSteps(items);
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
  ["seq:order", "Order", (i, step) => (playGroup() ? step : Number.isFinite(i.order) ? i.order : "")],
  ["seq:phase", "Phase", (i) => i.phase],
  ["seq:date", "PlannedDate", (i) => i.date],
  ["seq:layer", "Layer", (i) => (layerById(layerIdOf(i.key)) || {}).name || ""],
  ["seq:truck", "Truck", (i) => (truckById(truckIdOf(i.key)) || {}).name || ""],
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
  const members = [...L.members.values(), ...T.members.values()].filter((m) => m.guid);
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
  renderList(); renderLayers(); renderTrucks();
  measure(loaded([...T.members.values()])).then(renderTrucks).catch(console.warn);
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
    if (!L.active && playGroup()) return toast(`Choose a ${byTruck() ? "truck" : "layer"} above to re-order its steps`);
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
  if (tab === "trucks") { renderTrucks(); refreshTruckSelection().catch((e) => toast(e.message, true)); }
  if (tab === "write") renderViews();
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

  wireTrucks(run);

  // record
  $("#rec-toggle").onclick = toggleRecording;
  $("#rec-nextstep").onclick = nextHeldStep;
  $("#rec-hold").onchange = () => { if (!$("#rec-hold").checked) nextHeldStep(); };
  ["#rec-phase", "#rec-template", "#rec-next"].forEach((s) => $(s).addEventListener("input", () => { updatePreview(); const l = scopeById(L.active);
    if (l) { l.prefix = $("#rec-phase").value; saveLayers(); saveTrucks(); } else S.settings.phase = $("#rec-phase").value;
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
  if (S.settings.rev < 11) { // v1.11: offer the Truck column
    if (S.settings.exportCols && !S.settings.exportCols.includes("seq:truck")) S.settings.exportCols.push("seq:truck");
    S.settings.rev = 11;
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
    mockApi = (await import("./mock.js?v=1.12.0")).createMock($("#mock-viewer"));
  }

  try {
    S.viewer.on("viewer.onSelectionChanged", onSelectionChanged);
    S.viewer.on("app.viewReset", () => { if (L.hidden.size) { L.hidden.clear(); renderLayers(); } });
    S.viewer.on("viewer.onModelStateChanged", () => { L.values = null; $("#lay-values").innerHTML = ""; $("#lay-prop-add").hidden = true; S.modelProps = null; S.play.allIds = null; S.propCache.clear(); T.info.clear(); S.play.colorKey = null; setTimeout(resolveRuntimeIds, 500); });
    await S.viewer.connect({ mockApi });
    $("#conn-dot").className = "dot on";
    S.project = await S.viewer.getProject();
    $("#project-name").textContent = S.project ? S.project.name : "Trimble Connect";

    const saved = store.get(seqKey(), null);
    if (saved && saved.items) {
      for (const it of saved.items) S.items.set(it.key, { ...it, order: it.order === null ? NaN : it.order, runtimeId: undefined });
      $("#rec-next").value = saved.nextN || maxOrder() + 1;
    }
    restoreTrucks();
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
