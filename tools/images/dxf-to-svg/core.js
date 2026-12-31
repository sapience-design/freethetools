// DXF to SVG: read a DXF drawing and write it as an SVG that opens cleanly in Illustrator, Inkscape
// and other design apps: at its true size, on named layers, with real curves.
//
// openDxf(bytes) reads the file once and flattens it to shapes in drawing units (y up).
// drawSvg(doc, options) places those shapes on an artboard and writes the SVG. It is quick, so the
// page calls it again on every change of an option.

export const MAX_BYTES = 100 * 1024 * 1024;
// A small file can repeat a block inside a block inside a block. These stop it filling the memory.
const MAX_OBJECTS = 500_000;
const MAX_SEGMENTS = 3_000_000;
const MAX_DEPTH = 24;
const TOO_MANY = "This drawing has too many objects to convert here. Save a part of it as its own DXF.";

const PT = 72 / 25.4; // points in a millimetre: Illustrator's unit
/** The widest artboard Illustrator allows without its large canvas: 16383 points, in mm. */
export const ILLUSTRATOR_MAX_MM = 16383 / PT;

/** Units a person can choose, in mm. */
export const UNITS = { mm: 1, cm: 10, m: 1000, in: 25.4, ft: 304.8, pt: 1 / PT };
// $INSUNITS in the file. The rest of its values (parsecs and so on) count as "not said".
const INSUNITS = { 1: ["in", 25.4], 2: ["ft", 304.8], 3: ["miles", 1609344], 4: ["mm", 1], 5: ["cm", 10], 6: ["m", 1000], 7: ["km", 1e6], 8: ["microinches", 2.54e-5], 9: ["mils", 0.0254], 10: ["yards", 914.4], 13: ["microns", 0.001], 14: ["dm", 100] };

/** Paper sizes, width x height in mm, upright. They turn sideways for a wide drawing. */
export const PAGES = { a4: [210, 297], a3: [297, 420], a2: [420, 594], a1: [594, 841], letter: [215.9, 279.4] };

/** The width most laser cutters read as "cut here": 0.001 inch, in points. */
export const HAIRLINE_PT = 0.072;

/** Ends this close count as touching when lines are joined, in mm, as laser cutting programs do. */
const GAP_MM = 0.05;

export const DEFAULTS = {
  page: "drawing", // the drawing's own size, a key of PAGES, or "custom" with pageWidth and pageHeight in mm
  pageWidth: 300, pageHeight: 300,
  scale: null, // the N in 1:N; null is 1:1, or what fits when there is a page
  units: "file", // file, or a key of UNITS
  layers: null, // names to draw; null draws every layer the file shows
  mergeLayers: false,
  lines: "file", // file | hairline | fixed
  scaleLines: false,
  lineWidth: 0.5, // points, for "fixed"
  colours: "file", // file | black
  join: true, // drop doubled lines, then join lines whose ends touch
  simplify: 0, // how far a line may move, in mm on the page, to drop points it does not need
  text: true,
};

// ---- Reading the file ------------------------------------------------------------------------

/** The file's bytes as text, in the encoding the file names. */
export function decodeDxf(bytes) {
  if (bytes.length > MAX_BYTES) throw new Error("This file is over 100 MB, which is too large to convert here.");
  const head = String.fromCharCode(...bytes.subarray(0, 22));
  if (/^AC1\d{3}/.test(head)) throw new Error("This is a DWG file. Save it as DXF in your CAD program, then try again.");
  if (head.startsWith("AutoCAD Binary DXF")) throw new Error("This is a binary DXF. Save it as an ASCII (text) DXF in your CAD program, then try again.");
  const start = new TextDecoder("latin1").decode(bytes.subarray(0, 65536));
  const version = Number(/\$ACADVER\s+1\s+AC(\d{4})/.exec(start)?.[1] ?? 0);
  if (version >= 1021) return new TextDecoder().decode(bytes);
  // Before AutoCAD 2007 the text is in a Windows code page. Files from other programs are often UTF-8.
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { /* not UTF-8 */ }
  const page = /\$DWGCODEPAGE\s+3\s+ANSI_(\d+)/i.exec(start)?.[1] ?? "1252";
  const label = { 932: "shift_jis", 936: "gbk", 949: "euc-kr", 950: "big5" }[page] ?? `windows-${page}`;
  try { return new TextDecoder(label).decode(bytes); } catch { return new TextDecoder("windows-1252").decode(bytes); }
}

/** A DXF is pairs of lines: a number that says what follows, then the value. */
function readPairs(text) {
  const lines = text.replace(/^\uFEFF/, "").split(/\r\n|\n|\r/);
  const pairs = [];
  for (let i = 0; i + 1 < lines.length; i += 2) {
    const code = Number(lines[i]);
    if (!Number.isInteger(code) || lines[i].trim() === "") {
      if (!pairs.length) throw new Error("This doesn't look like a DXF file.");
      break; // damaged from here on: keep what was read
    }
    if (code !== 999) pairs.push([code, lines[i + 1]]);
  }
  return pairs;
}

const key = (name) => name.trim().toLowerCase(); // DXF names ignore case
const has = (e, code) => e.pairs.some((p) => p[0] === code);
const str = (e, code, fallback = "") => { for (const p of e.pairs) if (p[0] === code) return p[1].trim(); return fallback; };
const num = (e, code, fallback = 0) => {
  for (const p of e.pairs) if (p[0] === code) { const n = parseFloat(p[1]); return Number.isFinite(n) ? n : fallback; }
  return fallback;
};
const point = (e, n = 0) => [num(e, 10 + n), num(e, 20 + n), num(e, 30 + n)];

/** Group the pairs into sections, tables, blocks and entities. */
function readSections(pairs) {
  const doc = { header: {}, layers: new Map(), linetypes: new Map(), fonts: new Map(), blocks: new Map(), entities: null };
  let section = "", block = null, last = null, i = 0;
  // Everything from one code 0 to the next is one record.
  const record = () => {
    const r = { type: pairs[i][1].trim().toUpperCase(), pairs: [], sub: [] };
    let open = true;
    for (i++; i < pairs.length && pairs[i][0] !== 0; i++) {
      if (pairs[i][0] === 101) open = false; // an embedded copy of the object, with the same codes again
      if (open) r.pairs.push(pairs[i]);
    }
    return r;
  };
  const add = (list, e) => {
    if (e.type === "VERTEX" || e.type === "ATTRIB") { last?.sub.push(e); return; }
    if (e.type === "SEQEND") { last = null; return; }
    last = e.type === "POLYLINE" || e.type === "INSERT" ? e : null;
    list.push(e);
  };
  while (i < pairs.length) {
    if (pairs[i][0] !== 0) { i++; continue; }
    const e = record();
    if (e.type === "SECTION") {
      section = str(e, 2).toUpperCase();
      last = null;
      if (section === "ENTITIES") doc.entities ??= [];
      if (section === "HEADER") for (let k = 0; k + 1 < e.pairs.length; k++) if (e.pairs[k][0] === 9) doc.header[e.pairs[k][1].trim().toUpperCase()] = e.pairs[k + 1][1].trim();
    } else if (e.type === "ENDSEC") section = "";
    else if (section === "TABLES") {
      const name = str(e, 2);
      if (e.type === "LAYER") {
        const colour = num(e, 62, 7);
        doc.layers.set(key(name), {
          name, hidden: colour < 0 || (num(e, 70) & 1) === 1, aci: Math.abs(colour), rgb: has(e, 420) ? num(e, 420) : null,
          weight: num(e, 370, -3), linetype: str(e, 6, "CONTINUOUS"),
        });
      } else if (e.type === "LTYPE") doc.linetypes.set(key(name), e.pairs.filter((p) => p[0] === 49).map((p) => parseFloat(p[1]) || 0));
      else if (e.type === "STYLE") {
        const font = str(e, 1000);
        if (/^[\p{L}\p{N} \-]{1,60}$/u.test(font)) doc.fonts.set(key(name), font);
      }
    } else if (section === "BLOCKS") {
      if (e.type === "BLOCK") { block = { base: point(e), entities: [] }; last = null; doc.blocks.set(key(str(e, 2)), block); }
      else if (e.type === "ENDBLK") block = null;
      else if (block) add(block.entities, e);
    } else if (section === "ENTITIES") add(doc.entities, e);
  }
  if (!doc.entities) throw new Error("This doesn't look like a DXF file: it has no drawing in it.");
  return doc;
}

