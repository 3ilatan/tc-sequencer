import test from "node:test";
import assert from "node:assert/strict";
import { measurePiece, typedSize, pieceWeight, truckLoad, cranePick, feetInches, modelVolume } from "../js/trucks.js";
import { zipChunks, crc32, safeName } from "../js/zip.js";

const box = (x, y, z) => ({ min: { x: 0, y: 0, z: 0 }, max: { x, y, z } });
const props = (...p) => ({ properties: [{ name: "S", properties: p.map(([name, value, type]) => ({ name, value, type })) }] });
const near = (a, b, e = 0.01) => assert.ok(Math.abs(a - b) < e, `${a} vs ${b}`);

test("piece size, volume and weight in feet and pounds", () => {
  const s = measurePiece(box(0.2, 3.048, 12.192)); // 40' x 10' x 7.87"
  near(s.l, 40); near(s.w, 10); near(s.t, 0.656); near(s.ft3, 262.47, 0.05);
  assert.equal(s.volSource, "size box");
  near(pieceWeight(s, 35), 9186, 2);
  assert.equal(pieceWeight(s, 35, 8000), 8000);
  assert.ok(Number.isNaN(pieceWeight(measurePiece(null), 35)));
});

test("model volume beats the box, but never when it is bigger than the box", () => {
  near(measurePiece(box(1, 1, 1), props(["GrossVolume", 0.9, 2], ["NetVolume", 0.8, 2])).ft3, 0.8 * 35.3147);
  assert.equal(measurePiece(box(1, 1, 1), props(["Volume", 800, 2])).volSource, "size box");
  assert.equal(modelVolume(props(["Volume", 5, 5])), 0); // text, unit unknown
  assert.equal(measurePiece(box(4, 4, 1), props(["Volume", 2, 2])).loose, true);
});

test("the model's own dimensions are used for a turned piece", () => {
  const s = measurePiece(box(5, 5, 0.2), props(["Length", 6000, 0], ["Width", 1000, 0], ["Thickness", 200, 0]));
  near(s.l, 19.685); near(s.w, 3.281); assert.equal(s.loose, false);
});

test("truck totals and warnings", () => {
  const p = (l, w, t, lb) => ({ size: { l, w, t, ft3: l * w * t }, lb });
  const r = truckLoad([p(40, 8, 1, 11200), p(50, 9, 1, 15750), p(1, 1, 1, NaN)], { maxLb: 20000, deckL: 48, deckW: 8.5, maxH: 1.5 });
  assert.equal(r.lb, 26950); assert.equal(r.noWeight, 1);
  assert.deepEqual(r.warnings, ["Over the weight limit by 6,950 lb", "1 piece has no weight", "1 longer than the deck", "1 wider than the deck", "Too much for the deck: at least 1.9 ft high"]);
  assert.deepEqual(truckLoad([p(40, 8, 1, 11200)], {}).warnings, []);
});

test("crane pick adds rigging and flags missing weights", () => {
  assert.deepEqual(cranePick([4000, 500], { rigging: 600, capacity: 5000 }), { lb: 5100, missing: 0, over: true, used: 1.02 });
  assert.equal(cranePick([4000, NaN], {}).missing, 1);
  assert.equal(cranePick([4000], {}).over, false);
});

test("feet and inches", () => {
  assert.equal(feetInches(10), `10'-0"`); assert.equal(feetInches(10.5), `10'-6"`);
  assert.equal(feetInches(0.65625), `0'-7 7/8"`); assert.equal(feetInches(11.9999), `12'-0"`);
});

test("zip has the right checksum and record count", () => {
  assert.equal(crc32(new TextEncoder().encode("123456789")), 0xcbf43926);
  const bytes = Buffer.concat(zipChunks([{ name: "a.txt", data: new Uint8Array([1, 2]) }, { name: "b/é.txt", data: new Uint8Array() }]).map((c) => Buffer.from(c)));
  assert.equal(bytes.readUInt32LE(0), 0x04034b50);
  assert.equal(bytes.readUInt16LE(bytes.length - 12), 2);
  assert.equal(safeName(`T1: 5/8" beam`), "T1 5 8 beam");
});

test("a typed size sets the volume", () => {
  assert.deepEqual(typedSize([8, 40, 0.5]), { l: 40, w: 8, t: 0.5, ft3: 160, volSource: "typed size", loose: false });
});
