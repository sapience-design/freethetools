import test from "node:test";
import assert from "node:assert/strict";
import { HAIRLINE_PT, aciColour, decodeDxf, drawSvg, dropDoubles, joinPaths, simplifyPath, layerId, openDxf, plainMtext, svgName } from "../core.js";
import { PLATE, arc, bytes, circle, drawing, dxf, line } from "./sample.js";

const open = (entities, o) => openDxf(bytes(drawing(entities, o)));
const near = (a, b, within = 1e-6) => assert.ok(Math.abs(a - b) <= within, `${a} is not ${b}`);
const pathsOf = (doc) => doc.shapes.flatMap((s) => s.paths ?? []);
const count = (svg, re) => (svg.match(re) ?? []).length;
/** Points along a path. */
function sample({ p, s }, n = 16) {
  const out = [p];
  let a = p;
  for (const g of s) {
    const b = g.slice(-2);
    for (let i = 1; i <= n; i++) {
      const t = i / n, u = 1 - t;
      out.push([0, 1].map((k) => (g.length === 2 ? u * a[k] + t * b[k] : u ** 3 * a[k] + 3 * u * u * t * g[k] + 3 * u * t * t * g[k + 2] + t ** 3 * b[k])));
    }
    a = b;
  }
  return out;
}

test("a plate: true size, one closed outline, its own layers", () => {
  const doc = openDxf(bytes(PLATE));
  assert.deepEqual(doc.layers.map((l) => [l.name, l.hidden, l.objects]), [["Cut", false, 7], ["Fold & bend", false, 1], ["Notes", false, 1], ["Guides", true, 1]]);
  const r = drawSvg(doc);
  near(r.drawing[0], 100); near(r.drawing[1], 60);
  assert.equal(r.closed, 3); // the outline from five pieces, and two holes
  assert.equal(r.paths, 4);
  assert.match(r.svg, /<g id="Fold__x26__bend" data-name="Fold &amp; bend" inkscape:groupmode="layer"/);
  assert.ok(!r.svg.includes("Guides"), "a hidden layer stays out");
  assert.match(r.svg, />PLATE &lt;1&gt; Ø8<\/text>/);
  assert.match(r.svg, /stroke="#00ff00"[^>]*stroke-dasharray="28\.346 14\.173" stroke-linecap="butt"/);
  // One unit inside is a point, and the size is said in mm: 100 mm plus one 0.25 mm line.
  assert.match(r.svg, /width="100\.25mm" height="60\.25mm" viewBox="0 0 284\.173 170\.787"/);
});

test("size: units, scale and pages", () => {
  const doc = openDxf(bytes(PLATE));
  near(drawSvg(doc, { units: "in" }).drawing[0], 2540);
  near(drawSvg(doc, { scale: 2 }).drawing[0], 50);
  near(drawSvg(doc, { scale: 0.5 }).drawing[0], 200);
  const a4 = drawSvg(doc, { page: "a4" });
  assert.match(a4.svg, /width="297mm" height="210mm"/); // sideways, because the plate is wide
  near(a4.drawing[0], 297 - 2 * 10.5);
  near(a4.scale, 100 / 276);
  const half = drawSvg(doc, { page: "a4", scale: 2 }); // a scale on a page: the page stays, the drawing is centred on it
  assert.deepEqual([half.artboard.map(Math.round), half.drawing.map(Math.round)], [[297, 210], [50, 30]]);
  assert.match(drawSvg(doc, { page: "custom", pageWidth: 80, pageHeight: 200 }).svg, /width="80mm" height="200mm"/);
  for (const scale of [0, -1, NaN]) assert.throws(() => drawSvg(doc, { scale }), /above zero/);
  for (const scale of [null, 5]) assert.throws(() => drawSvg(doc, { page: "custom", pageWidth: 0, pageHeight: 10, scale }), /above zero/);
  assert.match(drawSvg(doc, {}, { preview: [900, 900] }).svg, /<rect /);
  assert.doesNotMatch(a4.svg, /<rect /); // only the preview draws the page
});

