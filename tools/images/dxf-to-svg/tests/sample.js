// Small DXF drawings written by hand, for the tests here and in e2e/dxf-to-svg.spec.js.

/** Codes and values in turn, as DXF text. */
export const dxf = (...codes) => `${codes.join("\n")}\n`;

/** A whole file. `units` is $INSUNITS (4 = mm); layers are [name, colour, linetype?, weight?]. */
export function drawing(entities, { units = 4, layers = [], blocks = "", header = [] } = {}) {
  return dxf(
    0, "SECTION", 2, "HEADER", 9, "$ACADVER", 1, "AC1027", ...(units === null ? [] : [9, "$INSUNITS", 70, units]), ...header, 0, "ENDSEC",
    0, "SECTION", 2, "TABLES", 0, "TABLE", 2, "LTYPE", 0, "LTYPE", 2, "DASHED", 70, 0, 73, 2, 40, 15, 49, 10, 49, -5, 0, "ENDTAB",
    0, "TABLE", 2, "LAYER", ...layers.flatMap(([name, colour, type = "CONTINUOUS", weight = 25]) => [0, "LAYER", 2, name, 70, 0, 62, colour, 6, type, 370, weight]), 0, "ENDTAB", 0, "ENDSEC",
    0, "SECTION", 2, "BLOCKS") + blocks + dxf(0, "ENDSEC", 0, "SECTION", 2, "ENTITIES") + entities + dxf(0, "ENDSEC", 0, "EOF");
}
export const line = (layer, x1, y1, x2, y2) => dxf(0, "LINE", 8, layer, 10, x1, 20, y1, 11, x2, 21, y2);
export const circle = (layer, x, y, r, ...more) => dxf(0, "CIRCLE", 8, layer, 10, x, 20, y, 40, r, ...more);
export const arc = (layer, x, y, r, from, to) => dxf(0, "ARC", 8, layer, 10, x, 20, y, 40, r, 50, from, 51, to);
export const bytes = (text) => new TextEncoder().encode(text);

/** A 100 x 60 mm plate: an outline in loose pieces, two holes, a dashed fold, a note and a hidden layer. */
export const PLATE = drawing(
  line("Cut", 10, 0, 100, 0) + line("Cut", 0, 60, 0, 10) + arc("Cut", 10, 10, 10, 180, 270) + line("Cut", 100, 60, 0, 60) + line("Cut", 100, 0, 100, 60) +
  circle("Cut", 20, 30, 4) + circle("Cut", 80, 30, 4) + line("Fold & bend", 0, 45, 100, 45) +
  dxf(0, "TEXT", 8, "Notes", 10, 30, 20, 10, 40, 5, 1, "PLATE <1> %%c8") + line("Guides", -50, 30, 150, 30),
  { layers: [["Cut", 1], ["Fold & bend", 3, "DASHED"], ["Notes", 7], ["Guides", -8]] },
);
