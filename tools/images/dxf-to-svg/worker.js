// Reads and draws the DXF off the main thread, so a large drawing never freezes the page. The
// opened drawing stays here: the page sends options and gets an SVG back.
import { openDxf, drawSvg } from "./core.js";

let doc = null;
self.onmessage = ({ data: { id, bytes, options, preview } }) => {
  try {
    if (bytes) {
      doc = null; // free the last drawing before reading the next
      doc = openDxf(new Uint8Array(bytes));
      const { shapes, ...facts } = doc;
      self.postMessage({ id, ok: true, result: facts });
    } else self.postMessage({ id, ok: true, result: drawSvg(doc, options, { preview }) });
  } catch (e) {
    self.postMessage({ id, ok: false, message: e.message });
  }
};
