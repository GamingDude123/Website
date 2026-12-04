/* End-to-end: the real page, the real runtime, the real model file, in a real browser.
 *
 *   npm i -D playwright && npx playwright install chromium
 *   node pix2pix/test/browser.test.js
 *
 * Headless chromium has no WebGPU, so this exercises the WASM path; that is also what
 * every visitor without WebGPU gets.
 */
const { chromium } = (function () {
  for (const name of ["playwright", "playwright-core", "/opt/node22/lib/node_modules/playwright"]) {
    try { return require(name); } catch (err) { /* next */ }
  }
  console.error("playwright not found — install it with `npm i -D playwright`");
  process.exit(2);
})();
const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");

const ROOT = path.resolve(__dirname, "..", "..");
const OUT = fs.mkdtempSync(path.join(os.tmpdir(), "pix2pix-test-"));
const PORT = 8101;
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".json": "application/json", ".wasm": "application/wasm", ".onnx": "application/octet-stream", ".png": "image/png" };
let fails = 0;
function check(name, cond, extra) {
  console.log((cond ? "PASS " : "FAIL ") + name + (extra !== undefined ? "  " + extra : ""));
  if (!cond) fails++;
}

const server = http.createServer((req, res) => {
  const p = path.join(ROOT, decodeURIComponent(req.url.split("?")[0]));
  if (!p.startsWith(ROOT) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) { res.writeHead(404); res.end("not found"); return; }
  res.writeHead(200, { "content-type": TYPES[path.extname(p)] || "application/octet-stream" });
  fs.createReadStream(p).pipe(res);
});

// stats of a canvas: how many pixels are not white, and a cheap fingerprint
const canvasStats = (page, id) => page.evaluate((id) => {
  const c = document.getElementById(id), d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
  let nonWhite = 0, sum = 0;
  for (let i = 0; i < d.length; i += 4) { if (d[i] < 250 || d[i + 1] < 250 || d[i + 2] < 250) nonWhite++; sum = (sum * 31 + d[i] + d[i + 1] * 3 + d[i + 2] * 7) >>> 0; }
  return { nonWhite, sum, w: c.width };
}, id);
const runs = (page) => page.evaluate(() => +document.body.dataset.runs || 0);
async function waitRuns(page, n, ms = 20000) {
  await page.waitForFunction((n) => (+document.body.dataset.runs || 0) >= n, n, { timeout: ms });
}
// read the counter BEFORE the action, or a fast run can finish before we look and we wait for one that never comes
async function afterRun(page, action) {
  const n = await runs(page);
  await action();
  await waitRuns(page, n + 1);
}