// ---- Geometry --------------------------------------------------------------------------------
// A path is { p: [x, y], s: segments, closed }. A segment is [x, y] for a line or
// [x1, y1, x2, y2, x, y] for a curve. Matrices are [a, b, c, d, e, f], as in SVG.

const IDENTITY = [1, 0, 0, 1, 0, 0];
const mul = (m, n) => [
  m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5],
];
const at = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
const shift = (x, y) => [1, 0, 0, 1, x, y];
const turn = (deg) => { const r = (deg * Math.PI) / 180; return [Math.cos(r), Math.sin(r), -Math.sin(r), Math.cos(r), 0, 0]; };
const scaleOf = (m) => Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2]));
const mapPath = (m, { p, s, closed }) => ({
  p: at(m, ...p), closed,
  s: s.map((g) => (g.length === 2 ? at(m, g[0], g[1]) : [...at(m, g[0], g[1]), ...at(m, g[2], g[3]), ...at(m, g[4], g[5])])),
});
const endOf = ({ p, s }) => (s.length ? s[s.length - 1].slice(-2) : p);

/** Shapes drawn on a tilted or mirrored plane: the DXF "arbitrary axis algorithm", seen from above. */
function planeOf(e, z = 0) {
  let n = [num(e, 210), num(e, 220), num(e, 230, 1)];
  const len = Math.hypot(...n);
  if (!len || (n[0] === 0 && n[1] === 0 && n[2] > 0)) return IDENTITY;
  n = n.map((v) => v / len);
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  let ax = Math.abs(n[0]) < 1 / 64 && Math.abs(n[1]) < 1 / 64 ? cross([0, 1, 0], n) : cross([0, 0, 1], n);
  const l = Math.hypot(...ax);
  ax = ax.map((v) => v / l);
  const ay = cross(n, ax);
  return [ax[0], ax[1], ay[0], ay[1], n[0] * z, n[1] * z];
}

/** An arc of the ellipse c + u cos(t) + v sin(t), as curves of at most a quarter turn. */
function arcPath(c, u, v, from, sweep) {
  const full = Math.abs(sweep) >= 2 * Math.PI - 1e-6;
  if (full) sweep = 2 * Math.PI * Math.sign(sweep);
  const n = Math.max(1, Math.ceil(Math.abs(sweep) / (Math.PI / 2) - 1e-9));
  const step = sweep / n, k = (4 / 3) * Math.tan(step / 4);
  const pos = (t) => [c[0] + u[0] * Math.cos(t) + v[0] * Math.sin(t), c[1] + u[1] * Math.cos(t) + v[1] * Math.sin(t)];
  const dir = (t) => [-u[0] * Math.sin(t) + v[0] * Math.cos(t), -u[1] * Math.sin(t) + v[1] * Math.cos(t)];
  const s = [], p = pos(from);
  let a = p, da = dir(from);
  for (let i = 1; i <= n; i++) {
    const t = from + step * i, b = full && i === n ? p : pos(t), db = dir(t);
    s.push([a[0] + k * da[0], a[1] + k * da[1], b[0] - k * db[0], b[1] - k * db[1], b[0], b[1]]);
    a = b; da = db;
  }
  return { p, s, closed: full };
}
const circleArc = (cx, cy, r, from, sweep) => arcPath([cx, cy], [r, 0], [0, r], from, sweep);
const rad = (deg) => (deg * Math.PI) / 180;
/** From one angle to another, anticlockwise, as a positive sweep. */
const sweepOf = (from, to) => { const s = (to - from) % (2 * Math.PI); return s <= 1e-9 ? s + 2 * Math.PI : s; };

/** The segments from a to b with a DXF "bulge": the tangent of a quarter of the arc's angle. */
function bulgeTo(a, b, bulge) {
  if (Math.abs(bulge) < 1e-9 || (a[0] === b[0] && a[1] === b[1])) return [[b[0], b[1]]];
  const h = (1 - bulge * bulge) / (4 * bulge);
  const c = [(a[0] + b[0]) / 2 - h * (b[1] - a[1]), (a[1] + b[1]) / 2 + h * (b[0] - a[0])];
  const { s } = circleArc(c[0], c[1], Math.hypot(a[0] - c[0], a[1] - c[1]), Math.atan2(a[1] - c[1], a[0] - c[0]), 4 * Math.atan(bulge));
  s[s.length - 1].splice(4, 2, b[0], b[1]); // end exactly on the point
  return s;
}
/** Vertices [x, y, bulge] as a path. */
function vertexPath(v, closed) {
  const s = [];
  for (let i = 1; i < v.length; i++) s.push(...bulgeTo(v[i - 1], v[i], v[i - 1][2] ?? 0));
  const last = v[v.length - 1];
  if (closed && last[2]) s.push(...bulgeTo(last, v[0], last[2]));
  return { p: [v[0][0], v[0][1]], s, closed };
}

/**
 * A B-spline as curves. Each knot span is a polynomial, so its two ends and their directions give a
 * cubic curve that is exact up to degree 3. Weighted or higher-degree splines get four curves a span.
 */