test("simplify drops points a line does not need, and never moves it further than asked", () => {
  const wave = { p: [0, 0], closed: false, s: Array.from({ length: 3000 }, (_, i) => [(i + 1) / 10, Math.sin((i + 1) / 100) * 20]) };
  const got = simplifyPath(wave, 0.05), kept = [got.p, ...got.s];
  assert.ok(kept.length < 200, `${kept.length} points left`);
  assert.deepEqual(kept.at(-1), wave.s.at(-1));
  let j = 0;
  for (const [x, y] of wave.s) { // straight up or down is at least as far as the nearest point
    while (kept[j + 1][0] < x) j++;
    const [a, b] = [kept[j], kept[j + 1]], dx = b[0] - a[0], dy = b[1] - a[1];
    assert.ok(Math.abs((x - a[0]) * dy - (y - a[1]) * dx) / Math.hypot(dx, dy) <= 0.05 + 1e-9);
  }
  const curve = [10, 0, 20, 5, 30, 5];
  assert.deepEqual(simplifyPath({ p: [0, 0], closed: false, s: [[1, 0], [2, 0], curve, [31, 5], [32, 5]] }, 0.1).s, [[2, 0], curve, [32, 5]]);
  const small = { p: [0, 0], closed: true, s: [[1, 0], [1, 1], [0, 1], [0, 0]] };
  assert.deepEqual(simplifyPath(small, 5), small); // still a square, not a line
});

test("simplify is measured on the page, and says how many points it removed", () => {
  const doc = open(Array.from({ length: 100 }, (_, i) => line("0", i, i % 2 ? 1 : 0, i + 1, i % 2 ? 0 : 1)).join(""));
  const at = (o) => { const r = drawSvg(doc, o); return [r.pointsBefore, r.points]; };
  assert.deepEqual(at({}), [101, 101]);
  assert.deepEqual(at({ simplify: 0.5 }), [101, 101]); // 1 mm zigzags stay at true size
  assert.deepEqual(at({ simplify: 0.5, scale: 10 }), [101, 2]); // and are 0.1 mm at 1:10
});

test("the file's unit, and a guess when it names none", () => {
  const one = line("0", 0, 0, 1, 0);
  assert.deepEqual(open(one, { units: 1 }).units, { name: "in", mm: 25.4, known: true });
  assert.deepEqual(open(one, { units: 0 }).units, { name: "mm", mm: 1, known: false });
  assert.deepEqual(open(one, { units: null, header: [9, "$MEASUREMENT", 70, 0] }).units, { name: "in", mm: 25.4, known: false });
});

