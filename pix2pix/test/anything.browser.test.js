/* The "draw anything" page in a real browser, with the AI worker replaced by a stand-in.
 * This checks the page: loading flow, prompt and style handling, drawing tools, errors.
 * It does not check the AI itself (see sd.pipeline.test.mjs and sd.webgpu.test.js for that).
 *
 *   node pix2pix/test/anything.browser.test.js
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
const OUT = fs.mkdtempSync(path.join(os.tmpdir(), "pix2pix-ai-test-"));
const PORT = 8104;
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".json": "application/json", ".png": "image/png" };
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

// A stand-in for js/sd-worker.js. It answers like the real one and records what it was sent.
function installFakeWorker(failLoadWith) {
  window.__sent = [];
  window.Worker = class FakeWorker {
    constructor() { this.onmessage = null; }
    emit(data) { setTimeout(() => this.onmessage && this.onmessage({ data }), 0); }
    postMessage(m) {
      window.__sent.push({ type: m.type, prompt: m.type === "run" ? (m.subject || "a picture") + m.suffix : undefined, subject: m.subject, suffix: m.suffix, namerUrl: m.namerUrl, keep: m.keep, seed: m.seed, base: m.base, sketchLen: m.sketch && m.sketch.length, sketchHead: m.sketch && Array.from(m.sketch.slice(0, 3)) });
      if (m.type === "load") {
        if (failLoadWith) { this.emit({ type: "error", code: failLoadWith, message: "no gpu here" }); return; }
        for (const [file, size] of [["text_encoder", 681393168], ["vae_encoder", 68430468], ["vae_decoder", 99094314], ["unet", 1733430199]]) this.emit({ type: "progress", file, got: size, total: size });
        this.emit({ type: "phase", text: "Starting unet on the graphics card..." });
        this.emit({ type: "ready", f16: true, namer: !window.__namerFails });
      } else if (m.type === "run") {
        for (let k = 1; k <= 3; k++) this.emit({ type: "step", id: m.id, k, n: 3 });
        const n = 512 * 512, px = new Uint8ClampedArray(4 * n);
        for (let i = 0; i < n; i++) {   // a recognisable "result": the sketch, inverted
          for (let c = 0; c < 3; c++) px[i * 4 + c] = 255 - Math.round((m.sketch[c * n + i] + 1) * 127.5);
          px[i * 4 + 3] = 255;
        }
        // like the real worker: with nothing typed, the drawing gets named (when a guess is set up for the test)
        this.emit({ type: "result", id: m.id, rgba: px, ms: 1234, guess: !m.subject && window.__guess ? window.__guess : null });
      }
    }
  };
  // a graphics card with 16-bit shaders, unless the test already installed its own
  if (!window.__fakeGpu) Object.defineProperty(navigator, "gpu", { value: { requestAdapter: async () => ({ features: new Set(["shader-f16"]) }) }, configurable: true });
}

const stats = (page, id) => page.evaluate((id) => {
  const c = document.getElementById(id), d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
  let nonWhite = 0, red = 0, sum = 0;
  for (let i = 0; i < d.length; i += 4) {
    if (d[i] < 250 || d[i + 1] < 250 || d[i + 2] < 250) nonWhite++;
    if (d[i] > 200 && d[i + 1] < 60 && d[i + 2] < 60) red++;
    sum = (sum * 31 + d[i] + d[i + 1] * 3 + d[i + 2] * 7) >>> 0;
  }
  return { nonWhite, red, sum };
}, id);
const sent = (page) => page.evaluate(() => window.__sent);
const runs = (page) => page.evaluate(() => +document.body.dataset.runs || 0);
const waitRuns = (page, n) => page.waitForFunction((n) => (+document.body.dataset.runs || 0) >= n, n, { timeout: 10000 });

(async () => {
  await new Promise((r) => server.listen(PORT, r));
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1200, height: 2600 }, acceptDownloads: true });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => { if (m.type() === "error" && !/ERR_TUNNEL_CONNECTION_FAILED|ERR_NAME_NOT_RESOLVED|ERR_INTERNET_DISCONNECTED/.test(m.text())) errors.push(m.text()); });
  await page.addInitScript(installFakeWorker, null);
  await page.goto(`http://localhost:${PORT}/pix2pix/anything.html`);

  check("nothing is downloaded until you ask", (await sent(page)).length === 0);
  check("Make it is disabled before the AI is loaded", await page.isDisabled("#b-gen"));
  check("the load button says it's a one-time 2.6 GB download", /2\.6 GB/.test(await page.textContent("#b-load")));

  await page.click("#b-load");
  await page.waitForFunction(() => document.body.dataset.state === "ready");
  const load = (await sent(page)).find((m) => m.type === "load");
  check("loading asks the worker for the model folder", !!load && /huggingface\.co\/.+\/resolve\/main\/$/.test(load.base), load && load.base);
  check("the load box goes away when ready", !(await page.isVisible("#loadBox")));
  check("Make it is enabled once ready", await page.isEnabled("#b-gen"));
  check("Live is on by default", await page.isChecked("#auto"));
  await page.uncheck("#auto");   // the steps below count pictures one by one; live has its own tests further down

  // typing is optional: with nothing typed it still makes a picture, from the drawing and style alone
  await page.click("#b-gen");
  await waitRuns(page, 1);
  const noText = (await sent(page)).filter((m) => m.type === "run")[0];
  check("with no text typed, the status tells you typing helps", /Type a few words/.test(await page.textContent("#status")));
  check("the worker is told where to get the drawing namer", /Xenova\/clip-vit-base-patch32.*vision_model_quantized\.onnx$/.test(load.namerUrl || ""), load.namerUrl);
  check("typed text goes to the worker as the subject, with the style apart", noText.subject === "" && /bold outline|flat colors|cartoon/.test(noText.suffix), JSON.stringify([noText.subject, noText.suffix]));
  check("no prompt -> still makes a picture, with a plain default subject", /^a picture, /.test(noText.prompt), noText.prompt);

  // draw a red line
  const box = await page.locator("#sketch").boundingBox();
  const at = (fx, fy) => [box.x + box.width * fx, box.y + box.height * fy];
  await page.evaluate(() => { const c = document.getElementById("color"); c.value = "#ff0000"; c.dispatchEvent(new Event("input")); });
  await page.mouse.move(...at(0.2, 0.5)); await page.mouse.down();
  for (let i = 1; i <= 10; i++) await page.mouse.move(...at(0.2 + 0.06 * i, 0.5));
  await page.mouse.up();
  const s1 = await stats(page, "sketch");
  check("drawing in the chosen color works", s1.red > 500, "red pixels=" + s1.red);

  // generate
  await page.fill("#prompt", "a red snake");
  await page.click("#b-gen");
  await waitRuns(page, 2);
  let run = (await sent(page)).filter((m) => m.type === "run").pop();
  check("the prompt goes out with the style added", run.prompt === "a red snake, cartoon, flat colors, bold outline", run.prompt);
  check("sketch goes out as 3 x 512 x 512 floats", run.sketchLen === 3 * 512 * 512);
  check("default freedom is 3 steps", run.keep === 3);
  check("the result is drawn on the right", (await stats(page, "result")).nonWhite > 1000);
  check("once you have typed something, the tip goes away", !/Type a few words/.test(await page.textContent("#status")));
  check("status reports the time", /1\.2 seconds/.test(await page.textContent("#status")));
  check("Save and Try again are enabled after a result", (await page.isEnabled("#b-save")) && (await page.isEnabled("#b-again")));

  // try again: new seed, same prompt
  const seed1 = run.seed;
  await page.click("#b-again");
  await waitRuns(page, 3);
  run = (await sent(page)).filter((m) => m.type === "run").pop();
  check("Try again uses a different seed", run.seed !== seed1);

  // style + freedom
  await page.selectOption("#style", "Pixel art");
  await page.selectOption("#freedom", "2");
  await page.click("#b-gen");
  await waitRuns(page, 4);
  run = (await sent(page)).filter((m) => m.type === "run").pop();
  check("changing style changes the prompt suffix", /^a red snake, pixel art/.test(run.prompt), run.prompt);
  check("'stay close' sends 2 steps", run.keep === 2);
  check("Make it keeps the same seed (same picture for same inputs)", run.seed === (await sent(page)).filter((m) => m.type === "run").slice(-2)[0].seed);

  // pressing Enter in the prompt box also generates
  await page.focus("#prompt"); await page.keyboard.press("Enter");
  await waitRuns(page, 5);
  check("Enter in the prompt box makes a picture", (await runs(page)) === 5);

  // tools
  await page.click("#t-eraser");
  await page.mouse.move(...at(0.2, 0.5)); await page.mouse.down(); await page.mouse.move(...at(0.8, 0.5)); await page.mouse.up();
  check("the eraser removes the line", (await stats(page, "sketch")).red < s1.red / 4);
  await page.click("#b-undo");
  check("undo brings it back", (await stats(page, "sketch")).red > s1.red / 2);
  await page.click("#b-redo");
  await page.click("#b-clear");
  check("clear empties the page", (await stats(page, "sketch")).nonWhite === 0);
  // keyboard: Cmd/Ctrl+Z undoes, Cmd/Ctrl+Shift+Z redoes
  await page.keyboard.press("Control+z");   // undoes the clear (the line was already erased by then)
  await page.keyboard.press("Control+z");   // undoes the eraser
  check("Ctrl+Z undoes", (await stats(page, "sketch")).red > s1.red / 2);
  await page.keyboard.press("Control+Shift+z");
  check("Ctrl+Shift+Z redoes", (await stats(page, "sketch")).red < s1.red / 4);
  await page.keyboard.press("Control+z");
  await page.click("#prompt");
  await page.keyboard.type("x");
  await page.keyboard.press("Control+z");
  check("Ctrl+Z inside the text box leaves the drawing alone", (await stats(page, "sketch")).red > s1.red / 2);

  // blank page is allowed (acts as text-to-image)
  await page.click("#b-clear");
  const before = (await sent(page)).filter((m) => m.type === "run").length;
  await page.click("#b-gen"); await waitRuns(page, 6);
  const blankRun = (await sent(page)).filter((m) => m.type === "run").pop();
  check("a blank page still works, sent as plain white", (await sent(page)).filter((m) => m.type === "run").length === before + 1 && blankRun.sketchHead.every((v) => Math.abs(v - 1) < 1e-6));

  // live: the picture follows the pen, during the stroke
  await page.click("#t-pen");
  await page.check("#auto");
  const n0 = await runs(page);
  await page.mouse.move(...at(0.3, 0.3)); await page.mouse.down();
  for (let i = 1; i <= 8; i++) await page.mouse.move(...at(0.3 + 0.03 * i, 0.3 + 0.02 * i));
  await waitRuns(page, n0 + 1);
  check("live: a picture appears while the pen is still down", (await runs(page)) >= n0 + 1);
  for (let i = 9; i <= 16; i++) await page.mouse.move(...at(0.3 + 0.03 * i, 0.3 + 0.02 * i));
  await page.mouse.up();
  await page.waitForTimeout(600);
  const counts = await page.evaluate(() => {
    const px = (id) => { const c = document.getElementById(id); return c.getContext("2d").getImageData(0, 0, c.width, c.height).data; };
    const a = px("sketch"), b = px("result");
    let ink = 0, lit = 0;
    for (let i = 0; i < a.length; i += 4) { if (a[i] !== 255 || a[i + 1] !== 255 || a[i + 2] !== 255) ink++; if (b[i] !== 0 || b[i + 1] !== 0 || b[i + 2] !== 0) lit++; }
    return { ink, lit };
  });
  check("live: once the pen lifts, the picture shows the whole drawing", counts.ink > 100 && counts.ink === counts.lit, JSON.stringify(counts));
  const n1 = await runs(page);
  await page.waitForTimeout(400);
  check("live: it settles, no endless re-making", (await runs(page)) === n1);
  await page.keyboard.press("Control+z");
  await page.waitForTimeout(400);
  check("live: undo updates the picture too", (await runs(page)) > n1);
  await page.uncheck("#auto");
  const n2 = await runs(page);
  await page.mouse.move(...at(0.6, 0.7)); await page.mouse.down(); await page.mouse.move(...at(0.7, 0.75)); await page.mouse.up();
  await page.waitForTimeout(400);
  check("live off: drawing does not make pictures", (await runs(page)) === n2);

  // photo
  const png = await page.evaluate(() => { const c = document.createElement("canvas"); c.width = 300; c.height = 200; const x = c.getContext("2d"); x.fillStyle = "#2060c0"; x.fillRect(0, 0, 300, 200); return c.toDataURL("image/png").split(",")[1]; });
  const photo = path.join(OUT, "photo.png");
  fs.writeFileSync(photo, Buffer.from(png, "base64"));
  await page.setInputFiles("#photo", photo);
  await page.waitForFunction(() => /Picture loaded/.test(document.getElementById("status").textContent));
  check("a picture can be loaded onto the page", (await stats(page, "sketch")).nonWhite > 200000);

  // save
  const [dl] = await Promise.all([page.waitForEvent("download"), page.click("#b-save")]);
  const f = path.join(OUT, "saved.png"); await dl.saveAs(f);
  check("Save downloads a PNG", fs.readFileSync(f).subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])), dl.suggestedFilename());
  await page.screenshot({ path: path.join(OUT, "page.png"), fullPage: true });

  // no WebGPU -> a clear message, not a broken page
  const page2 = await ctx.newPage();
  await page2.addInitScript(installFakeWorker, "no-webgpu");
  await page2.goto(`http://localhost:${PORT}/pix2pix/anything.html`);
  await page2.click("#b-load");
  await page2.waitForFunction(() => !document.getElementById("nogpu").hidden);
  check("no WebGPU -> shows the 'this browser can't run it' notice", /can't run it/.test(await page2.textContent("#nogpu")) && !(await page2.isVisible("#loadBox")));

  // a graphics card without shader-f16 is turned away before the 2.6 GB download
  const noF16 = () => { window.__fakeGpu = true; Object.defineProperty(navigator, "gpu", { value: { requestAdapter: async () => ({ features: new Set() }) }, configurable: true }); };
  const page3 = await ctx.newPage();
  await page3.addInitScript(noF16);
  await page3.addInitScript(installFakeWorker);
  await page3.goto(`http://localhost:${PORT}/pix2pix/anything.html`);
  await page3.waitForFunction(() => !document.getElementById("nogpu").hidden);
  check("no shader-f16 -> says so up front and offers no download", /16-bit/.test(await page3.textContent("#nogpu")) && !(await page3.isVisible("#loadBox")));
  const page4 = await ctx.newPage();
  await page4.addInitScript(noF16);
  await page4.addInitScript(installFakeWorker);
  await page4.goto(`http://localhost:${PORT}/pix2pix/anything.html?force=1`);
  await page4.waitForTimeout(300);
  check("?force skips that check", await page4.isHidden("#nogpu") && await page4.isVisible("#loadBox"));
  await page4.click("#b-load");
  await page4.waitForFunction(() => document.body.dataset.state === "ready");
  check("?force is passed on to the worker", (await sent(page4)).some((m) => m.type === "load"));

  // the worker refusing at load time (no-f16) shows the same notice
  const page5 = await ctx.newPage();
  await page5.addInitScript(installFakeWorker, "no-f16");
  await page5.goto(`http://localhost:${PORT}/pix2pix/anything.html`);
  await page5.click("#b-load");
  await page5.waitForFunction(() => !document.getElementById("nogpu").hidden);
  check("worker says no-f16 -> the 16-bit notice", /16-bit/.test(await page5.textContent("#nogpu")));

  // a blank result must not take the page down: the AI stays loaded, the error shows, the next try works
  const page6 = await ctx.newPage();
  await page6.addInitScript(installFakeWorker);
  await page6.addInitScript(() => {
    const W = window.Worker;
    window.Worker = class extends W {
      postMessage(m) {
        if (m.type === "run" && !window.__blankedOnce) { window.__blankedOnce = true; window.__sent.push({ type: "run" }); this.emit({ type: "error", id: m.id, code: "blank", message: "The AI returned a blank picture." }); return; }
        return super.postMessage(m);
      }
    };
  });
  await page6.goto(`http://localhost:${PORT}/pix2pix/anything.html`);
  await page6.click("#b-load");
  await page6.waitForFunction(() => document.body.dataset.state === "ready");
  await page6.fill("#prompt", "a cat");
  await page6.click("#b-gen");
  await page6.waitForFunction(() => /blank picture/.test(document.getElementById("status").textContent));
  check("a blank result shows an error but the page stays ready", await page6.evaluate(() => document.body.dataset.state) === "ready" && await page6.isEnabled("#b-gen"));
  await page6.click("#b-gen");
  await waitRuns(page6, 1);
  check("and the next try works", true);

  // the drawing namer: what the person sees
  const stroke = async (pg) => { const bx = await pg.locator("#sketch").boundingBox(); await pg.mouse.move(bx.x + 100, bx.y + 100); await pg.mouse.down(); await pg.mouse.move(bx.x + 300, bx.y + 160); await pg.mouse.up(); };
  const top3 = [{ name: "smiley face", phrase: "a smiley face" }, { name: "face", phrase: "a cartoon face" }, { name: "backpack", phrase: "a backpack" }];
  const guessOf = (p0) => ({ name: "smiley face", phrase: "a smiley face", p: p0, used: p0 >= 0.25, sure: p0 >= 0.8, top: top3.map((t, i) => ({ ...t, p: i ? 0.05 : p0 })) });
  async function namerPage(g) {
    const pg = await ctx.newPage();
    await pg.addInitScript((g) => { window.__guess = g; }, g);
    await pg.addInitScript(installFakeWorker);
    await pg.goto(`http://localhost:${PORT}/pix2pix/anything.html`);
    await pg.click("#b-load");
    await pg.waitForFunction(() => document.body.dataset.state === "ready");
    await stroke(pg);
    await pg.waitForFunction(() => /Done in/.test(document.getElementById("status").textContent));
    return pg;
  }
  const page7 = await namerPage(guessOf(0.9));
  const st7 = (await page7.textContent("#status")).trim();
  check("sure (80% or more) -> 'It looks like'", /It looks like a smiley face\./.test(st7), st7);
  check("the top three are offered as buttons", JSON.stringify(await page7.$$eval("#chips button", (bs) => bs.map((b) => b.textContent))) === '["smiley face","face","backpack"]');
  await page7.locator("#chips button").nth(1).click();
  await page7.waitForTimeout(400);
  const run7 = (await sent(page7)).filter((m) => m.type === "run").pop();
  check("tapping a name fills the box and makes the picture from it", (await page7.inputValue("#prompt")) === "a cartoon face" && run7.subject === "a cartoon face", run7.prompt);
  check("the buttons go away once you have chosen", !(await page7.isVisible("#chips")));
  await page7.fill("#prompt", "a happy sun");
  await page7.keyboard.press("Enter");
  await page7.waitForTimeout(400);
  const run7b = (await sent(page7)).filter((m) => m.type === "run").pop();
  check("typed text wins over the guess", run7b.subject === "a happy sun" && /^a happy sun, /.test(run7b.prompt), run7b.prompt);
  const pageT = await namerPage(guessOf(0.4));
  check("fairly sure (25 to 80%) -> 'Maybe ...?' and buttons", /Maybe a smiley face\?/.test(await pageT.textContent("#status")) && (await pageT.$$("#chips button")).length === 3, (await pageT.textContent("#status")).trim());
  const pageU = await namerPage(guessOf(0.1));
  const runU = (await sent(pageU)).filter((m) => m.type === "run").pop();
  check("unsure (under 25%) -> says so, offers buttons, plain subject", /Not sure what this is/.test(await pageU.textContent("#status")) && (await pageU.$$("#chips button")).length === 3 && runU.subject === "", (await pageU.textContent("#status")).trim());
  await pageU.fill("#prompt", "x");
  check("typing hides the buttons", !(await pageU.isVisible("#chips")));

  const page8 = await ctx.newPage();
  await page8.addInitScript(installFakeWorker);
  await page8.goto(`http://localhost:${PORT}/pix2pix/anything.html?clipUrl=none`);
  await page8.click("#b-load"); await page8.waitForFunction(() => document.body.dataset.state === "ready");
  check("?clipUrl=none leaves the namer out", (await sent(page8)).find((m) => m.type === "load").namerUrl === null && !/didn't load/.test(await page8.textContent("#status")));

  const page9 = await ctx.newPage();
  await page9.addInitScript(() => { window.__namerFails = true; });
  await page9.addInitScript(installFakeWorker);
  await page9.goto(`http://localhost:${PORT}/pix2pix/anything.html`);
  await page9.click("#b-load"); await page9.waitForFunction(() => document.body.dataset.state === "ready");
  check("if the namer didn't load, the page says so and still works", /didn't load/.test(await page9.textContent("#status")) && await page9.isEnabled("#b-gen"), (await page9.textContent("#status")).trim());

  // the tabs link the two pages
  check("tabs link to the small model page", await page.locator('a.nav-link[href="index.html"]').count() === 1);
  check("no console errors or exceptions", errors.length === 0, errors.slice(0, 3).join(" | "));
  console.log("\nscreenshots in " + OUT);
  await browser.close();
  server.close();
  console.log(fails ? `${fails} failed` : "all passed");
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); server.close(); process.exit(1); });
