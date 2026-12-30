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
async function save(page) {
  await page.click("#d2s-go");
  const [d] = await Promise.all([page.waitForEvent("download"), page.getByRole("link", { name: "Download SVG" }).click()]);
  expect(d.suggestedFilename()).toBe("plate.svg");
  return readFileSync(await d.path(), "utf8");
}

test("a drawing shows its size and layers, and nothing pushes the page sideways", async ({ page }) => {
  await open(page);
  await expect(page.locator("#d2s-facts")).toHaveText("100 × 60 mm, true size · 4 paths, 3 closed · 15 points");
  const img = page.locator("#d2s-view img");
  await expect.poll(() => img.evaluate((i) => i.complete && i.naturalWidth > 0)).toBe(true);
  await expect(page.locator("#d2s-layers input")).toHaveCount(4);
  await expect(page.getByLabel("Guides (hidden, 1)")).not.toBeChecked();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  const { violations } = await new AxeBuilder({ page }).include("#d2s-tool").analyze();
  expect(violations.map((v) => `${v.id}: ${v.nodes[0].target}`)).toEqual([]);
});

test.describe("options", () => {
  test.skip(({ isMobile }) => isMobile, "file flows run once, on desktop");

  test("the saved SVG has the true size and keeps layers", async ({ page }) => {
    await open(page);
    const svg = await save(page);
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

  test("options change the drawing, and an older result goes away", async ({ page }) => {
    await open(page);
    await save(page);
    await page.selectOption("#d2s-page", "a3");
    await expect(page.getByRole("link", { name: "Download SVG" })).toHaveCount(0);
    await expect(page.locator("#d2s-facts")).toContainText("scale 3.");
    await page.getByLabel("Notes (1)").uncheck();
    await page.locator("#d2s-more summary").click();
    await page.getByLabel("Merge layers into one").check();
    await page.click('label[for="d2s-l-hair"]');
    await page.click('label[for="d2s-c-black"]');
    const svg = await save(page);
    expect(svg).toContain('width="420mm" height="297mm"');
    expect(svg.match(/<g /g)).toHaveLength(1);
    expect(svg).not.toContain("<text");
    expect([...new Set(svg.match(/stroke="[^"]+" stroke-width="[^"]+"/g))]).toEqual(['stroke="#000000" stroke-width="0.072"']);
  });

  test("the scale is a number: fitted to a page, typed, and back to true size", async ({ page }) => {
    await open(page);
    const scale = page.getByLabel("Scale 1 :"), facts = page.locator("#d2s-facts"), fits = page.getByLabel("Pick the scale that fits the page");
    await expect(fits).toBeHidden();
    await scale.fill("2");
    await expect(facts).toContainText("50 × 30 mm, scale 1:2");
    await page.selectOption("#d2s-page", "a4"); // the typed scale stays
    await expect(facts).toContainText("50 × 30 mm, scale 1:2");
    await fits.check();
    await expect(scale).toHaveValue("0.3623");
    await scale.fill("0.1");
    await expect(fits).not.toBeChecked();
    await expect(page.locator("#d2s-notes")).toContainText("bigger than the page");
    await scale.fill("");
    await expect(facts).toContainText("above zero");
    await expect(page.locator("#d2s-go")).toBeDisabled();
    await scale.fill("5");
    expect(await save(page)).toContain('width="297mm" height="210mm"');
    await fits.check();
    await page.selectOption("#d2s-page", "drawing");
    await expect(scale).toHaveValue("1");
    await expect(facts).toContainText("100 × 60 mm, true size");
  });

  test("width and height set the scale, and keep to it when the unit changes", async ({ page }) => {
    await open(page);
    const width = page.getByLabel("Width (mm)", { exact: true }), height = page.getByLabel("Height (mm)", { exact: true }), scale = page.getByLabel("Scale 1 :");
    await expect(width).toHaveValue("100");
    await height.fill("120");
    await expect(width).toHaveValue("200");
    await expect(scale).toHaveValue("0.5");
    await expect(page.locator("#d2s-facts")).toContainText("scale 2:1");
    await page.selectOption("#d2s-units", "in");
    await expect(page.getByLabel("Width (in)")).toHaveValue("200");
  });

  test("laser cutting gives hairlines and no text", async ({ page }) => {
    await open(page);
    await page.click('label[for="d2s-for-laser"]');
    await expect(page.locator("#d2s-for-note")).toContainText("no text");
    const svg = await save(page);
    expect(svg).not.toContain("<text");
    expect([...new Set(svg.match(/stroke-width="[^"]+"/g))]).toEqual(['stroke-width="0.072"']);
  });

  test("Simplify removes points and says how many", async ({ page }) => {
    const wave = drawing(Array.from({ length: 1500 }, (_, i) => line("Wave", i / 10, Math.sin(i / 100) * 20, (i + 1) / 10, Math.sin((i + 1) / 100) * 20)).join(""));
    await open(page, { ...plate, buffer: Buffer.from(wave) });
    await expect(page.locator("#d2s-facts")).toContainText("1 path, 0 closed · 1,501 points");
    await page.getByLabel("Simplify, up to (mm)").fill("0.05");
    await expect(page.locator("#d2s-facts")).toContainText(/1,501 → \d\d points/);
  });

  test("a wrong option or no layers says so, and recovers", async ({ page }) => {
    await open(page);
    await page.getByRole("button", { name: "Untick all" }).click();
    await expect(page.locator("#d2s-facts")).toHaveText("Choose at least one layer.");
    await expect(page.locator("#d2s-go")).toBeDisabled();
    await page.getByRole("button", { name: "Tick all", exact: true }).click();
    await expect(page.locator("#d2s-facts")).toContainText("200 × 60 mm"); // with the hidden guides
    await expect(page.locator("#d2s-go")).toBeEnabled();
  });

  test("a unit the file does not name can be changed", async ({ page }) => {
    await open(page, { ...plate, buffer: Buffer.from(PLATE.replace("$INSUNITS\n70\n4", "$INSUNITS\n70\n0")) });
    await expect(page.locator("#d2s-notes")).toContainText("read them as millimetres");
    await page.selectOption("#d2s-units", "in");
    await expect(page.locator("#d2s-facts")).toContainText("100 × 60 in");
    await page.selectOption("#d2s-units", "m");
    await expect(page.locator("#d2s-notes")).toContainText("Illustrator's normal artboard stops at 5.78 m");
  });

  test("a DWG gets a plain answer, and the next file works", async ({ page }) => {
    await open(page, { name: "house.dwg", mimeType: "", buffer: Buffer.from("AC1032\0\0\0") });
    await expect(page.locator("#d2s-problem")).toContainText("This is a DWG file. Save it as DXF");
    await expect(page.locator("#d2s-go")).toBeDisabled();
    await page.setInputFiles("#d2s-file", plate);
    await expect(page.locator("#d2s-problem")).toBeHidden();
    await expect(page.locator("#d2s-go")).toBeEnabled();
  });

  test("the preview opens full screen", async ({ page }) => {
    await open(page);
    await page.getByRole("button", { name: "View photo full screen" }).click();
    await expect(page.locator("#fv-stage img.fv-pic")).toBeVisible();
    await page.keyboard.press("Escape");
  });
});
