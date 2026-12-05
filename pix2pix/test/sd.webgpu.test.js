/* The real thing: the real worker, onnxruntime-web on WebGPU, the real SD-Turbo files, in a real browser.
 * The page's exact inputs are recorded, run again on the CPU in node, and the two pictures are compared.
 *
 * Needs a chromium with WebGPU (headless chromium has a software one, very slow: minutes per picture)
 * and the model files on disk. Optional: skipped unless SD_DIR is set.
 *
 *   SD_DIR=path/with/{text_encoder,vae_encoder,unet,vae_decoder}/model.onnx \
 *   ORT_NODE=path/to/node_modules/onnxruntime-node  node pix2pix/test/sd.webgpu.test.js
 *
 * SD_KEEP=2 makes it faster (two denoising steps instead of three).
 * Without shader-f16 (headless chromium's software WebGPU) the page refuses to run and this test skips; SD_FORCE=1 runs it anyway.
 */
const { SD_DIR, ORT_NODE } = process.env;
if (!SD_DIR) { console.log("SKIP: set SD_DIR (see the header of this file)"); process.exit(0); }
const { chromium } = (function () {
  for (const name of ["playwright", "playwright-core", "/opt/node22/lib/node_modules/playwright"]) {
    try { return require(name); } catch (err) { /* next */ }
  }
  console.error("playwright not found"); process.exit(2);
})();
const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");

const ROOT = path.resolve(__dirname, "..", "..");
const OUT = fs.mkdtempSync(path.join(os.tmpdir(), "pix2pix-webgpu-test-"));
const PORT = 8105;
const KEEP = process.env.SD_KEEP || "3";
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".json": "application/json", ".wasm": "application/wasm", ".png": "image/png", ".onnx": "application/octet-stream" };
let fails = 0;
function check(name, cond, extra) {
  console.log((cond ? "PASS " : "FAIL ") + name + (extra !== undefined ? "  " + extra : ""));
  if (!cond) fails++;
}
const log = (...a) => console.log("   [" + ((Date.now() - T0) / 1000).toFixed(0) + "s]", ...a);
const T0 = Date.now();

const server = http.createServer((req, res) => {
  const url = decodeURIComponent(req.url.split("?")[0]);
  const p = url.startsWith("/models/") ? path.join(SD_DIR, url.slice(8)) : path.join(ROOT, url);
  if (!fs.existsSync(p) || fs.statSync(p).isDirectory()) { res.writeHead(404); res.end("not found"); return; }
  res.writeHead(200, { "content-type": TYPES[path.extname(p)] || "application/octet-stream", "content-length": fs.statSync(p).size, "access-control-allow-origin": "*" });
  fs.createReadStream(p).pipe(res);
});

function spyOnWorker() {
  window.__runs = [];
  const Real = window.Worker;
  window.Worker = class extends Real {
    postMessage(m, t) {
      if (m && m.type === "run") window.__runs.push({ prompt: (m.subject || "a picture") + m.suffix, keep: m.keep, seed: m.seed, sketch: Array.from(m.sketch) });
      return super.postMessage(m, t);
    }
  };
}