(async () => {
  await new Promise((r) => server.listen(PORT, r));
  const browser = await chromium.launch(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {});
  const page = await (await browser.newContext({ viewport: { width: 1200, height: 2400 }, acceptDownloads: true })).newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  // the Bootstrap/jQuery CDN links cannot load inside a sandbox with no internet; that is not the page's fault
  page.on("console", (m) => { if (m.type() === "error" && !/ERR_TUNNEL_CONNECTION_FAILED|ERR_NAME_NOT_RESOLVED|ERR_INTERNET_DISCONNECTED/.test(m.text())) errors.push(m.text()); });

  await page.goto(`http://localhost:${PORT}/pix2pix/index.html`);
  await page.waitForFunction(() => ["ready", "error"].includes(document.body.dataset.state), null, { timeout: 30000 });
  check("model loads", await page.evaluate(() => document.body.dataset.state) === "ready", await page.textContent("#status"));
  check("falls back to the processor without WebGPU", await page.evaluate(() => document.body.dataset.engine) === "wasm");
  check("the not-trained banner is shown for the stand-in", await page.isVisible("#banner"));
  check("a blank page produces no generation", (await runs(page)) === 0);

  // draw a loop
  const box = await page.locator("#sketch").boundingBox();
  const at = (fx, fy) => [box.x + box.width * fx, box.y + box.height * fy];
  await page.mouse.move(...at(0.3, 0.3));
  await page.mouse.down();
  for (let i = 0; i <= 24; i++) {
    const a = (i / 24) * Math.PI * 2;
    await page.mouse.move(...at(0.5 + 0.2 * Math.cos(a), 0.5 + 0.2 * Math.sin(a)));
  }
  await page.mouse.up();
  await waitRuns(page, 1);
  const s1 = await canvasStats(page, "sketch");
  const r1 = await canvasStats(page, "result");
  check("the stroke landed on the sketch", s1.nonWhite > 200, "ink pixels=" + s1.nonWhite);
  check("a result was generated and is not blank", r1.nonWhite > 20000, "non-white=" + r1.nonWhite + " of " + r1.w * r1.w);
  await page.screenshot({ path: path.join(OUT, "drawn.png") });

  // vary changes the picture
  const before = (await canvasStats(page, "result")).sum, n0 = await runs(page);
  await page.click("#b-vary");
  await waitRuns(page, n0 + 1);
  const after = (await canvasStats(page, "result")).sum;
  check("Vary gives a different picture for the same sketch", after !== before);

  // variation 0 -> deterministic
  await afterRun(page, () => page.evaluate(() => { const n = document.getElementById("noise"); n.value = 0; n.dispatchEvent(new Event("input")); }));
  const d1 = (await canvasStats(page, "result")).sum;
  await afterRun(page, () => page.click("#b-vary"));
  check("with variation at 0, Vary changes nothing", (await canvasStats(page, "result")).sum === d1);
  await afterRun(page, () => page.evaluate(() => { const n = document.getElementById("noise"); n.value = 0.5; n.dispatchEvent(new Event("input")); }));

  // undo / redo / clear
  const withInk = (await canvasStats(page, "sketch")).sum;
  await page.click("#b-undo");
  check("undo removes the stroke", (await canvasStats(page, "sketch")).nonWhite === 0);
  await page.click("#b-redo");
  check("redo puts it back", (await canvasStats(page, "sketch")).sum === withInk);
  await page.click("#b-clear");
  check("clear empties the page", (await canvasStats(page, "sketch")).nonWhite === 0);
  await page.waitForFunction(() => /Draw something/.test(document.getElementById("status").textContent));
  check("an empty page blanks the result instead of generating", (await canvasStats(page, "result")).nonWhite === 0);
  await afterRun(page, () => page.click("#b-undo"));

  // eraser
  await page.click("#t-eraser");
  await page.mouse.move(...at(0.5, 0.3));
  await page.mouse.down(); await page.mouse.move(...at(0.5, 0.31)); await page.mouse.up();
  check("the eraser removes ink", (await canvasStats(page, "sketch")).nonWhite < s1.nonWhite);
  await page.click("#t-pen");

  // photo -> sketch
  const png = await page.evaluate(() => {
    const c = document.createElement("canvas"); c.width = c.height = 200;
    const x = c.getContext("2d"); x.fillStyle = "#e8e8e8"; x.fillRect(0, 0, 200, 200);
    x.fillStyle = "#202020"; x.beginPath(); x.arc(100, 100, 55, 0, 7); x.fill();
    return c.toDataURL("image/png").split(",")[1];
  });
  const photoPath = path.join(OUT, "photo.png");
  fs.writeFileSync(photoPath, Buffer.from(png, "base64"));
  await afterRun(page, () => page.setInputFiles("#photo", photoPath));
  const ps = await canvasStats(page, "sketch");
  check("a photo becomes a line drawing (thin ring, mostly paper)", ps.nonWhite > 300 && ps.nonWhite < 12000, "ink pixels=" + ps.nonWhite);

  // download
  const [dl] = await Promise.all([page.waitForEvent("download"), page.click("#b-save")]);
  const dlPath = path.join(OUT, "saved.png");
  await dl.saveAs(dlPath);
  const head = fs.readFileSync(dlPath).subarray(0, 8);
  check("Save PNG downloads a real PNG", head.equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), dl.suggestedFilename());

  // live off -> needs Generate
  await page.uncheck("#live");
  check("Generate button appears when Live is off", await page.isVisible("#b-gen"));
  const n3 = await runs(page);
  await page.mouse.move(...at(0.2, 0.8)); await page.mouse.down(); await page.mouse.move(...at(0.4, 0.85)); await page.mouse.up();
  await waitRuns(page, n3 + 1);   // finishing a stroke always settles
  const n4 = await runs(page);
  await page.mouse.move(...at(0.6, 0.8)); await page.mouse.down(); await page.mouse.move(...at(0.8, 0.85));
  await page.waitForTimeout(400);
  check("with Live off, nothing generates mid-stroke", (await runs(page)) === n4);
  await page.mouse.up();

  // engine switch reloads cleanly
  await page.selectOption("#engine", "wasm");
  await page.waitForFunction(() => document.body.dataset.state === "ready");
  check("switching engine reloads the model", (await page.textContent("#backend")).includes("processor"));

  check("no console errors or exceptions", errors.length === 0, errors.slice(0, 3).join(" | "));
  console.log("\nscreenshots in " + OUT);
  await browser.close();
  server.close();
  console.log(fails ? `${fails} failed` : "all passed");
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); server.close(); process.exit(1); });
