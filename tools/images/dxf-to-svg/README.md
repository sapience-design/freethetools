# DXF to SVG

Reads a text DXF drawing and writes it as an SVG for Illustrator, Inkscape and other design apps: at true size, on named layers, with real curves and editable text. Options follow what a designer sets when importing CAD into Illustrator: width, height or scale, page, unit, layers, line widths, colours and Simplify.

## Files

| File | What it is |
|---|---|
| `tool.json` | Name, search text, specs and questions. The page is built from it. |
| `Tool.astro` | The working area of the page |
| `core.js` | The DXF reader, the geometry and the SVG writer |
| `worker.js` | Runs `core.js` off the main thread and keeps the opened drawing between previews |
| `agent.js` | The tool for AI assistants, `convert_dxf_to_svg` |
| `tests/` | Tests for `core.js`, run with `npm test` |

## How it works

- `openDxf` reads the file once and flattens blocks, dimensions and mirrored planes into paths and text, in drawing units. `drawSvg` places them on an artboard. The page calls it on every change: once for the preview, then for the file.
- In the preview, a smaller scale makes the drawing smaller, and lines keep their thickness on screen. The file has the real line widths.
- **Full screen** moves the same workspace into a `<dialog>` and back, so there is one set of controls and nothing is lost on the way.
- One unit in the SVG is one point, Illustrator's own unit. `width` and `height` give the same size in millimetres, so other apps agree.
- Arcs become curves of at most a quarter turn. Splines up to degree 3 without weights are exact; others get four curves for each span.
- Layer ids are spelled the way Illustrator spells them (`_x30_` is layer 0). Inkscape reads its own `inkscape:label`.
- Lines are cleaned up in this order: doubled lines go, ends that touch are joined, then gaps up to 0.05 mm between what is left. The gap is measured both in the drawing and on the page, and the smaller one counts.
- White lines (AutoCAD colour 7) become black, because CAD draws on black and an artboard is white.

## Not drawn

Pattern hatches, print layouts, 3D objects, pictures, points, construction lines, multileaders, multilines and leader arrowheads. The page lists what a file had.

Known limits, each marked with a comment in `core.js`: a polyline that changes width keeps its first width, and a spline saved with only fit points is close but not exact. Text boxes are wrapped with an estimated letter width, because the CAD font is not available.

## Notes for reviewers

- **No library.** Reading a DXF is the small part. Keeping exact curves, joining lines and writing layers is the work, and a library would not do it for us.
- **Crafted files.** Limits stop a small file that repeats blocks inside blocks: 100 MB, 500,000 objects, 3 million curves and 24 levels.
- **Output.** Every number is written by `round`. Text, layer names and font names from the file are escaped, and only `svg`, `g`, `path`, `text` and `tspan` are written. The page shows the SVG in an `<img>`, which runs no scripts.
