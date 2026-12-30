// workbook.js — builds the Excel workbook (layers, trucks, pieces, sequence, pictures).
// Takes plain data and an ExcelJS module, so it can be tested outside the browser.

const HEAD = { type: "pattern", pattern: "solid", fgColor: { argb: "FF0063A3" } };
const FLAG = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFFE3C2" } };
const INPUT = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFFF9D6" } };

function sheet(wb, name, columns) {
  const ws = wb.addWorksheet(name, { views: [{ state: "frozen", ySplit: 1 }], pageSetup: { orientation: "landscape", fitToPage: true, fitToWidth: 1, fitToHeight: 0, printTitlesRow: "1:1" } });
  ws.columns = columns.map(([header, key, width, numFmt]) => ({ header, key, width, style: numFmt ? { numFmt } : {} }));
  const h = ws.getRow(1);
  h.font = { bold: true, color: { argb: "FFFFFFFF" } }; h.height = 32;
  h.alignment = { vertical: "middle", wrapText: true };
  h.eachCell((c) => { c.fill = HEAD; });
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: columns.length } };
  return ws;
}

/**
 * @param d { project, date, settings:{materials,capacity,rigging}, layers:[{name}], trucks:[{name,date,time,maxLb,note,longest,widest,minHeight,warnings}],
 *            pieces:[{truck,layer,step,name,mark,l,w,t,ft3,density,typed,lb,volSource,guid}], steps:[{n,seqId,group,layer,truck,names,count,keysLb,missing,date}],
 *            pictures:[{title,view,data(base64 jpeg),w,h}] }
 * Weights on the other sheets add up the Pieces sheet, so a weight corrected there carries through.
 */
