import { baseName, defineTools, file, textFile } from "../../../src/agent/contract.js";
import { DEFAULTS, PAGES, UNITS, drawSvg, openDxf } from "./core.js";

export default defineTools({
  name: "convert_dxf_to_svg",
  makesFiles: true,
  title: "DXF to SVG",
  description:
    "Convert a DXF drawing (AutoCAD, Fusion, SolidWorks and other CAD programs) to SVG for Illustrator, Inkscape, Figma or a laser cutter. Keeps the true size, named layers, real curves and editable text, and joins touching lines into closed shapes. Call it once with only the file to see its layers and size. Reads text DXF, not DWG or binary DXF. Runs on this device; nothing is uploaded.",
  input: {
    type: "object",
    properties: {
      file: file("The DXF file, saved as text (ASCII) DXF.", ["image/vnd.dxf"]),
      scale: { type: "number", minimum: 0.001, maximum: 1000000, description: "The N in a 1:N scale: 50 is 1:50, and 0.5 is twice the size. Default: 1 (true size), or what fits when a page is chosen." },
      page: { type: "string", enum: ["drawing", ...Object.keys(PAGES), "custom"], description: `Artboard: the drawing's own size, or a page. A page turns sideways for a wide drawing. Default: ${DEFAULTS.page}.` },
      pageWidth: { type: "number", minimum: 1, maximum: 100000, description: "Artboard width in mm, for page custom." },
      pageHeight: { type: "number", minimum: 1, maximum: 100000, description: "Artboard height in mm, for page custom." },
      units: { type: "string", enum: ["file", ...Object.keys(UNITS)], description: "What one drawing unit is. Default: file, the unit the file names, or mm when it names none." },
      layers: { type: "array", items: { type: "string", minLength: 1, maxLength: 255 }, minItems: 1, maxItems: 1000, "x-setting": true, description: "Names of the layers to draw. Default: every layer that is visible in the file." },
      mergeLayers: { type: "boolean", description: "Put everything on one layer. Default: false." },
      lines: { type: "string", enum: ["file", "hairline", "fixed"], description: "Line widths: from the file, hairline (0.001 in, for laser cutting), or one fixed width. Default: file." },
      scaleLines: { type: "boolean", description: "Scale the file's line widths with the drawing. Default: false." },
      lineWidth: { type: "number", minimum: 0.01, maximum: 100, description: "Line width in points, for lines fixed. Default: 0.5." },
      colours: { type: "string", enum: ["file", "black"], description: "Colours from the file, or all black. Default: file." },
      join: { type: "boolean", description: "Remove doubled lines, then join lines whose ends touch, or are up to 0.05 mm apart, into one path, closed where possible. Default: true." },
      simplify: { type: "number", minimum: 0, maximum: 1000, description: "Remove points that straight lines do not need. No line moves further than this, in mm on the page. 0.05 suits most drawings. Default: 0, off." },
      text: { type: "boolean", description: "Keep text, as editable text. Default: true." },
    },
    required: ["file"],
    additionalProperties: false,
  },
  run: ({ file: f, ...options }) => {
    const doc = openDxf(f.bytes);
    const names = doc.layers.map((l) => l.name), unknown = (options.layers ?? []).filter((n) => !names.includes(n));
    if (unknown.length) throw new Error(`The drawing has no layer named ${unknown.join(", ")}. Its layers are: ${names.join(", ")}.`);
    if (options.page === "custom" && !(options.pageWidth && options.pageHeight)) throw new Error("A custom page needs pageWidth and pageHeight, in mm.");
    const r = drawSvg(doc, options);
    const mm = (v) => v.map((n) => Number(n.toFixed(2)));
    const [w, h] = mm(r.drawing);
    return {
      summary: `Converted the drawing to SVG: ${w} × ${h} mm, ${r.paths} path${r.paths === 1 ? "" : "s"}, ${r.closed} closed.`,
      data: { widthMm: w, heightMm: h, artboardMm: mm(r.artboard), scale: Number(r.scale.toPrecision(4)), points: r.points, doubledLinesRemoved: r.doubles, units: doc.units.name, unitsNamedInFile: doc.units.known, layers: doc.layers, notDrawn: doc.skipped },
      files: [textFile(`${baseName(f.name)}.svg`, "image/svg+xml", r.svg)],
    };
  },
});
