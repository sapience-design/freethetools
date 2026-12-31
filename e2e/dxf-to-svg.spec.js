// DXF to SVG: open a drawing, follow the preview while options change, save the SVG and measure it
// the way a browser draws it.
import { test, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { readFileSync } from "node:fs";
import { PLATE, drawing, line } from "../tools/images/dxf-to-svg/tests/sample.js";

// Every test fails on a page error, a request to another origin, or a CSP violation.
test.beforeEach(async ({ page }) => {
  const problems = [];
  page.on("pageerror", (e) => problems.push(`page error: ${e.message}`));
  page.on("console", (m) => { if (m.type() === "error" || /Content Security Policy/i.test(m.text())) problems.push(`console: ${m.text()}`); });
  page.on("request", (r) => {
    const u = new URL(r.url());
    if (u.protocol.startsWith("http") && u.hostname !== new URL(test.info().project.use.baseURL).hostname) problems.push(`offsite: ${r.url()}`);
  });
  page.__problems = problems;
});
// Skipped (phone) tests never ran the hook above, so there is nothing to check for them.
test.afterEach(async ({ page }) => expect(page.__problems ?? []).toEqual([]));

const plate = { name: "plate.dxf", mimeType: "", buffer: Buffer.from(PLATE) };
const open = async (page, file = plate) => {
  await page.goto("/images/dxf-to-svg/");
  await page.setInputFiles("#d2s-file", file);
};
const facts = (page) => page.locator("#d2s-facts");
const button = (page) => page.locator("#d2s-save .btn").first(); // a link once the file is ready, a button before
const more = (page) => page.locator("#d2s-more summary").click();
async function save(page) {
  const [d] = await Promise.all([page.waitForEvent("download"), button(page).click()]);
  expect(d.suggestedFilename()).toBe("plate.svg");
  return readFileSync(await d.path(), "utf8");
}

test("a drawing opens in the workspace, and nothing pushes the page sideways", async ({ page }) => {
  await page.goto("/images/dxf-to-svg/");
  await expect(page.locator("#d2s-set")).toBeHidden(); // only the drop area, until there is a drawing
  await page.setInputFiles("#d2s-file", plate);
  await expect(facts(page)).toHaveText("True size, in millimetres");
  await expect(page.locator("#d2s-status")).toHaveText("True size, in millimetres"); // said aloud too
  await expect(page.getByRole("heading", { name: "plate.dxf" })).toBeVisible();
  const img = page.locator("#d2s-img");
  await expect.poll(() => img.evaluate((i) => i.complete && i.naturalWidth > 0)).toBe(true);
  await expect(page.locator("#d2s-layers")).toBeHidden(); // only the size and Download, until More settings is opened
  await expect(button(page)).toBeVisible();
  await more(page);
  await expect(page.locator("#d2s-layers input")).toHaveCount(4);
  await expect(page.getByLabel("Guides hidden")).not.toBeChecked();
  await expect(page.locator("#d2s-counts")).toHaveText("4 paths, 3 closed. 15 points.");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  const { violations } = await new AxeBuilder({ page }).include("#d2s-tool").analyze();
  expect(violations.map((v) => `${v.id}: ${v.nodes[0].target}`)).toEqual([]);
});

test("full screen: the drawing and every setting together, and back again", async ({ page, isMobile }) => {
  await open(page);
  const full = page.locator("#d2s-full"), scale = page.getByLabel("Scale 1 :");
  await expect(facts(page)).toHaveText("True size, in millimetres");
  await page.getByRole("button", { name: "Full screen" }).click();
  await expect(full).toBeVisible();
  await expect(full.getByRole("button", { name: "Close" })).toBeFocused();
  const drawingBox = await page.locator("#d2s-view").boundingBox(), settings = await page.locator("#d2s-set").boundingBox();
  if (isMobile) expect(settings.y).toBeGreaterThan(drawingBox.y + drawingBox.height - 1); // under the drawing
  else expect(settings.x).toBeGreaterThan(drawingBox.x + drawingBox.width - 2); // to its right
  // The settings scroll and the drawing stays.
  await page.getByLabel("Colours").selectOption("black");
  await expect(page.locator("#d2s-view")).toBeInViewport({ ratio: 0.99 });
  expect(await full.evaluate((d) => d.scrollWidth <= innerWidth)).toBe(true);
  const { violations } = await new AxeBuilder({ page }).include("#d2s-full").analyze();
  expect(violations.map((v) => `${v.id}: ${v.nodes[0].target}`)).toEqual([]);
  await scale.fill("2");
  await expect(page.locator("#d2s-across")).toHaveText("50 mm");
  const svg = await save(page);
  expect(svg).toContain('stroke="#000000"');
  await page.keyboard.press("Escape");
  await expect(full).toBeHidden();
  await expect(page.getByRole("button", { name: "Full screen" })).toBeFocused();
  await expect(scale).toHaveValue("2"); // the same workspace, so nothing is lost
  await expect(page.locator("#d2s-layers")).toBeHidden(); // More settings is as it was
  // A file that can't be read goes back to the page, where the message is.
  await page.getByRole("button", { name: "Full screen" }).click();
  await page.setInputFiles("#d2s-file", { name: "house.dwg", mimeType: "", buffer: Buffer.from("AC1032\0\0\0") });
  await expect(full).toBeHidden();
  await expect(page.locator("#d2s-problem")).toContainText("This is a DWG file");
});

test.describe("options", () => {
  test.skip(({ isMobile }) => isMobile, "file flows run once, on desktop");

  test("the saved SVG has the true size and keeps layers", async ({ page }) => {
    await open(page);
    const svg = await save(page);
    await expect(page.locator("#d2s-saved")).toContainText("plate.svg, ");
    expect(svg).toContain('width="100.25mm" height="60.25mm"');
    // Measured by the browser: the outline is 100 x 60 mm, in points.
    const found = await page.evaluate((text) => {
      const doc = new DOMParser().parseFromString(text, "image/svg+xml");
      const el = document.importNode(doc.documentElement, true);
      document.body.append(el);
      const cut = [...el.children].find((g) => g.getAttribute("inkscape:label") === "Cut").getBBox();
      const layers = [...el.children].map((g) => g.getAttribute("inkscape:label"));
      el.remove();
      return { broken: !!doc.querySelector("parsererror"), layers, mm: [cut.width, cut.height].map((v) => (v / 72) * 25.4) };
    }, svg);
    expect(found.broken).toBe(false);
    expect(found.layers).toEqual(["Cut", "Fold & bend", "Notes"]);
    expect(found.mm[0]).toBeCloseTo(100, 2);
    expect(found.mm[1]).toBeCloseTo(60, 2);
  });

  test("settings change the drawing, and Download always gives the latest", async ({ page }) => {
    await open(page);
    await save(page);
    await more(page);
    await page.getByRole("combobox", { name: "Page", exact: true }).selectOption("a3");
    await expect(page.locator("#d2s-saved")).toBeEmpty();
    await expect(facts(page)).toContainText("Scale 3.");
    await page.getByLabel("Notes 1").uncheck();
    await page.getByLabel("Merge layers into one").check();
    await page.getByLabel("Colours").selectOption("black");
    await page.getByRole("combobox", { name: "Line width", exact: true }).selectOption("hairline");
    const svg = await save(page); // pressed at once, before the new file is ready
    expect(svg).toContain('width="420mm" height="297mm"');
    expect(svg.match(/<g /g)).toHaveLength(1);
    expect(svg).not.toContain("<text");
    expect([...new Set(svg.match(/stroke="[^"]+" stroke-width="[^"]+"/g))]).toEqual(['stroke="#000000" stroke-width="0.072"']);
  });

  test("the scale is a number: fitted to a page, typed, and back to true size", async ({ page }) => {
    await open(page);
    await more(page);
    const scale = page.getByLabel("Scale 1 :"), paper = page.getByRole("combobox", { name: "Page", exact: true }), fits = page.getByLabel("Fit the drawing to the page");
    await expect(fits).toBeHidden();
    await scale.fill("2");
    await expect(facts(page)).toHaveText("Scale 1:2, in millimetres");
    await paper.selectOption("a4"); // the typed scale stays
    await expect(scale).toHaveValue("2");
    await fits.check();
    await expect(scale).toHaveValue("0.3623");
    await scale.fill("0.1");
    await expect(fits).not.toBeChecked();
    await expect(page.locator("#d2s-notes")).toContainText("bigger than the page");
    await scale.fill("");
    await expect(facts(page)).toContainText("above zero");
    await expect(button(page)).toBeDisabled();
    await scale.fill("5");
    await expect(facts(page)).toContainText("Scale 1:5");
    expect(await save(page)).toContain('width="297mm" height="210mm"');
    await fits.check();
    await paper.selectOption("drawing");
    await expect(scale).toHaveValue("1");
    await expect(facts(page)).toHaveText("True size, in millimetres");
  });

  test("width and height set the scale, and keep to it when the unit changes", async ({ page }) => {
    await open(page);
    const width = page.getByLabel("Width", { exact: true });
    await expect(width).toHaveValue("100");
    await page.getByLabel("Height", { exact: true }).fill("120");
    await expect(width).toHaveValue("200");
    await expect(page.getByLabel("Scale 1 :")).toHaveValue("0.5");
    await expect(facts(page)).toHaveText("Scale 2:1, in millimetres");
    await more(page);
    await page.getByLabel("One drawing unit is a").selectOption("in");
    await expect(page.getByRole("group", { name: "Size in inches" })).toBeVisible();
    await expect(width).toHaveValue("200");
  });

  test("a smaller scale looks smaller, with its size along the edges", async ({ page }) => {
    await open(page);
    const across = page.locator("#d2s-across"), down = page.locator("#d2s-down"), fit = page.getByRole("button", { name: "Fit the drawing in view" });
    const wide = async () => (await across.boundingBox()).width;
    await expect(across).toHaveText("100 mm");
    await expect(down).toHaveText("60 mm");
    const full = await wide();
    const scale = page.getByLabel("Scale 1 :");
    await scale.fill("2");
    await expect(across).toHaveText("50 mm");
    expect((await wide()) / full).toBeCloseTo(0.5, 1);
    await expect(page.getByRole("button", { name: "Zoom out" })).toBeDisabled();
    await fit.click();
    expect((await wide()) / full).toBeCloseTo(1, 1);
    await scale.fill("4"); // half of what now fills the view
    await expect(across).toHaveText("25 mm");
    expect((await wide()) / full).toBeCloseTo(0.5, 1);
    await scale.fill("0.5"); // larger than the view: it fills the view, and the numbers say how large it is
    await expect(across).toHaveText("200 mm");
    expect((await wide()) / full).toBeCloseTo(1, 1);
    await page.getByRole("button", { name: "Zoom in" }).click();
    await expect(across).toBeHidden(); // its edges are out of view
  });

  test("lines are cleaned up: doubled ones go, small gaps close", async ({ page }) => {
    const box = line("Cut", 0.04, 0, 80, 0) + line("Cut", 80, 0, 80, 50) + line("Cut", 80, 50, 0, 50) + line("Cut", 0, 50, 0, 0) + line("Cut", 80, 50, 80, 0);
    await open(page, { ...plate, buffer: Buffer.from(drawing(box)) });
    await expect(page.locator("#d2s-notes")).toHaveText("1 doubled line removed.");
    expect((await save(page)).match(/<path [^>]*Z"/g)).toHaveLength(1);
    await more(page);
    await page.getByLabel("Clean up lines").uncheck();
    await expect(page.locator("#d2s-counts")).toContainText("5 paths, 0 closed.");
  });

  test("Simplify removes points and says how many", async ({ page }) => {
    const wave = drawing(Array.from({ length: 1500 }, (_, i) => line("Wave", i / 10, Math.sin(i / 100) * 20, (i + 1) / 10, Math.sin((i + 1) / 100) * 20)).join(""));
    await open(page, { ...plate, buffer: Buffer.from(wave) });
    await more(page);
    await expect(page.locator("#d2s-counts")).toHaveText("1 path, 0 closed. 1,501 points.");
    await page.getByLabel("Simplify, up to (mm)").fill("0.05");
    await expect(page.locator("#d2s-counts")).toContainText(/1,501 → \d\d points/);
  });

  test("no layers says so, and recovers", async ({ page }) => {
    await open(page);
    await more(page);
    await page.getByRole("button", { name: "None of the layers" }).click();
    await expect(facts(page)).toHaveText("Choose at least one layer.");
    await expect(button(page)).toBeDisabled();
    await page.getByRole("button", { name: "All layers" }).click();
    await expect(page.getByLabel("Width", { exact: true })).toHaveValue("200"); // with the hidden guides
    await expect(button(page)).toBeEnabled();
  });

  test("a file that names no unit asks for it up front", async ({ page }) => {
    await open(page); // this one names its unit, so the question waits in More settings
    const unit = page.getByLabel("One drawing unit is a");
    await expect(facts(page)).toHaveText("True size, in millimetres");
    await expect(unit).toBeHidden();
    await page.setInputFiles("#d2s-file", { ...plate, buffer: Buffer.from(PLATE.replace("$INSUNITS\n70\n4", "$INSUNITS\n70\n0")) });
    await expect(page.locator("#d2s-notes")).toContainText("read it as millimetres");
    await expect(unit).toBeVisible();
    await unit.selectOption("in");
    await expect(facts(page)).toHaveText("True size, in inches");
    await unit.selectOption("m");
    await expect(page.locator("#d2s-notes")).toContainText("Illustrator's normal artboard stops at 5.78 m");
  });

  test("zoom: closer, dragged, and back to fit", async ({ page }) => {
    await open(page);
    const wide = () => page.locator("#d2s-scroll").evaluate((e) => [e.scrollWidth > e.clientWidth, e.scrollLeft]);
    const closer = page.getByRole("button", { name: "Zoom in" }), fit = page.getByRole("button", { name: "Fit the drawing in view" });
    await expect(fit).toBeDisabled();
    await closer.click();
    await closer.click();
    const [bigger, left] = await wide();
    expect(bigger).toBe(true);
    expect(left).toBeGreaterThan(0); // the middle stays in the middle
    await page.locator("#d2s-scroll").hover(); // the click on Zoom in may have scrolled the drawing out of the window
    const { x, y, width, height } = await page.locator("#d2s-scroll").boundingBox();
    await page.mouse.move(x + width / 2, y + height / 2);
    await page.mouse.down();
    await page.mouse.move(x + width / 2 + 60, y + height / 2, { steps: 3 });
    await page.mouse.up();
    expect((await wide())[1]).toBeCloseTo(left - 60, 0);
    const { violations } = await new AxeBuilder({ page }).include("#d2s-view").analyze(); // reached by keyboard too
    expect(violations.map((v) => v.id)).toEqual([]);
    await fit.click();
    expect((await wide())[0]).toBe(false);
    await expect(closer).toBeFocused(); // Fit went off, so focus moves on
  });

  test("a DWG gets a plain answer, and the next file works", async ({ page }) => {
    await open(page, { name: "house.dwg", mimeType: "", buffer: Buffer.from("AC1032\0\0\0") });
    await expect(page.locator("#d2s-problem")).toContainText("This is a DWG file. Save it as DXF");
    await expect(page.getByText("Choose DXF file")).toBeVisible();
    await page.setInputFiles("#d2s-file", plate);
    await expect(page.locator("#d2s-problem")).toBeEmpty();
    await expect(page.getByRole("button", { name: "Open another" })).toBeVisible();
    await expect(button(page)).toBeEnabled();
  });
});