export function buildWorkbook(ExcelJS, d) {
  const wb = new ExcelJS.Workbook();
  wb.creator = "nh_Sequencer"; wb.created = new Date();
  wb.calcProperties = { fullCalcOnLoad: true };
  const last = Math.max(d.pieces.length + 1, 2);
  const col = (c) => `Pieces!$${c}$2:$${c}$${last}`;
  const total = (key, val, f) => d.pieces.filter((p) => p[key] === val).reduce((a, p) => a + (f(p) || 0), 0);

  // --- Layers
  const layers = sheet(wb, "Layers", [["Build order", "n", 10], ["Layer", "name", 26], ["Pieces", "pieces", 10], ["Volume (ft³)", "ft3", 14, "#,##0.0"], ["Weight (lb)", "lb", 14, "#,##0"], ["Pieces not on a truck", "loose", 14]]);
  d.layers.forEach((l, i) => {
    const r = i + 2;
    layers.addRow({ n: l.name === "(no layer)" ? "" : i + 1, name: l.name,
      pieces: { formula: `COUNTIF(${col("B")},B${r})`, result: total("layer", l.name, () => 1) },
      ft3: { formula: `SUMIF(${col("B")},B${r},${col("I")})`, result: total("layer", l.name, (p) => p.ft3) },
      lb: { formula: `SUMIF(${col("B")},B${r},${col("L")})`, result: total("layer", l.name, (p) => p.lb) },
      loose: { formula: `COUNTIFS(${col("B")},B${r},${col("A")},"(no truck)")`, result: d.pieces.filter((p) => p.layer === l.name && p.truck === "(no truck)").length } });
  });

  // --- Trucks
  const trucks = sheet(wb, "Trucks", [["Order", "n", 8], ["Truck", "name", 20], ["Delivery date", "date", 14, "yyyy-mm-dd"], ["Time", "time", 10], ["Pieces", "pieces", 9], ["Volume (ft³)", "ft3", 13, "#,##0.0"], ["Weight (lb)", "lb", 13, "#,##0"],
    ["Weight limit (lb)", "max", 13, "#,##0"], ["Limit used", "used", 10, "0%"], ["Longest piece (ft)", "longest", 12, "0.0"], ["Widest piece (ft)", "widest", 12, "0.0"], ["Lowest possible stack (ft)", "stack", 14, "0.0"], ["Check when exported", "warn", 44], ["Deck length (ft)", "deckL", 11, "0.0"], ["Deck width (ft)", "deckW", 11, "0.0"], ["Load height (ft)", "maxH", 11, "0.0"], ["Notes", "note", 30]]);
  d.trucks.forEach((t, i) => {
    const r = i + 2, lb = total("truck", t.name, (p) => p.lb);
    const row = trucks.addRow({ n: i + 1, name: t.name, date: t.date ? new Date(`${t.date}T00:00:00Z`) : null, time: t.time || "",
      pieces: { formula: `COUNTIF(${col("A")},B${r})`, result: total("truck", t.name, () => 1) },
      ft3: { formula: `SUMIF(${col("A")},B${r},${col("I")})`, result: total("truck", t.name, (p) => p.ft3) },
      lb: { formula: `SUMIF(${col("A")},B${r},${col("L")})`, result: lb },
      max: t.maxLb || null, used: { formula: `IF(N(H${r})>0,G${r}/H${r},"")`, result: t.maxLb ? lb / t.maxLb : "" },
      longest: t.longest || null, widest: t.widest || null, stack: t.minHeight || null, warn: t.warnings.join("; ") || "OK", deckL: t.deckL || null, deckW: t.deckW || null, maxH: t.maxH || null, note: t.note || "" });
    row.getCell("warn").alignment = { wrapText: true };
    if (t.warnings.length) row.getCell("warn").fill = FLAG;
  });

  // --- Sequence
  const seq = sheet(wb, "Sequence", [["Step", "n", 8], ["Sequence ID", "seqId", 18], ["Truck", "truck", 18], ["Layer", "layer", 20], ["Pieces", "count", 9], ["What", "names", 46], ["Piece weight (lb)", "lb", 14, "#,##0"], ["Pick with rigging (lb)", "pick", 14, "#,##0"], ["Crane check when exported", "check", 28], ["Planned date", "date", 14]]);
  const capacity = Number(d.settings.capacity) || 0, rigging = Number(d.settings.rigging) || 0;
  d.steps.forEach((s, i) => {
    const r = i + 2;
    const row = seq.addRow({ n: s.n, seqId: s.seqId, truck: s.truck, layer: s.layer, count: s.count, names: s.names,
      lb: { formula: `SUMIF(${col("C")},A${r},${col("L")})`, result: s.lb }, pick: { formula: `G${r}+${rigging}`, result: s.lb + rigging },
      check: s.missing ? `${s.missing} without a weight` : !capacity ? "No capacity entered" : s.lb + rigging > capacity ? `OVER ${capacity.toLocaleString("en-US")} lb` : "OK", date: s.date || "" });
    if (s.missing || (capacity && s.lb + rigging > capacity)) row.getCell("check").fill = FLAG;
  });

  // --- Pieces (the source for every total)
  const pieces = sheet(wb, "Pieces", [["Truck", "truck", 18], ["Layer", "layer", 18], ["Step", "step", 8], ["Name", "name", 32], ["Mark", "mark", 14], ["Length (ft)", "l", 11, "0.00"], ["Width (ft)", "w", 11, "0.00"], ["Thickness (in)", "t", 11, "0.00"],
    ["Volume (ft³)", "ft3", 12, "#,##0.00"], ["Density (lb/ft³)", "density", 11, "0.0"], ["Typed weight (lb)", "typed", 12, "#,##0"], ["Weight (lb)", "lb", 12, "#,##0"], ["Volume from", "volSource", 16], ["Material", "material", 18], ["GUID", "guid", 40]]);
  d.pieces.forEach((p, i) => {
    const r = i + 2;
    const row = pieces.addRow({ ...p, step: p.step || null, t: p.t ? p.t * 12 : null, l: p.l || null, w: p.w || null, ft3: p.ft3 || null, typed: p.typed || null,
      lb: { formula: `IF(N(K${r})>0,K${r},IF(N(I${r})*N(J${r})>0,I${r}*J${r},""))`, result: p.lb > 0 ? p.lb : "" } });
    row.getCell("typed").fill = INPUT; row.getCell("density").fill = INPUT;
  });

  // --- Notes
  const notes = wb.addWorksheet("Notes");
  notes.columns = [{ width: 30 }, { width: 90 }];
  [["Project", d.project], ["Exported", d.date], ["Material weights", d.settings.materials.map((m) => `${m.name}: ${m.density} lb/ft³`).join("\n")], ["Crane capacity", capacity ? `${capacity.toLocaleString("en-US")} lb (as entered)` : "Not entered"], ["Rigging per pick", `${rigging.toLocaleString("en-US")} lb`],
    ["How weights work", "Volume × density, unless a weight is typed in the yellow Typed weight column on the Pieces sheet. Totals on the other sheets update. The two 'when exported' check columns do not."],
    ["Lowest possible stack", "The height if every piece lay flat with no gaps, dunnage or packing. A real load is higher."],
    ["Planning only", "Weights are estimates. Confirm against shop weights, the crane's load chart at the working radius, and the lift plan before any pick or delivery."]]
    .forEach((r) => { const row = notes.addRow(r); row.getCell(1).font = { bold: true }; row.alignment = { vertical: "top", wrapText: true }; });

  // --- Pictures
  if (d.pictures && d.pictures.length) {
    const ws = wb.addWorksheet("Pictures", { pageSetup: { orientation: "portrait", fitToPage: true, fitToWidth: 1, fitToHeight: 0 } });
    ws.getColumn(1).width = 100;
    let r = 1;
    for (const p of d.pictures) {
      const w = 680, h = Math.round((w * p.h) / p.w);
      ws.getCell(r, 1).value = `${p.title} · ${p.view}`; ws.getCell(r, 1).font = { bold: true };
      ws.addImage(wb.addImage({ base64: p.data, extension: "jpeg" }), { tl: { col: 0, row: r }, ext: { width: w, height: h } });
      r += Math.ceil(h / 20) + 2; // default rows are 20 px high
    }
  }
  return wb;
}