(async () => {
  await new Promise((r) => server.listen(PORT, r));
  const browser = await chromium.launch({ args: ["--enable-unsafe-webgpu", "--enable-features=Vulkan", "--use-angle=swiftshader", "--use-webgpu-adapter=swiftshader", "--ignore-gpu-blocklist"] });
  const page = await (await browser.newContext({ viewport: { width: 1200, height: 2600 } })).newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => { if (m.type() === "error" && !/ERR_TUNNEL|ERR_NAME_NOT_RESOLVED/.test(m.text())) errors.push(m.text()); });
  await page.addInitScript(spyOnWorker);
  const DEBUG = !!process.env.SD_DEBUG;
  if (DEBUG) {
    page.on("worker", (w) => w.on("console", (m) => { const t = m.text(); if (!/^\s*$/.test(t)) console.log("   [worker]", t.slice(0, 220)); }));
    const mem = setInterval(() => { try { const kb = require("child_process").execSync("ps -eo rss,comm | grep -i chrom | awk '{s+=$1} END {print s}'").toString().trim(); console.log("   [mem] chromium rss", (kb / 1048576).toFixed(2), "GB"); } catch (e) { /* ignore */ } }, 5000);
    mem.unref();
  }
  await page.goto(`http://localhost:${PORT}/pix2pix/anything.html?modelBase=http://localhost:${PORT}/models/&clipUrl=none${DEBUG ? "&debug=1" : ""}${process.env.SD_FORCE ? "&force=1" : ""}`);
  check("the page sees WebGPU", await page.evaluate(() => !!navigator.gpu));
  const hasF16 = await page.evaluate(async () => { const a = await navigator.gpu.requestAdapter(); return !!a && a.features.has("shader-f16"); });
  if (!hasF16 && !process.env.SD_FORCE) {
    // checked: on a WebGPU without shader-f16 (headless chromium's software one) every one of these models returns zeros
    console.log("SKIP: this browser's WebGPU has no shader-f16, so the page refuses to run (that is tested in anything.browser.test.js).");
    console.log("      Run it on a machine with a real GPU, or set SD_FORCE=1 to run anyway and see the blank result.");
    await browser.close(); server.close();
    console.log(fails ? `${fails} failed` : "all passed");
    process.exit(fails ? 1 : 0);
  }

  await page.click("#b-load");
  let lastStatus = "";
  const poll = setInterval(async () => {
    try { const s = await page.textContent("#loadStatus"); if (s && s !== lastStatus) { lastStatus = s; if (!/Downloading/.test(s)) log(s); } } catch (e) { /* page busy */ }
  }, 3000);
  await page.waitForFunction(() => ["ready", "error"].includes(document.body.dataset.state), null, { timeout: 25 * 60 * 1000 });
  clearInterval(poll);
  const state = await page.evaluate(() => document.body.dataset.state);
  check("the AI loads on WebGPU in the real worker", state === "ready", state === "ready" ? "" : await page.textContent("#status"));
  log("loaded; status:", await page.textContent("#status"));
  if (state !== "ready") { await browser.close(); server.close(); process.exit(1); }

  await page.uncheck("#auto");   // live mode off: this test makes exactly one picture
  // draw something small and run it
  const box = await page.locator("#sketch").boundingBox();
  const at = (fx, fy) => [box.x + box.width * fx, box.y + box.height * fy];
  await page.mouse.move(...at(0.3, 0.6)); await page.mouse.down();
  for (let i = 0; i <= 20; i++) { const a = (i / 20) * Math.PI * 2; await page.mouse.move(...at(0.5 + 0.18 * Math.cos(a), 0.5 + 0.18 * Math.sin(a))); }
  await page.mouse.up();
  await page.fill("#prompt", "a cartoon moon");
  await page.selectOption("#freedom", KEEP);
  await page.click("#b-gen");
  log("generating (software WebGPU is slow)...");
  await page.waitForFunction(() => (+document.body.dataset.runs || 0) >= 1 || document.body.dataset.state === "error" || /Something went wrong/.test(document.getElementById("status").textContent), null, { timeout: 60 * 60 * 1000 });
  check("a picture came back from WebGPU", (await page.evaluate(() => +document.body.dataset.runs || 0)) === 1, await page.textContent("#status"));
  log("status:", await page.textContent("#status"));
  await page.screenshot({ path: path.join(OUT, "webgpu.png"), fullPage: true });

  const gpuPixels = await page.evaluate(() => Array.from(document.getElementById("result").getContext("2d").getImageData(0, 0, 512, 512).data));
  const run = await page.evaluate(() => window.__runs[0]);
  const mean = gpuPixels.reduce((s, v, i) => s + (i % 4 === 3 ? 0 : v), 0) / (3 * 512 * 512);
  check("the WebGPU picture is not blank", mean > 5 && mean < 250, "mean brightness " + mean.toFixed(0));
  check("no console errors or exceptions", errors.length === 0, errors.slice(0, 3).join(" | "));
  await browser.close();
  server.close();

  // the same inputs on the CPU, in node
  if (!ORT_NODE) { console.log("   (set ORT_NODE to also compare against the CPU result)"); console.log(fails ? `${fails} failed` : "all passed"); process.exit(fails ? 1 : 0); }
  const ort = require(ORT_NODE);
  const { ClipTokenizer } = await import("../js/clip.mjs");
  const { encodePrompt, img2img } = await import("../js/sd-pipeline.mjs");
  const open = (n) => ort.InferenceSession.create(path.join(SD_DIR, n, "model.onnx"), { executionProviders: ["cpu"], logSeverityLevel: 3, graphOptimizationLevel: "basic" });
  const tok = new ClipTokenizer(JSON.parse(fs.readFileSync(path.join(ROOT, "pix2pix/sd/tokenizer/vocab.json"))), fs.readFileSync(path.join(ROOT, "pix2pix/sd/tokenizer/merges.txt"), "utf8"));
  const sessions = { vaeEncoder: await open("vae_encoder"), unet: await open("unet"), vaeDecoder: await open("vae_decoder") };
  const emb = await encodePrompt(ort, await open("text_encoder"), tok.encode(run.prompt));
  log("running the same inputs on the CPU...");
  const cpu = await img2img({ ort, sessions, sketch: Float32Array.from(run.sketch), emb, keep: run.keep, seed: run.seed });
  let diff = 0, big = 0;
  for (let i = 0; i < cpu.rgba.length; i++) { if (i % 4 === 3) continue; const d = Math.abs(cpu.rgba[i] - gpuPixels[i]); diff += d; if (d > 40) big++; }
  diff /= 3 * 512 * 512;
  log("mean abs difference WebGPU vs CPU:", diff.toFixed(2), "of 255; pixels off by more than 40:", big);
  check("WebGPU picture matches the CPU picture", diff < 6, diff.toFixed(2) + " / 255");
  console.log("\nscreenshot in " + OUT);
  console.log(fails ? `${fails} failed` : "all passed");
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); server.close(); process.exit(1); });
