// trucks.js — truckload maths: piece size, volume, weight, deck fit and crane picks.
// Pure functions (no Trimble API calls). Unit-tested in /tests.
// Trimble Connect reports bounding boxes in metres, volumes in m3 and lengths in mm.

export const FT_PER_M = 3.280839895;
export const FT3_PER_M3 = FT_PER_M ** 3;
export const DEFAULT_DENSITY = 35; // lb per cubic foot

const VOLUME_TYPE = 2, LENGTH_TYPE = 0; // Trimble Connect PropertyType

/** The model's own volume in m3 (net first, then plain, then gross), or 0 when it has none. */
export function modelVolume(props) {
  let best = 0, rank = 9;
  for (const set of (props && props.properties) || []) for (const p of set.properties || []) {
    const name = String(p.name || ""), v = Number(p.value);
    if (p.type !== VOLUME_TYPE || !/volume/i.test(name) || !(v > 0)) continue;
    const r = /net/i.test(name) ? 0 : /gross/i.test(name) ? 2 : 1;
    if (r < rank) { rank = r; best = v; }
  }
  return best;
}

/** The model's own length × width × thickness in metres, or null unless all three are there. */
export function modelDims(props) {
  const found = {};
  for (const set of (props && props.properties) || []) for (const p of set.properties || []) {
    const v = Number(p.value);
    if (p.type !== LENGTH_TYPE || !(v > 0)) continue;
    const m = /^(?:net|nominal|overall)?[ _]*(length|width|thickness|height|depth)$/i.exec(String(p.name || "").trim());
    if (m && !found[m[1].toLowerCase()]) found[m[1].toLowerCase()] = v / 1000;
  }
  const third = found.thickness || found.height || found.depth;
  return found.length && found.width && third ? [found.length, found.width, third] : null;
}

/**
 * Size and volume of one piece, in feet.
 * Sizes come from the model's own dimensions when it has them, otherwise from the box around the piece.
 * That box runs along the model's axes, so it is too big for a sloped or turned piece: `loose` marks those.
 */
export function measurePiece(box, props) {
  const span = box && box.min && box.max ? [box.max.x - box.min.x, box.max.y - box.min.y, box.max.z - box.min.z] : null;
  const boxVol = span ? span[0] * span[1] * span[2] : 0;
  let vol = modelVolume(props), volSource = "model volume";
  if (!vol || (boxVol && vol > boxVol * 1.05)) { vol = boxVol; volSource = "size box"; } // a piece can't be bigger than its box
  const own = modelDims(props);
  const useOwn = own && (!boxVol || own[0] * own[1] * own[2] <= boxVol * 1.05);
  const dims = (useOwn ? own : span || [0, 0, 0]).map((d) => d * FT_PER_M).sort((a, b) => b - a);
  return {
    l: dims[0], w: dims[1], t: dims[2],
    ft3: vol * FT3_PER_M3,
    volSource: vol ? volSource : "",
    loose: !useOwn && volSource === "model volume" && boxVol > 0 && vol < boxVol * 0.6,
  };
}

/** Size of a piece whose length, width and thickness (feet) were typed: its volume is exactly their product. */
export function typedSize([l, w, t]) {
  const d = [l, w, t].sort((a, b) => b - a);
  return { l: d[0], w: d[1], t: d[2], ft3: l * w * t, volSource: "typed size", loose: false };
}

/** Weight in lb: the typed weight when there is one, otherwise volume × density. NaN when neither is known. */
export function pieceWeight(size, density, typed) {
  if (Number(typed) > 0) return Number(typed);
  return size && size.ft3 > 0 && density > 0 ? size.ft3 * density : NaN;
}

/**
 * Totals and warnings for a truckload.
 * @param pieces  [{ size, lb }]
 * @param limits  { maxLb, deckL, deckW, maxH } — a blank limit is not checked
 */
export function truckLoad(pieces, limits = {}) {
  const sum = (f) => pieces.reduce((a, p) => a + (f(p) || 0), 0);
  const lb = sum((p) => p.lb), ft3 = sum((p) => p.size && p.size.ft3);
  const noWeight = pieces.filter((p) => !(p.lb > 0)).length;
  const { maxLb, deckL, deckW, maxH } = limits;
  const longest = Math.max(0, ...pieces.map((p) => (p.size ? p.size.l : 0)));
  const widest = Math.max(0, ...pieces.map((p) => (p.size ? p.size.w : 0)));
  const EPS = 0.02;
  const tooLong = deckL > 0 ? pieces.filter((p) => p.size && p.size.l > deckL + EPS).length : 0;
  const tooWide = deckW > 0 ? pieces.filter((p) => p.size && p.size.w > deckW + EPS).length : 0;
  // lowest possible stack: every piece laid flat with no gaps. The real load is always at least this high.
  const minHeight = deckL > 0 && deckW > 0 ? sum((p) => p.size && p.size.l * p.size.w * p.size.t) / (deckL * deckW) : 0;
  const warnings = [];
  if (maxLb > 0 && lb > maxLb) warnings.push(`Over the weight limit by ${fmt(lb - maxLb)} lb`);
  if (noWeight) warnings.push(`${noWeight} piece${noWeight === 1 ? " has" : "s have"} no weight`);
  if (tooLong) warnings.push(`${tooLong} longer than the deck`);
  if (tooWide) warnings.push(`${tooWide} wider than the deck`);
  if (maxH > 0 && minHeight > maxH) warnings.push(`Too much for the deck: at least ${minHeight.toFixed(1)} ft high`);
  return { n: pieces.length, lb, ft3, noWeight, longest, widest, minHeight, used: maxLb > 0 ? lb / maxLb : NaN, warnings };
}

/** One crane pick: every piece in the step, plus rigging. `over` only when a capacity is given. */
export function cranePick(weights, { rigging = 0, capacity = 0 } = {}) {
  const known = weights.filter((w) => w > 0);
  const lb = known.reduce((a, b) => a + b, 0) + (Number(rigging) || 0);
  return { lb, missing: weights.length - known.length, over: capacity > 0 && lb > capacity, used: capacity > 0 ? lb / capacity : NaN };
}

export const fmt = (n, d = 0) => (Number.isFinite(n) ? n.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d }) : "—");

/** Feet as feet and inches, to the nearest 1/8": 10.49 -> 10'-5 7/8" */
export function feetInches(ft) {
  if (!(ft > 0)) return "—";
  let e = Math.round(ft * 96);
  const f = Math.floor(e / 96); e -= f * 96;
  const inch = Math.floor(e / 8); let n = e % 8, d = 8;
  while (n && n % 2 === 0) { n /= 2; d /= 2; }
  return `${f}'-${inch}${n ? ` ${n}/${d}` : ""}"`;
}