function splinePath(degree, knots, points, weights, closed) {
  const n = points.length;
  if (!(degree >= 1 && degree <= 11) || n <= degree) return null;
  if (knots.length !== n + degree + 1 || knots.some((k, i) => i && k < knots[i - 1])) {
    knots = Array.from({ length: n + degree + 1 }, (_, i) => Math.min(Math.max(i - degree, 0), n - degree));
  }
  const weighted = weights.length === n && weights.some((w) => w !== weights[0]) && weights.every((w) => w > 0);
  const pieces = weighted || degree > 3 ? 4 : 1;
  const h = points.map(([x, y], i) => (weighted ? [x * weights[i], y * weights[i], weights[i]] : [x, y, 1]));
  const evaluate = (span, u) => { // de Boor, on homogeneous points: position and direction
    const d = h.slice(span - degree, span + 1).map((q) => [...q]);
    let slope = [0, 0, 0];
    for (let r = 1; r <= degree; r++) for (let j = degree; j >= r; j--) {
      const lo = knots[j + span - degree], width = knots[j + 1 + span - r] - lo, a = width ? (u - lo) / width : 0;
      if (r === degree) slope = d[j].map((v, i) => (width ? (degree * (v - d[j - 1][i])) / width : 0));
      d[j] = d[j].map((v, i) => (1 - a) * d[j - 1][i] + a * v);
    }
    const [x, y, w] = d[degree];
    return [x / w, y / w, (slope[0] - (x / w) * slope[2]) / w, (slope[1] - (y / w) * slope[2]) / w];
  };
  let p = null;
  const s = [];
  for (let span = degree; span < n; span++) {
    const from = knots[span], to = knots[span + 1];
    if (!(to > from)) continue;
    for (let i = 0; i < pieces; i++) {
      const u0 = from + ((to - from) * i) / pieces, u1 = from + ((to - from) * (i + 1)) / pieces, k = (u1 - u0) / 3;
      const a = evaluate(span, u0), b = evaluate(span, u1);
      p ??= [a[0], a[1]];
      s.push(degree === 1 ? [b[0], b[1]] : [a[0] + k * a[2], a[1] + k * a[3], b[0] - k * b[2], b[1] - k * b[3], b[0], b[1]]);
    }
  }
  return p && { p, s, closed };
}
/** A smooth curve through points, for splines saved without control points. */
function throughPoints(q, closed) {
  // shortcut: Catmull-Rom, close to the CAD curve but not equal; solve for the real spline if files need it.
  const s = [];
  for (let i = 0; i + 1 < q.length; i++) {
    const a = q[i], b = q[i + 1], before = q[i - 1] ?? a, after = q[i + 2] ?? b;
    s.push([a[0] + (b[0] - before[0]) / 6, a[1] + (b[1] - before[1]) / 6, b[0] - (after[0] - a[0]) / 6, b[1] - (after[1] - a[1]) / 6, b[0], b[1]]);
  }
  return { p: q[0].slice(0, 2), s, closed };
}

// ---- Colours, text ---------------------------------------------------------------------------

const hex = (r, g, b) => `#${[r, g, b].map((v) => Math.floor(v).toString(16).padStart(2, "0")).join("")}`;
const BASIC = ["#000000", "#ff0000", "#ffff00", "#00ff00", "#00ffff", "#0000ff", "#ff00ff", "#ffffff", "#808080", "#c0c0c0"];
/** AutoCAD's 255 numbered colours: 24 hues in 5 strengths, full and pale, then greys. */
export function aciColour(i) {
  if (i < 10) return BASIC[i] ?? "#000000";
  if (i >= 250) return ["#333333", "#5b5b5b", "#848484", "#adadad", "#d6d6d6", "#ffffff"][i - 250] ?? "#000000";
  const hue = Math.floor(i / 10 - 1) / 4, v = [255, 165, 127, 76, 38][Math.floor((i % 10) / 2)], low = i % 2 ? v / 2 : 0;
  const channel = (n) => { const k = (n + hue) % 6; return low + (v - low) * (1 - Math.max(0, Math.min(1, k, 4 - k))); };
  return hex(channel(5), channel(3), channel(1));
}