test("lines, colours, layers and text follow the options", () => {
  const doc = openDxf(bytes(PLATE)), svg = (o) => drawSvg(doc, o).svg;
  assert.ok(svg({ lines: "hairline" }).includes(`stroke-width="${HAIRLINE_PT}"`));
  assert.ok(svg({ lines: "fixed", lineWidth: 2 }).includes('stroke-width="2"'));
  assert.ok(svg({ scale: 0.5 }).includes('stroke-width="0.709"'));
  assert.ok(svg({ scale: 0.5, scaleLines: true }).includes('stroke-width="1.417"'));
  assert.deepEqual([...new Set(svg({ colours: "black" }).match(/#[0-9a-f]{6}/g))], ["#000000"]);
  assert.equal(count(svg({ mergeLayers: true }), /<g /g), 1);
  assert.equal(count(svg({ text: false }), /<text/g), 0);
  assert.equal(count(svg({ join: false }), /<path/g), 8);
  assert.equal(count(svg({ layers: ["Guides"] }), /<path/g), 1);
  assert.throws(() => drawSvg(doc, { layers: [] }), /at least one layer/);
});

test("arcs and circles are curves that keep to the circle", () => {
  const [c, a] = pathsOf(open(circle("0", 5, 5, 10) + arc("0", 0, 0, 10, 350, 20)));
  assert.equal(c.s.length, 4);
  assert.ok(c.closed);
  for (const [x, y] of sample(c)) near(Math.hypot(x - 5, y - 5), 10, 0.003);
  for (const [x, y] of sample(a)) near(Math.hypot(x, y), 10, 0.003);
  assert.equal(a.s.length, 1); // 30 degrees, across zero
  near(a.p[1], 10 * Math.sin((-10 * Math.PI) / 180));
});

test("a bulge is an arc between two points, on the right side", () => {
  const [p] = pathsOf(open(dxf(0, "LWPOLYLINE", 8, "0", 90, 2, 70, 0, 10, 0, 20, 0, 42, 1, 10, 10, 20, 0)));
  for (const [x, y] of sample(p)) near(Math.hypot(x - 5, y), 5, 0.002);
  near(Math.min(...sample(p).map((q) => q[1])), -5, 0.002); // anticlockwise from left to right goes below
});

test("splines: exact as curves, and weighted ones stay on their circle", () => {
  const spline = (degree, knots, pts, w = []) => dxf(0, "SPLINE", 8, "0", 70, 8, 71, degree, ...knots.flatMap((k) => [40, k]), ...w.flatMap((v) => [41, v]), ...pts.flatMap(([x, y]) => [10, x, 20, y, 30, 0]));
  const [one] = pathsOf(open(spline(3, [0, 0, 0, 0, 1, 1, 1, 1], [[0, 0], [1, 5], [5, 5], [6, 0]])));
  one.s[0].forEach((v, i) => near(v, [1, 5, 5, 5, 6, 0][i])); // a single span is the curve itself
  const [two] = pathsOf(open(spline(3, [0, 0, 0, 0, 1, 2, 2, 2, 2], [[0, 0], [0, 6], [6, 6], [6, 0], [12, 0]])));
  assert.equal(two.s.length, 2);
  near(two.s[0][4], 4.5); near(two.s[0][5], 4.5); // de Boor by hand at the middle knot
  const r = Math.SQRT1_2;
  const [quarter] = pathsOf(open(spline(2, [0, 0, 0, 1, 1, 1], [[1, 0], [1, 1], [0, 1]], [1, r, 1])));
  for (const [x, y] of sample(quarter)) near(Math.hypot(x, y), 1, 3e-4); // as close as the usual curve for a quarter circle
  assert.equal(pathsOf(open(dxf(0, "SPLINE", 8, "0", 70, 0, 71, 3, 11, 0, 21, 0, 11, 5, 21, 5, 11, 10, 21, 0))).length, 1); // fit points only
});

test("blocks: place, scale, turn, mirror, nest and repeat", () => {
  const blocks = dxf(0, "BLOCK", 2, "Hole", 10, 1, 20, 1) + circle("0", 1, 1, 1, 62, 0) + dxf(0, "ENDBLK", 0, "BLOCK", 2, "Pair", 10, 0, 20, 0) +
    dxf(0, "INSERT", 8, "0", 2, "HOLE", 10, 0, 20, 0, 0, "INSERT", 8, "Own", 2, "hole", 10, 5, 20, 0, 0, "ENDBLK");
  const doc = open(dxf(0, "INSERT", 8, "Cut", 62, 5, 2, "PAIR", 10, 100, 20, 0, 41, 2, 42, 2, 50, 90), { blocks });
  assert.deepEqual(doc.shapes.map((s) => s.layer.name), ["Cut", "Own"]); // layer 0 takes the insert's layer
  const xs = doc.shapes.map((s) => sample(s.paths[0]));
  near(xs[1].reduce((n, q) => Math.max(n, q[1]), -Infinity), 12, 0.001); // 5 x 2 up, and a radius of 2
  const grid = open(dxf(0, "INSERT", 8, "0", 2, "Hole", 10, 0, 20, 0, 70, 3, 71, 2, 44, 10, 45, 10), { blocks });
  assert.equal(grid.shapes.length, 6);
  const mirrored = open(circle("0", 5, 0, 1, 210, 0, 220, 0, 230, -1));
  near(pathsOf(mirrored)[0].p[0], -6);
});

test("solid fills keep their holes; what can't be drawn is counted", () => {
  const loop = (...pts) => [92, 2, 72, 0, 73, 1, 93, pts.length, ...pts.flatMap(([x, y]) => [10, x, 20, y]), 97, 0];
  const hatch = (solid) => dxf(0, "HATCH", 8, "0", 10, 0, 20, 0, 30, 0, 2, "X", 70, solid, 71, 0, 91, 2, ...loop([0, 0], [9, 0], [9, 9], [0, 9]), ...loop([3, 3], [6, 3], [6, 6]), 75, 0, 76, 1, 98, 0);
  const doc = open(hatch(1) + hatch(0) + dxf(0, "3DSOLID", 8, "0") + dxf(0, "LINE", 8, "0", 67, 1, 10, 0, 20, 0, 11, 1, 21, 1));
  assert.equal(doc.shapes.length, 1);
  assert.equal(doc.shapes[0].paths.length, 2);
  assert.deepEqual(doc.skipped, { "patterned hatches": 1, "3D objects": 1, "objects on print layouts": 1 });
  assert.match(drawSvg(doc).svg, /fill="#000000" fill-rule="evenodd" stroke="none" d="M[^"]+ZM[^"]+Z"/);
});

test("a fill bounded by a spline and an ellipse reads every edge", () => {
  const edges = [72, 4, 94, 1, 73, 0, 74, 0, 95, 4, 96, 2, 40, 0, 40, 0, 40, 1, 40, 1, 10, 0, 20, 0, 10, 10, 20, 0, 97, 0, 72, 1, 10, 10, 20, 0, 11, 10, 21, 5, 72, 3, 10, 5, 20, 5, 11, 5, 21, 0, 40, 0.5, 50, 0, 51, 180, 73, 1, 72, 1, 10, 0, 20, 5, 11, 0, 21, 0];
  const doc = open(dxf(0, "HATCH", 8, "0", 10, 0, 20, 0, 30, 0, 2, "SOLID", 70, 1, 71, 0, 91, 1, 92, 1, 93, 4, ...edges, 97, 0, 75, 0, 76, 1));
  const r = drawSvg(doc);
  near(r.drawing[0], 10); near(r.drawing[1], 7.5, 1e-6);
});

test("text: codes, alignment, MTEXT lines", () => {
  assert.deepEqual(plainMtext("{\\fArial|b1;Hole} \\S1/2;\\P%%c8 \\U+00E6\\\\ \\{a\\}"), ["Hole 1/2", "Ø8 æ\\ {a}"]);
  const doc = open(dxf(0, "TEXT", 8, "0", 10, 0, 20, 0, 40, 10, 1, "MID", 72, 1, 11, 50, 21, 20, 50, 90) + dxf(0, "MTEXT", 8, "0", 10, 0, 20, 0, 40, 2, 71, 1, 1, "a\\Pb"));
  const { svg } = drawSvg(doc);
  assert.match(svg, /<text transform="matrix\(0 -1 1 0 [^"]+" font-family="Arial, sans-serif" font-size="39\.59" text-anchor="middle"/);
  assert.equal(count(svg, /<tspan x="0"/g), 2);
});

test("colours: AutoCAD's table, white lines turn black", () => {
  assert.deepEqual([1, 5, 9, 10, 21, 30, 140, 250].map(aciColour), ["#ff0000", "#0000ff", "#c0c0c0", "#ff0000", "#ff9f7f", "#ff7f00", "#00bfff", "#333333"]);
  assert.match(drawSvg(open(circle("0", 0, 0, 1, 62, 7) + circle("0", 9, 0, 1, 420, 0x123456))).svg, /#000000[^]*#123456/);
});

test("joining: any order and direction, forks stay apart", () => {
  const l = (a, b) => ({ p: a, s: [b], closed: false });
  const square = joinPaths([l([0, 0], [1, 0]), l([1, 1], [1, 0]), l([0, 1], [0, 0]), l([1, 1], [0, 1.0000001])], 1e-3);
  assert.equal(square.length, 1);
  assert.ok(square[0].closed);
  assert.equal(joinPaths([l([0, 0], [1, 0]), l([1, 0], [2, 1]), l([1, 0], [2, -1])], 1e-3).length, 3);
  assert.equal(joinPaths([l([0, 0], [1, 0]), l([2, 0], [3, 0])], 1e-3).length, 2);
});

test("doubled lines go; shapes that share a side stay whole", () => {
  const l = (a, b) => ({ p: a, s: [b], closed: false }), box = (x, y = 0) => ({ p: [x, y], s: [[x + 1, y], [x + 1, y + 1], [x, y + 1]], closed: true });
  const left = (list) => dropDoubles(list, 1e-6).length;
  assert.equal(left([l([0, 0], [1, 0]), l([1, 0], [0, 0]), l([0, 0], [2, 0])]), 2); // backwards too; a longer line stays
  assert.equal(left([box(0), { p: [1, 1], s: [[1, 0], [0, 0], [0, 1], [1, 1]], closed: true }]), 1); // other start, other way round
  assert.equal(left([l([1, 0], [1, 1]), box(0)]), 1); // a line on the side of a shape
  assert.equal(left([box(0), box(2), box(1, 1), box(1, -1), box(1)]), 5); // the last has every side drawn already
  const arc = [0, 1, 1, 2, 2, 2];
  assert.equal(left([{ p: [0, 0], s: [arc], closed: false }, { p: [2, 2], s: [[1, 2, 0, 1, 0, 0]], closed: false }, { p: [0, 0], s: [[0, 1.1, 1, 2, 2, 2]], closed: false }]), 2);
  const doc = open([0, 1].map(() => line("A", 0, 0, 9, 0) + line("B", 0, 0, 9, 0)).join(""));
  assert.deepEqual([drawSvg(doc).doubles, drawSvg(doc).paths, drawSvg(doc, { join: false }).paths], [2, 2, 4]); // each layer keeps its own
});

test("gaps up to 0.05 mm are joined, at the drawing's size and on the page", () => {
  const square = (gap) => open(line("0", gap, 0, 100, 0) + line("0", 100, gap, 100, 100) + line("0", 100, 100, 0, 100) + line("0", 0, 100, 0, 0));
  const got = (gap, o) => { const r = drawSvg(square(gap), o); return [r.paths, r.closed]; };
  assert.deepEqual(got(0.04), [1, 1]);
  assert.deepEqual(got(0.06), [2, 0]);
  assert.deepEqual(got(0.06, { scale: 50 }), [2, 0]); // a small scale does not close real gaps
  assert.deepEqual(got(0.04, { scale: 0.1 }), [2, 0]); // 0.4 mm on the page
  assert.deepEqual(got(0.04, { join: false }), [4, 0]);
  // Details smaller than the gap keep their points.
  const fine = open(Array.from({ length: 50 }, (_, i) => line("0", i / 50, 0, (i + 1) / 50, 0)).join("") + line("0", 0, 50, 100, 50));
  assert.deepEqual([drawSvg(fine).paths, drawSvg(fine).points], [2, 53]);
});

test("layer ids are the names Illustrator reads back", () => {
  assert.deepEqual(["0", "Cut lines", "A&B", "Dør-1", ""].map(layerId), ["_x30_", "Cut_lines", "A_x26_B", "Dør-1", "_"]);
  const doc = open(line("a b", 0, 0, 1, 0) + line("a_b", 0, 1, 1, 1));
  assert.deepEqual(drawSvg(doc).svg.match(/ id="[^"]+"/g), [' id="a_b"', ' id="a_b-2"']);
  assert.equal(svgName("part.v2.DXF"), "part.v2.svg");
});

test("files we can't read say why", () => {
  const bad = (text, why) => assert.throws(() => openDxf(bytes(text)), why);
  bad("AC1032\0\0", /DWG file/);
  bad("AutoCAD Binary DXF\r\n\x1a\0", /binary DXF/);
  bad("", /doesn't look like a DXF/);
  bad("hello\nworld\n", /doesn't look like a DXF/);
  bad(drawing(""), /is empty/);
  bad(drawing(dxf(0, "3DSOLID", 8, "0")), /has only: 3D objects/);
  assert.equal(openDxf(bytes(PLATE.slice(0, PLATE.indexOf("Guides", PLATE.indexOf("ENTITIES"))))).shapes.length, 9); // cut off: keep what is there
});

test("old files use a Windows code page", () => {
  const text = dxf(9, "$ACADVER", 1, "AC1015", 9, "$DWGCODEPAGE", 3, "ANSI_1251", 1, "?");
  const raw = bytes(text);
  raw[raw.lastIndexOf(63)] = 0xc6;
  assert.ok(decodeDxf(raw).includes("Ж"));
});

test("crafted files: text stays text, and blocks can't multiply without end", () => {
  const evil = '"><script>alert(1)</script>';
  const { svg } = drawSvg(open(line(evil, 0, 0, 1, 0) + dxf(0, "TEXT", 8, "0", 10, 0, 20, 0, 40, 1, 1, evil, 7, evil)));
  assert.ok(!svg.includes("<script"));
  assert.ok([...svg.matchAll(/<\/?([a-z]+)/gi)].every((m) => ["svg", "g", "path", "text"].includes(m[1])));
  // Ten levels of ten: ten thousand million circles, if nothing stopped it.
  let blocks = dxf(0, "BLOCK", 2, "b0", 10, 0, 20, 0) + circle("0", 0, 0, 1) + dxf(0, "ENDBLK");
  for (let i = 1; i <= 10; i++) blocks += dxf(0, "BLOCK", 2, `b${i}`, 10, 0, 20, 0) + dxf(0, "INSERT", 8, "0", 2, `b${i - 1}`, 10, 0, 20, 0).repeat(10) + dxf(0, "ENDBLK");
  assert.throws(() => open(dxf(0, "INSERT", 8, "0", 2, "b10", 10, 0, 20, 0), { blocks }), /too many objects/);
  assert.throws(() => open(dxf(0, "INSERT", 8, "0", 2, "none", 10, 0, 20, 0, 70, 30000, 71, 30000)), /too many objects/);
  // One long text, in a block that repeats.
  const long = dxf(0, "BLOCK", 2, "t", 10, 0, 20, 0, 0, "MTEXT", 8, "0", 10, 0, 20, 0, 40, 1, 1, `\\S${" ".repeat(200_000)}x;`, 0, "ENDBLK");
  assert.throws(() => open(dxf(0, "INSERT", 8, "0", 2, "t", 10, 0, 20, 0, 70, 300, 71, 300), { blocks: long }), /too detailed/);
  const loop = dxf(0, "BLOCK", 2, "me", 10, 0, 20, 0) + circle("0", 0, 0, 1) + dxf(0, "INSERT", 8, "0", 2, "me", 10, 1, 20, 0, 0, "ENDBLK");
  assert.equal(open(dxf(0, "INSERT", 8, "0", 2, "me", 10, 0, 20, 0), { blocks: loop }).skipped["blocks nested too deep"], 1);
  assert.throws(() => open(circle("0", 1e300, 0, 1)), /damaged objects/);
});

test("the preview keeps lines equally thick on screen at every scale, and the file keeps the real width", () => {
  const doc = open(line("Cut", 0, 0, 100, 0) + line("Cut", 100, 0, 100, 60));
  const width = (svg) => +svg.match(/stroke-width="([\d.]+)"/)[1];
  const onScreen = (scale, room) => {
    const { svg } = drawSvg(doc, { scale }, { preview: room });
    return width(svg) * (room[0] / +svg.match(/viewBox="0 0 ([\d.]+)/)[1]);
  };
  for (const [scale, size] of [[1, 800], [2, 400], [10, 80], [0.5, 800], [1, 4000]]) assert.ok(Math.abs(onScreen(scale, [size, size]) - 0.95) < 0.05, `1:${scale} at ${size} px: ${onScreen(scale, [size, size])}`);
  assert.equal(width(drawSvg(doc, { scale: 1 }).svg), width(drawSvg(doc, { scale: 10 }).svg));
});