const unescapeText = (t) => t
  .replace(/\\U\+([0-9A-Fa-f]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
  .replace(/%%(\d{3}|[a-z%])/gi, (_, c) => ({ c: "Ø", d: "°", p: "±", "%": "%" })[c.toLowerCase()] ?? (/\d/.test(c) ? String.fromCharCode(+c) : ""));

/** The words of an MTEXT, one string per line, without its formatting codes. */
export function plainMtext(raw) {
  const t = raw.replace(/\\U\+([0-9A-Fa-f]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
  const lines = [""];
  const put = (s) => { lines[lines.length - 1] += s; };
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (c === "{" || c === "}") continue;
    if (c === "^") { const n = t[++i]; if (n === "J") lines.push(""); else if (n === "I" || n === " ") put(" "); continue; }
    if (c !== "\\") { put(c); continue; }
    const n = t[++i];
    if (n === undefined) break;
    if (n === "P" || n === "N" || n === "X") lines.push("");
    else if (n === "~") put("\u00a0");
    else if ("LlOoKk".includes(n)) continue;
    else if ("ACcFfHQTWpS".includes(n)) {
      const end = t.indexOf(";", i);
      if (end < 0) break;
      if (n === "S") put(t.slice(i + 1, end).replace(/[\^#/] ?/, "/")); // a stacked fraction
      i = end;
    } else put(n);
  }
  return lines.map((l) => unescapeText(l));
}

// DXF gives the height of a capital letter. In Arial that is 0.716 of the font size.
const CAP = 0.716;
const CHAR = 0.5; // a letter's width as a part of the font size, on average
/** Break a paragraph at its text box. The real font is not here to measure with, so it is an estimate. */
function wrap(line, chars) {
  const out = [""];
  for (const word of line.split(" ")) {
    const cur = out[out.length - 1];
    if (cur && cur.length + 1 + word.length > chars) out.push(word);
    else out[out.length - 1] = cur ? `${cur} ${word}` : word;
  }
  return out;
}

// ---- From entities to shapes -----------------------------------------------------------------

// What we can't draw, in words for the person. Everything else unknown is named by its DXF type.
const NOT_DRAWN = {
  POINT: "points", XLINE: "construction lines", RAY: "construction lines", IMAGE: "pictures", WIPEOUT: "wipeouts", OLE2FRAME: "embedded objects", OLEFRAME: "embedded objects",
  "3DSOLID": "3D objects", BODY: "3D objects", REGION: "3D objects", SURFACE: "3D objects", MESH: "3D objects", MULTILEADER: "multileaders", MLEADER: "multileaders",
  MLINE: "multilines", TOLERANCE: "tolerance frames", SHAPE: "shape symbols",
};
const SILENT = new Set(["VIEWPORT", "ATTDEF", "SEQEND", "VERTEX", "ENDBLK"]);

/** Read a DXF. Returns its shapes, layers and units, ready for drawSvg. */
export function openDxf(bytes) {
  const doc = readSections(readPairs(decodeDxf(bytes)));
  const shapes = [], skipped = {}, layers = new Map(doc.layers);
  const ltscale = parseFloat(doc.header.$LTSCALE) || 1;
  let objects = 0, segments = 0;
  const skip = (what) => { skipped[what] = (skipped[what] ?? 0) + 1; };
  const layerOf = (name) => {
    const k = key(name);
    if (!layers.has(k)) layers.set(k, { name: name || "0", hidden: false, aci: 7, rgb: null, weight: -3, linetype: "CONTINUOUS" });
    return layers.get(k);
  };

  /** An entity's own look. "By block" takes the look of the block it is in, "by layer" its layer's. */
  function lookOf(e, m, parent) {
    const own = str(e, 8, "0");
    const layer = own === "0" && parent ? parent.layer : layerOf(own);
    const aci = Math.abs(num(e, 62, 256));
    const colour = has(e, 420) ? { rgb: num(e, 420) } : aci === 0 ? parent?.colour ?? { aci: 7 } : aci === 256 ? (layer.rgb !== null ? { rgb: layer.rgb } : { aci: layer.aci }) : { aci };
    const w = num(e, 370, -1);
    const weight = w === -2 ? parent?.weight ?? -3 : w === -1 ? layer.weight : w;
    let type = str(e, 6, "BYLAYER").toUpperCase();
    if (type === "BYLAYER") type = layer.linetype;
    const dashes = type === "BYBLOCK" ? parent?.dashes ?? null : dashesOf(doc.linetypes.get(key(type)), ltscale * num(e, 48, 1) * scaleOf(m));
    return { layer, colour, weight, dashes };
  }

  /** Count work against the limit: curves, and letters of text. */
  const spend = (n) => {
    segments += n;
    if (segments > MAX_SEGMENTS) throw new Error("This drawing is too detailed to convert here. Save a part of it as its own DXF.");
  };
  function push(look, shape) {
    if (shape.paths) {
      shape.paths = shape.paths.filter((p) => p.s.length || p.closed);
      if (!shape.paths.length) return;
      const ok = shape.paths.every((p) => [p.p, ...p.s].every((q) => q.every((v) => Math.abs(v) < 1e12)));
      if (!ok) { skip("damaged objects"); return; }
      spend(shape.paths.reduce((n, p) => n + p.s.length, 0));
    }
    shapes.push({ ...look, ...shape });
  }

  function insert(blockName, m, look, depth, base = true) {
    const b = doc.blocks.get(key(blockName));
    if (!b) { skip("missing blocks"); return; }
    if (depth >= MAX_DEPTH) { skip("blocks nested too deep"); return; }
    walk(b.entities, base ? mul(m, shift(-b.base[0], -b.base[1])) : m, look, depth + 1);
  }

  function text(e, m, look) {
    const h = num(e, 40, 1), raw = unescapeText(e.pairs.find((p) => p[0] === 1)?.[1] ?? "").trim();
    if (!raw || !(h > 0)) return;
    spend(raw.length);
    const ha = num(e, 72), va = num(e, e.type === "ATTRIB" ? 74 : 73), flags = num(e, 71);
    const stretched = ha === 3 || ha === 5; // drawn from the first point towards the second
    const [x, y] = (ha || va) && !stretched && has(e, 11) ? point(e, 1) : point(e);
    const [x2, y2] = point(e, 1);
    const angle = stretched && has(e, 11) ? (Math.atan2(y2 - y, x2 - x) * 180) / Math.PI : num(e, 50);
    const wide = num(e, 41, 1) || 1, lean = Math.tan(rad(Math.max(-85, Math.min(85, num(e, 51)))));
    const t = [wide * (flags & 2 ? -1 : 1), 0, lean, flags & 4 ? -1 : 1, 0, 0];
    const drop = va === 3 ? -h : va === 2 || ha === 4 ? -h / 2 : va === 1 ? h * 0.2 : 0;
    push(look, {
      text: [raw], size: h / CAP, step: 0, anchor: ha === 1 || ha === 4 ? "middle" : ha === 2 ? "end" : "start", font: doc.fonts.get(key(str(e, 7, "standard"))),
      m: [m, planeOf(e, num(e, 30)), shift(x, y), turn(angle), t, shift(0, drop)].reduce(mul),
    });
  }

  function mtext(e, m, look) {
    const h = num(e, 40, 1), size = h / CAP;
    const raw = e.pairs.filter((p) => p[0] === 3 || p[0] === 1).map((p) => p[1]).join("");
    if (!(h > 0) || !raw.trim()) return;
    spend(raw.length);
    const box = num(e, 41), chars = box > 0 ? Math.max(1, Math.floor((box * 1.1) / (size * CHAR))) : Infinity;
    const lines = plainMtext(raw).flatMap((l) => wrap(l.trimEnd(), chars));
    while (lines.length && !lines[lines.length - 1]) lines.pop();
    if (!lines.length) return;
    const place = Math.max(1, Math.min(9, num(e, 71, 1))) - 1, step = (h * 5 * (num(e, 44, 1) || 1)) / 3, tall = h + (lines.length - 1) * step;
    const [dx, dy] = point(e, 1), angle = has(e, 11) && (dx || dy) ? (Math.atan2(dy, dx) * 180) / Math.PI : num(e, 50);
    const [x, y] = point(e);
    push(look, {
      text: lines, size, step, anchor: ["start", "middle", "end"][place % 3], font: doc.fonts.get(key(str(e, 7, "standard"))),
      m: [m, shift(x, y), turn(angle), shift(0, [0, tall / 2, tall][Math.floor(place / 3)] - h)].reduce(mul),
    });
  }

  function polyline(e, m, look) {
    let v, closed = (num(e, 70) & 1) === 1, wide = num(e, 43), plane = planeOf(e, num(e, 38));
    if (e.type === "LWPOLYLINE") {
      v = [];
      for (const [c, value] of e.pairs) {
        const n = parseFloat(value) || 0;
        if (c === 10) v.push([n, 0, 0]);
        else if (!v.length) continue;
        else if (c === 20) v[v.length - 1][1] = n;
        else if (c === 42) v[v.length - 1][2] = n;
        else if (c === 40 && !wide) wide = n; // shortcut: a line that changes width keeps its first width
      }
    } else {
      const flags = num(e, 70);
      if (flags & (16 | 64)) { skip("3D objects"); return; }
      if (flags & 8) plane = IDENTITY;
      else plane = planeOf(e, num(e, 30));
      wide = num(e, 40);
      v = e.sub.filter((s) => s.type === "VERTEX" && !(num(s, 70) & 16)).map((s) => [num(s, 10), num(s, 20), num(s, 42)]);
    }
    if (v.length < 2) return;
    const full = mul(m, plane);
    push(look, { paths: [mapPath(full, vertexPath(v, closed))], ...(wide > 0 ? { wide: wide * scaleOf(full) } : {}) });
  }

  function spline(e, m, look) {
    const helix = e.pairs.findIndex((p) => p[0] === 100 && p[1].trim() === "AcDbHelix"); // its own numbers follow the spline's
    const pairs = helix < 0 ? e.pairs : e.pairs.slice(0, helix);
    const list = (code) => pairs.filter((p) => p[0] === code).map((p) => parseFloat(p[1]) || 0);
    const xy = (n) => { const y = list(20 + n); return list(10 + n).map((x, i) => [x, y[i] ?? 0]); };
    const closed = (num(e, 70) & 1) === 1, control = xy(0), fit = xy(1);
    const path = control.length > 1 ? splinePath(num(e, 71, 3), list(40), control, list(41), closed) : fit.length > 1 ? throughPoints(fit, closed) : null;
    if (path) push(look, { paths: [mapPath(m, path)] });
    else skip("damaged objects");
  }

  function hatch(e, m, look) {
    if (num(e, 70) !== 1) { skip("patterned hatches"); return; }
    const loops = hatchLoops(e);
    if (loops.length) push(look, { fill: true, paths: loops.map((l) => mapPath(mul(m, planeOf(e, num(e, 30))), l)) });
  }

  function walk(entities, m, parent, depth) {
    for (const e of entities) {
      // An object counts as more when it is long, so a huge one repeated many times stops here too.
      objects += 1 + e.sub.reduce((n, s) => n + s.pairs.length, e.pairs.length) / 50;
      if (objects > MAX_OBJECTS) throw new Error(TOO_MANY);
      if (num(e, 60) === 1) continue; // marked invisible
      if (!depth && num(e, 67) === 1) { if (e.type !== "VIEWPORT") skip("objects on print layouts"); continue; }
      const type = e.type, look = lookOf(e, m, parent);
      const line = (path, plane = IDENTITY) => push(look, { paths: [mapPath(mul(m, plane), path)] });
      const [x, y] = point(e), [x2, y2] = point(e, 1);
      if (type === "LINE") { if (x !== x2 || y !== y2) line({ p: [x, y], s: [[x2, y2]], closed: false }); }
      else if (type === "CIRCLE") line(circleArc(x, y, num(e, 40), 0, 2 * Math.PI), planeOf(e, num(e, 30)));
      else if (type === "ARC") { const a = rad(num(e, 50)); line(circleArc(x, y, num(e, 40), a, sweepOf(a, rad(num(e, 51, 360)))), planeOf(e, num(e, 30))); }
      else if (type === "ELLIPSE") {
        const u = point(e, 1), n = [num(e, 210), num(e, 220), num(e, 230, 1)], l = Math.hypot(...n) || 1, r = num(e, 40, 1) / l, a = num(e, 41);
        line(arcPath([x, y], u, [(n[1] * u[2] - n[2] * u[1]) * r, (n[2] * u[0] - n[0] * u[2]) * r], a, sweepOf(a, num(e, 42, 2 * Math.PI))));
      } else if (type === "LWPOLYLINE" || type === "POLYLINE") polyline(e, m, look);
      else if (type === "SPLINE" || type === "HELIX") spline(e, m, look);
      else if (type === "HATCH") hatch(e, m, look);
      else if (type === "SOLID" || type === "TRACE" || type === "3DFACE") {
        const face = type === "3DFACE", q = (face ? [0, 1, 2, 3] : [0, 1, 3, 2]).filter((i) => has(e, 10 + i)).map((i) => point(e, i));
        if (q.length > 2) push(look, { fill: !face, paths: [mapPath(mul(m, face ? IDENTITY : planeOf(e, num(e, 30))), vertexPath(q.map((c) => [c[0], c[1]]), true))] });
      } else if (type === "TEXT") text(e, m, look);
      else if (type === "MTEXT") mtext(e, m, look);
      else if (type === "LEADER") {
        const ys = e.pairs.filter((p) => p[0] === 20), v = e.pairs.filter((p) => p[0] === 10).map((p, i) => [parseFloat(p[1]) || 0, parseFloat(ys[i]?.[1]) || 0]);
        if (v.length > 1) line(vertexPath(v, false));
        if (num(e, 71, 1)) skip("leader arrowheads");
      } else if (type === "DIMENSION" || type === "ARC_DIMENSION") {
        if (doc.blocks.has(key(str(e, 2)))) insert(str(e, 2), m, look, depth, false); // its ready-made drawing
        else skip("dimensions");
      } else if (type === "INSERT" || type === "ACAD_TABLE") {
        const table = type === "ACAD_TABLE", place = mul(mul(m, planeOf(e, num(e, 30))), shift(x, y)), spin = turn(table ? (Math.atan2(y2, x2) * 180) / Math.PI : num(e, 50));
        const cols = table ? 1 : Math.max(1, num(e, 70, 1)), rows = table ? 1 : Math.max(1, num(e, 71, 1));
        const size = table ? IDENTITY : [num(e, 41, 1), 0, 0, num(e, 42, 1), 0, 0];
        const name = str(e, 2), dx = num(e, 44), dy = num(e, 45);
        for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
          if (++objects > MAX_OBJECTS) throw new Error(TOO_MANY);
          insert(name, [place, spin, shift(c * dx, r * dy), size].reduce(mul), look, depth);
        }
        for (const a of e.sub) if (a.type === "ATTRIB" && !(num(a, 70) & 1)) text(a, m, lookOf(a, m, look));
      } else if (type === "POINT" && key(look.layer.name) === "defpoints") continue; // the marks dimensions hang on
      else if (!SILENT.has(type)) skip(NOT_DRAWN[type] ?? (/SURFACE$/.test(type) ? "3D objects" : `${type.slice(0, 40)} objects`));
    }
  }
  walk(doc.entities, IDENTITY, null, 0);
  if (!shapes.length) {
    const seen = Object.keys(skipped);
    throw new Error(seen.length ? `There is nothing here we can draw. The file has only: ${seen.join(", ")}.` : "This drawing is empty.");
  }

  const said = INSUNITS[parseInt(doc.header.$INSUNITS, 10)];
  const guess = doc.header.$MEASUREMENT === "0" ? "in" : "mm";
  const counts = new Map();
  for (const s of shapes) counts.set(s.layer, (counts.get(s.layer) ?? 0) + 1);
  return {
    shapes, skipped,
    units: said ? { name: said[0], mm: said[1], known: true } : { name: guess, mm: UNITS[guess], known: false },
    layers: [...layers.values()].filter((l) => counts.has(l)).map((l) => ({ name: l.name, colour: paint(l.rgb !== null ? { rgb: l.rgb } : { aci: l.aci }), hidden: l.hidden, objects: counts.get(l) })),
  };
}

/** A colour as "#rrggbb". White lines are drawn for a black screen, so on a white artboard they turn black. */
function paint({ rgb, aci }, fill = false) {
  const c = rgb !== undefined ? hex((rgb >> 16) & 255, (rgb >> 8) & 255, rgb & 255) : aciColour(aci);
  return c === "#ffffff" && !(fill && aci !== 7) ? "#000000" : c;
}

/** A line pattern as dash, gap, dash, gap lengths in drawing units, or null for a plain line. */
function dashesOf(pattern, scale) {
  if (!pattern?.length || !pattern.some((v) => v < 0)) return null;
  const from = Math.max(0, pattern.findIndex((v) => v >= 0));
  const out = [];
  let gap = true;
  for (const v of [...pattern.slice(from), ...pattern.slice(0, from)]) {
    if (v < 0 === gap && out.length) out[out.length - 1] += Math.abs(v);
    else out.push(Math.abs(v));
    gap = v < 0;
  }
  if (out.length % 2) out.push(0);
  return out.map((v) => v * Math.abs(scale));
}

/** The outlines of a filled area. Their codes only make sense in order, so this reads them one by one. */
function hatchLoops(e) {
  const q = e.pairs, loops = [];
  let i = q.findIndex((p) => p[0] === 91);
  if (i < 0) return loops;
  let left = parseInt(q[i++][1], 10) || 0;
  /** The next value if it has this code; otherwise the fallback, without moving on. */
  const take = (code, fallback = 0) => (q[i]?.[0] === code ? parseFloat(q[i++][1]) || 0 : fallback);
  const xy = (n = 0) => [take(10 + n), take(20 + n)];
  while (left-- > 0 && q[i]?.[0] === 92) {
    const flag = take(92);
    let path = null;
    if (flag & 2) {
      take(72); take(73);
      const v = [];
      for (let n = take(93); n > 0 && q[i]?.[0] === 10; n--) v.push([...xy(), take(42)]);
      if (v.length > 1) path = vertexPath(v, true);
    } else {
      const edges = take(93), second = edges - 1;
      for (let n = edges; n > 0 && q[i]?.[0] === 72; n--) {
        const type = take(72);
        let edge = null;
        if (type === 1) { const p = xy(); edge = { p, s: [xy(1)] }; }
        else if (type === 2 || type === 3) {
          const c = xy(), u = type === 3 ? xy(1) : null, r = take(40);
          // Here an ellipse has true angles, unlike the ELLIPSE object, which has positions along its curve.
          const position = (a) => (u ? Math.atan2(Math.sin(a) / (r || 1), Math.cos(a)) : a);
          const a0 = rad(take(50)), a1 = rad(take(51)), ccw = take(73, 1) !== 0, whole = Math.abs(a1 - a0) >= 2 * Math.PI - 1e-6;
          const from = position(a0), to = whole ? from : position(a1);
          const major = u ?? [r, 0], minor = u ? [-u[1] * r, u[0] * r] : [0, r];
          const sweep = sweepOf(from, to);
          edge = ccw ? arcPath(c, major, minor, from, sweep) : arcPath(c, major, minor, -from, -sweep);
        } else if (type === 4) {
          const degree = take(94), knots = [], pts = [], w = [];
          take(73); take(74);
          const nk = take(95), np = take(96);
          while (knots.length < nk && q[i]?.[0] === 40) knots.push(take(40));
          while (pts.length < np && q[i]?.[0] === 10) { pts.push(xy()); if (q[i]?.[0] === 42) w.push(take(42)); }
          // Newer files count the spline's fit points here. After the last edge, the same code counts the hatch's sources.
          if (q[i]?.[0] === 97 && (n > 1 || q[i + 1]?.[0] === 11 || q[i + 1]?.[0] === 97)) { take(97); while (q[i]?.[0] === 11) xy(1); }
          while (q[i]?.[0] === 12 || q[i]?.[0] === 22 || q[i]?.[0] === 13 || q[i]?.[0] === 23) i++;
          edge = splinePath(degree, knots, pts, w, false);
        }
        if (!edge) continue;
        if (!path) path = { p: edge.p, s: [...edge.s], closed: true };
        else {
          const far = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]), toEdge = (a) => Math.min(far(a, edge.p), far(a, endOf(edge)));
          if (n === second && toEdge(path.p) < toEdge(endOf(path))) path = reverse(path); // the first edge ran backwards
          const end = endOf(path);
          if (far(end, endOf(edge)) < far(end, edge.p)) edge = reverse(edge);
          path.s.push(...edge.s);
        }
      }
    }
    if (path?.s.length) loops.push(path);
    if (q[i]?.[0] === 97) i++;
    while (q[i]?.[0] === 330) i++;
  }
  return loops;
}

// ---- Joining lines ---------------------------------------------------------------------------

function reverse({ p, s, closed }) {
  const ends = [p, ...s.map((g) => g.slice(-2))], out = [];
  for (let i = s.length - 1; i >= 0; i--) out.push(s[i].length === 2 ? ends[i] : [s[i][2], s[i][3], s[i][0], s[i][1], ...ends[i]]);
  return { p: ends[ends.length - 1], s: out, closed };
}

/**
 * Drop lines drawn twice, which a laser would cut twice. An open path goes when other paths already
 * draw every piece of it. A closed shape goes only when the same shape is there already, so shapes
 * that share their sides with neighbours stay whole.
 */
export function dropDoubles(paths, tolerance) {
  if (paths.length < 2) return paths;
  // shortcut: pieces must match end to end. A line that covers only a part of another stays.
  const at = (x, y) => `${Math.round(x / tolerance)},${Math.round(y / tolerance)}`;
  const piecesOf = (path) => {
    const out = [];
    let a = at(...path.p);
    const add = (b, c1, c2) => { if (a !== b || c1) out.push(a < b || (a === b && c1 <= c2) ? `${a} ${c1} ${c2} ${b}` : `${b} ${c2} ${c1} ${a}`); a = b; };
    for (const g of path.s) if (g.length === 2) add(at(g[0], g[1]), "", ""); else add(at(g[4], g[5]), at(g[0], g[1]), at(g[2], g[3]));
    if (path.closed && a !== at(...path.p)) add(at(...path.p), "", "");
    return out;
  };
  const drawn = new Set(), shapes = new Set(), gone = new Set();
  for (const p of paths) if (p.closed) {
    const pieces = piecesOf(p), shape = [...pieces].sort().join(";");
    if (shapes.has(shape)) { gone.add(p); continue; }
    shapes.add(shape);
    for (const piece of pieces) drawn.add(piece);
  }
  // Long ones first, so a short line on top of a long path goes, and not the path.
  for (const p of paths.filter((p) => !p.closed).sort((a, b) => b.s.length - a.s.length)) {
    const pieces = piecesOf(p);
    if (pieces.length && pieces.every((piece) => drawn.has(piece))) { gone.add(p); continue; }
    for (const piece of pieces) drawn.add(piece);
  }
  return gone.size ? paths.filter((p) => !gone.has(p)) : paths;
}

/**
 * Join paths whose ends touch into one path, and close it when it comes back to its start. Where
 * three or more ends meet there is no one right way on, so paths stop there.
 */
export function joinPaths(paths, tolerance) {
  const near = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]) <= tolerance;
  const out = [], open = [];
  for (const p of paths) {
    if (p.closed) out.push(p);
    else if (p.s.length > 1 && near(p.p, endOf(p))) out.push({ ...p, closed: true });
    else open.push(p);
  }
  // Ends that touch share a node. A grid of cells the size of the tolerance finds them quickly.
  const grid = new Map(), cell = Math.max(tolerance, 1e-12) * 2;
  const nodeAt = (q) => {
    const gx = Math.floor(q[0] / cell), gy = Math.floor(q[1] / cell);
    for (let x = gx - 1; x <= gx + 1; x++) for (let y = gy - 1; y <= gy + 1; y++) for (const n of grid.get(`${x},${y}`) ?? []) if (near(n.at, q)) return n;
    const n = { at: q, ends: [] }, k = `${gx},${gy}`;
    if (grid.has(k)) grid.get(k).push(n); else grid.set(k, [n]);
    return n;
  };
  const links = open.map((p) => ({ path: p, a: nodeAt(p.p), b: nodeAt(endOf(p)), used: false }));
  for (const l of links) { l.a.ends.push(l); l.b.ends.push(l); }
  /** Follow the line on from a node until it ends, forks or comes round. */
  const follow = (link, node) => {
    const run = [];
    while (node.ends.length === 2) {
      const next = node.ends[0] === link ? node.ends[1] : node.ends[0];
      if (next.used) break;
      next.used = true;
      const forward = next.a === node;
      run.push(forward ? next.path : reverse(next.path));
      node = forward ? next.b : next.a;
      link = next;
    }
    return run;
  };
  for (const l of links) {
    if (l.used) continue;
    l.used = true;
    const after = follow(l, l.b), before = follow(l, l.a).map(reverse).reverse();
    const chain = [...before, l.path, ...after];
    const s = [];
    for (const c of chain) for (const g of c.s) s.push(g);
    const path = { p: chain[0].p, s, closed: false };
    path.closed = s.length > 1 && near(path.p, endOf(path));
    out.push(path);
  }
  return out;
}

/**
 * Drop the points that a run of straight lines does not need (Ramer-Douglas-Peucker). No dropped
 * point is further than the tolerance from the new line. Curves and the path's ends stay.
 */
export function simplifyPath(path, tolerance) {
  const s = [];
  let run = [path.p], curves = false;
  const flush = () => {
    const keep = new Uint8Array(run.length), last = run.length - 1, todo = [];
    keep[last] = 1;
    // In pieces of 100 points, so a line made to be slow costs no more than any other.
    for (let i = 0; i < last; i += 100) { const j = Math.min(i + 100, last); keep[j] = 1; todo.push([i, j]); }
    while (todo.length) {
      const [i, j] = todo.pop(), [ax, ay] = run[i], dx = run[j][0] - ax, dy = run[j][1] - ay, long = dx * dx + dy * dy;
      let far = tolerance, at = 0;
      for (let n = i + 1; n < j; n++) {
        const x = run[n][0] - ax, y = run[n][1] - ay, t = long ? Math.min(1, Math.max(0, (x * dx + y * dy) / long)) : 0;
        const d = Math.hypot(x - t * dx, y - t * dy);
        if (d > far) { far = d; at = n; }
      }
      if (at) { keep[at] = 1; todo.push([i, at], [at, j]); }
    }
    for (let n = 1; n <= last; n++) if (keep[n]) s.push(run[n]);
  };
  for (const g of path.s) {
    if (g.length === 2) { run.push(g); continue; }
    flush();
    s.push(g);
    curves = true;
    run = [[g[4], g[5]]];
  }
  flush();
  const out = { ...path, s };
  return path.closed && !curves && pointsOf(out) < 3 ? path : out; // a small closed shape never becomes a line
}
/** The number of points an editor shows: a closed path that comes back to its start counts it once. */
function pointsOf(path) {
  const end = endOf(path);
  return path.s.length + (path.closed && Math.hypot(end[0] - path.p[0], end[1] - path.p[1]) < 1e-9 * (1 + Math.abs(end[0]) + Math.abs(end[1])) ? 0 : 1);
}

// ---- Writing the SVG -------------------------------------------------------------------------

/** The box around paths, exact for curves: a curve turns back where its slope is zero. */
function grow(box, x, y) { if (x < box[0]) box[0] = x; if (y < box[1]) box[1] = y; if (x > box[2]) box[2] = x; if (y > box[3]) box[3] = y; }
function growPath(box, path) {
  let a = path.p;
  grow(box, a[0], a[1]);
  for (const g of path.s) {
    const b = g.length === 2 ? g : [g[4], g[5]];
    grow(box, b[0], b[1]);
    if (g.length === 6) for (const i of [0, 1]) {
      const [p0, p1, p2, p3] = [a[i], g[i], g[i + 2], b[i]];
      const A = -p0 + 3 * p1 - 3 * p2 + p3, B = 2 * (p0 - 2 * p1 + p2), C = p1 - p0, D = B * B - 4 * A * C;
      const roots = Math.abs(A) < 1e-12 * (Math.abs(B) + Math.abs(C)) ? [-C / B] : D < 0 ? [] : [(-B + Math.sqrt(D)) / (2 * A), (-B - Math.sqrt(D)) / (2 * A)];
      for (const t of roots) if (t > 0 && t < 1) {
        const v = (1 - t) ** 3 * p0 + 3 * (1 - t) ** 2 * t * p1 + 3 * (1 - t) * t * t * p2 + t ** 3 * p3;
        if (i) grow(box, a[0], v); else grow(box, v, a[1]);
      }
    }
    a = b;
  }
}
function growText(box, t) {
  const w = t.text.reduce((n, l) => Math.max(n, l.length), 0) * t.size * CHAR, left = { start: 0, middle: -w / 2, end: -w }[t.anchor];
  for (const x of [left, left + w]) for (const y of [t.size * CAP, -(t.text.length - 1) * t.step - t.size * 0.2]) grow(box, ...at(t.m, x, y));
}

const ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };
// Characters XML does not allow, even escaped, are dropped.
const esc = (s) => s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, "").replace(/[&<>"]/g, (c) => ESCAPES[c]);
const round = (v, digits = 3) => { const r = Number(v.toFixed(digits)); return Object.is(r, -0) ? "0" : String(r); };

/** A layer name as an id, spelled the way Illustrator spells it, so it reads the name back: "A&B 1" is "A_x26_B_1". */
export function layerId(name) {
  return [...name].map((c, i) => (c === " " ? "_" : /[\p{L}_]/u.test(c) || (i && /[\p{N}.\-]/u.test(c)) ? c : `_x${c.codePointAt(0).toString(16).toUpperCase()}_`)).join("") || "_";
}

/** "bracket.DXF" -> "bracket.svg" */
export const svgName = (name) => `${name.replace(/\.dxf$/i, "")}.svg`;

/**
 * Draw an opened DXF as an SVG.
 * @param {ReturnType<typeof openDxf>} doc
 * @param {Partial<typeof DEFAULTS>} options
 * @param {{ preview?: number[] | null }} [how] preview: the width and height on screen, in pixels, that the page has to fit in. The drawing is then on a white page, and its lines are as thick on screen as on paper, however small or large the drawing is shown
 */
export function drawSvg(doc, options = {}, { preview = null } = {}) {
  const o = { ...DEFAULTS, ...options };
  const wanted = o.layers ? new Set(o.layers) : new Set(doc.layers.filter((l) => !l.hidden).map((l) => l.name));
  const shapes = doc.shapes.filter((s) => wanted.has(s.layer.name) && (o.text || !s.text));
  if (!shapes.length) throw new Error(wanted.size ? "The chosen layers have nothing to draw." : "Choose at least one layer.");

  const box = [Infinity, Infinity, -Infinity, -Infinity];
  for (const s of shapes) if (s.text) growText(box, s); else for (const p of s.paths) growPath(box, p);
  const [w, h] = [box[2] - box[0], box[3] - box[1]];

  // k: points for each drawing unit.
  const real = (UNITS[o.units] ?? doc.units.mm) * PT;
  let k = real, page = null;
  if (o.page !== "drawing") {
    page = o.page === "custom" ? [o.pageWidth, o.pageHeight] : [...(PAGES[o.page] ?? PAGES.a4)];
    if (o.page !== "custom" && w > h) page.reverse();
    page = page.map((v) => v * PT);
    const margin = Math.min(...page) * 0.05;
    k = Math.min((page[0] - 2 * margin) / (w || 1e-9), (page[1] - 2 * margin) / (h || 1e-9));
  }
  if (o.scale !== null && k > 0) k = o.scale > 0 ? real / o.scale : 0;
  if (!(k > 0) || !Number.isFinite(k)) throw new Error("The scale and the page size must be numbers above zero.");

  const byWeight = (o.scaleLines ? k / real : 1) * PT;
  const strokeOf = (s) => {
    if (s.fill) return 0;
    if (o.lines === "hairline") return HAIRLINE_PT;
    if (o.lines === "fixed") return o.lineWidth;
    return s.wide ? s.wide * k : (s.weight < 0 ? 0.25 : s.weight / 100 || 0.05) * byWeight; // weight 0 is "as thin as possible"
  };
  // In the preview: points for each pixel on screen. A width that is part of the drawing (a wide polyline) grows and shrinks with it.
  const pixel = preview ? Math.max((page?.[0] ?? w * k) / preview[0], (page?.[1] ?? h * k) / preview[1]) : 0;
  const shownAs = (s, width) => (preview ? Math.max(s.wide && o.lines === "file" ? width : width * (96 / 72) * pixel, 0.8 * pixel) : width);
  let edge = 0;
  for (const s of shapes) if (!s.text) edge = Math.max(edge, shownAs(s, strokeOf(s)));
  // Without a page, the artboard is the drawing plus half a line, so the outer lines are not cut off.
  const [W, H] = page ?? [Math.max(w * k + edge, 1), Math.max(h * k + edge, 1)];
  const place = [k, 0, 0, -k, (W - w * k) / 2 - box[0] * k, (H + h * k) / 2 + box[1] * k];

  const xy = (x, y) => `${round(place[0] * x + place[4])} ${round(place[3] * y + place[5])}`;
  const dOf = (paths) => paths.map(({ p, s, closed }) => `M${xy(...p)}${s.map((g) => (g.length === 2 ? `L${xy(g[0], g[1])}` : `C${xy(g[0], g[1])} ${xy(g[2], g[3])} ${xy(g[4], g[5])}`)).join("")}${closed ? "Z" : ""}`).join("");
  const colourOf = (s) => (o.colours === "black" ? (s.fill && paint(s.colour, true) === "#ffffff" ? "#ffffff" : "#000000") : paint(s.colour, s.fill));
  const dashOf = (s, width) => {
    const d = s.dashes?.map((v) => v * k), long = d?.reduce((a, b) => a + b, 0);
    // A pattern finer than the line itself, or repeated many thousands of times, is a plain line.
    return d && long > width && long > (Math.max(w, h) * k) / 5000 ? d.map((v) => round(v)).join(" ") : "";
  };
  const textOf = (s) => {
    const m = mul(mul(place, s.m), [1, 0, 0, -1, 0, 0]), size = Math.hypot(m[2], m[3]) || 1;
    const t = [m[0] / size, m[1] / size, m[2] / size, m[3] / size].map((v) => round(v, 5));
    const lines = s.text.length === 1 ? esc(s.text[0]) : s.text.map((l, i) => (l ? `<tspan x="0" y="${round(i * s.step * size)}">${esc(l)}</tspan>` : "")).join("");
    return `<text transform="matrix(${t.join(" ")} ${round(m[4])} ${round(m[5])})" font-family="${s.font && !/^arial$/i.test(s.font) ? `${esc(s.font)}, ` : ""}Arial, sans-serif" font-size="${round(s.size * size)}"${s.anchor === "start" ? "" : ` text-anchor="${s.anchor}"`} fill="${colourOf(s)}" stroke="none" xml:space="preserve">${lines}</text>`;
  };

  let paths = 0, closed = 0, points = 0, pointsBefore = 0, doubles = 0;
  // Ends that meet first. Then small gaps between what is left, so tiny details are never taken for gaps.
  // The gap is at most 0.05 mm on the page and in the drawing itself, and never large beside the drawing.
  const across = Math.hypot(w, h), gap = Math.min((GAP_MM * PT) / Math.max(k, real), across / 1000);
  const tidy = (list) => {
    const once = dropDoubles(list, across * 1e-6), joined = joinPaths(once, across * 1e-5);
    doubles += list.length - once.length;
    return gap > across * 1e-5 ? joinPaths(joined, gap) : joined;
  };
  const simpler = (p) => {
    const q = o.simplify > 0 ? simplifyPath(p, (o.simplify * PT) / k) : p;
    pointsBefore += pointsOf(p);
    points += pointsOf(q);
    return q;
  };
  /** One layer: fills at the back, then lines, then text. */
  const drawLayer = (list) => {
    const back = [], front = [], strokes = new Map();
    for (const s of list) {
      if (s.text) front.push(textOf(s));
      else if (s.fill) { back.push(`<path fill="${colourOf(s)}" fill-rule="evenodd" stroke="none" d="${dOf(s.paths.map(simpler))}"/>`); paths++; }
      else {
        const real = strokeOf(s), width = shownAs(s, real), dash = dashOf(s, Math.max(real, width));
        const look = `stroke="${colourOf(s)}" stroke-width="${round(width)}"${dash ? ` stroke-dasharray="${dash}"${/^0 | 0 /.test(dash) ? "" : ' stroke-linecap="butt"'}` : ""}`; // round ends only for dots: they shorten the gaps
        if (!strokes.has(look)) strokes.set(look, []);
        for (const p of s.paths) strokes.get(look).push(p);
      }
    }
    const lines = [];
    for (const [look, list] of strokes) for (const p of o.join ? tidy(list) : list) {
      paths++;
      if (p.closed) closed++;
      lines.push(`<path ${look} d="${dOf([simpler(p)])}"/>`);
    }
    return [...back, ...lines, ...front].join("\n");
  };

  let body;
  if (o.mergeLayers) body = `<g id="Drawing">\n${drawLayer(shapes)}\n</g>`;
  else {
    const byLayer = new Map(doc.layers.map((l) => [l.name, []]));
    for (const s of shapes) byLayer.get(s.layer.name).push(s);
    const ids = new Set();
    const idOf = (name) => { const id = layerId(name); let u = id; for (let n = 2; ids.has(u); n++) u = `${id}-${n}`; ids.add(u); return u; };
    body = [...byLayer].filter(([, list]) => list.length).map(([name, list]) => `<g id="${idOf(name)}" data-name="${esc(name)}" inkscape:groupmode="layer" inkscape:label="${esc(name)}">\n${drawLayer(list)}\n</g>`).join("\n");
  }
  const sheet = preview ? `<rect width="${round(W)}" height="${round(H)}" fill="#ffffff"/>\n` : ""; // the preview shows the page itself
  // One unit inside is one point, and the size is also given in mm: every app then agrees on the size.
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:inkscape="http://www.inkscape.org/namespaces/inkscape" width="${round(W / PT, 4)}mm" height="${round(H / PT, 4)}mm" viewBox="0 0 ${round(W)} ${round(H)}" fill="none" stroke-linecap="round" stroke-linejoin="round">\n${sheet}${body}\n</svg>\n`;
  return { svg, drawing: [(w * k) / PT, (h * k) / PT], artboard: [W / PT, H / PT], scale: real / k, paths, closed, points, pointsBefore, doubles };
}
