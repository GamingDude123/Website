import { Sketchpad } from "./sketchpad.mjs";
import { rgbaToChw, SIZE } from "./sd-pipeline.mjs";
import { isCached } from "./modelcache.mjs";

const $ = (id) => document.getElementById(id);
const DEFAULT_BASE = "https://huggingface.co/schmuell/sd-turbo-ort-web/resolve/main/";
// ?modelBase=http://localhost:8000/ lets you serve the model files yourself
const BASE = (new URLSearchParams(location.search).get("modelBase") || DEFAULT_BASE).replace(/\/?$/, "/");   // see PARAMS below for ?force and ?debug
const CACHE = "pix2pix-sd-turbo-v1";
const FILE_SIZES = { text_encoder: 681393168, vae_encoder: 68430468, vae_decoder: 99094314, unet: 1733430199 };
const TOTAL = Object.values(FILE_SIZES).reduce((a, b) => a + b, 0);

const STYLES = [
  ["Cartoon", ", cartoon, flat colors, bold outline"],
  ["Pencil drawing", ", detailed pencil drawing, graphite shading, paper texture"],
  ["Watercolor", ", watercolor painting, soft washes, paper texture"],
  ["Oil painting", ", oil painting, thick brush strokes"],
  ["Pixel art", ", pixel art, 16-bit video game, limited palette"],
  ["Clay 3D", ", 3d render, clay, soft studio lighting"],
  ["Photo (follows the drawing loosely)", ", photograph, natural light, sharp focus"],
];
for (const [name] of STYLES) $("style").add(new Option(name, name));

const PARAMS = new URLSearchParams(location.search);
const FORCE = PARAMS.has("force");
const NOGPU_TEXT = {
  "no-webgpu": "This browser can't run it. You need a recent Chrome or Edge on a computer with a graphics card (WebGPU).",
  "no-adapter": "This browser can't run it. No graphics card was found for WebGPU. You need a recent Chrome or Edge on a computer with a graphics card.",
  "no-f16": "Your graphics card (or its driver) doesn't support 16-bit shader math, which this AI needs. Without it the picture comes out blank, so it isn't loaded. A newer computer with an up-to-date Chrome or Edge usually has it.",
};
function showNoGpu(code) {
  $("nogpu").textContent = NOGPU_TEXT[code] || NOGPU_TEXT["no-webgpu"];
  $("nogpu").hidden = false;
  $("loadBox").hidden = true;
}

const state = { ready: false, busy: false, seed: (Math.random() * 2 ** 32) >>> 0, runId: 0, autoTimer: null, got: {} };
const say = (t, err) => { $("status").textContent = t; $("status").classList.toggle("text-danger", !!err); $("status").classList.toggle("text-muted", !err); };
const result = $("result"), rctx = result.getContext("2d");
result.width = result.height = SIZE;
rctx.fillStyle = "#fff"; rctx.fillRect(0, 0, SIZE, SIZE);

const pad = new Sketchpad($("sketch"), {
  size: SIZE,
  onChange: () => { $("b-undo").disabled = !pad.undoStack.length; $("b-redo").disabled = !pad.redoStack.length; },
  onStrokeEnd: () => {
    if (!$("auto").checked || !state.ready) return;
    clearTimeout(state.autoTimer);
    state.autoTimer = setTimeout(() => generate(false), 700);   // wait for a pause in drawing
  },
});
pad.onChange();

/* ---------- worker ---------- */
const worker = new Worker(new URL("./sd-worker.js", import.meta.url), { type: "module" });

function setReady(r) {
  state.ready = r;
  refreshButtons();
}
function refreshButtons() {
  const canGo = state.ready && !state.busy;
  $("b-gen").disabled = !canGo;
  $("b-again").disabled = !canGo || !state.hasResult;
  $("b-save").disabled = !state.hasResult;
}

worker.onmessage = (e) => {
  const m = e.data;
  if (m.type === "progress") {
    state.got[m.file] = m.got;
    const sum = Object.values(state.got).reduce((a, b) => a + b, 0);
    const pct = Math.min(100, Math.round((sum / TOTAL) * 100));
    $("prog").style.width = pct + "%";
    $("loadStatus").textContent = `Downloading... ${pct}% (${(sum / 1e9).toFixed(2)} of ${(TOTAL / 1e9).toFixed(1)} GB)`;
  } else if (m.type === "phase") {
    $("loadStatus").textContent = m.text;
  } else if (m.type === "ready") {
    $("progWrap").hidden = true;
    $("loadBox").hidden = true;
    document.body.dataset.state = "ready";
    setReady(true);
    say(m.f16 ? "Ready. Draw something, say what it is, then press Make it." : "Ready, but your graphics card doesn't support 16-bit math, so it may be slow or run out of memory. Draw something, say what it is, then press Make it.");
  } else if (m.type === "step") {
    if (m.id === state.runId) $("busy").textContent = `step ${m.k} of ${m.n}`;
  } else if (m.type === "result") {
    if (m.id !== state.runId) return;
    rctx.putImageData(new ImageData(m.rgba, SIZE, SIZE), 0, 0);
    state.busy = false;
    state.hasResult = true;
    $("busy").hidden = true;
    document.body.dataset.runs = String((+document.body.dataset.runs || 0) + 1);
    say(`Done in ${(m.ms / 1000).toFixed(1)} seconds.`);
    refreshButtons();
  } else if (m.type === "error") {
    state.busy = false;
    $("busy").hidden = true;
    if (m.code in NOGPU_TEXT) { document.body.dataset.state = "error"; showNoGpu(m.code); say(NOGPU_TEXT[m.code], true); }
    else if (state.ready) { say("Something went wrong: " + m.message, true); }   // a failed picture, the AI itself is still loaded
    else { document.body.dataset.state = "error"; $("b-load").disabled = false; $("progWrap").hidden = true; $("loadStatus").textContent = ""; say("Something went wrong: " + m.message, true); }
    refreshButtons();
  }
};
worker.onerror = (e) => say("Could not start: " + (e.message || "unknown error"), true);

/* ---------- loading ---------- */
async function boot() {
  if (!navigator.gpu) { showNoGpu("no-webgpu"); say(NOGPU_TEXT["no-webgpu"], true); return; }
  // look before offering a 2.6 GB download
  if (navigator.gpu.requestAdapter) {
    let adapter = null;
    try { adapter = await navigator.gpu.requestAdapter(); } catch (err) { /* treated as no adapter */ }
    if (!adapter) { showNoGpu("no-adapter"); say(NOGPU_TEXT["no-adapter"], true); return; }
    if (!adapter.features.has("shader-f16") && !FORCE) { showNoGpu("no-f16"); say(NOGPU_TEXT["no-f16"], true); return; }
  }
  const cached = await isCached(BASE + "unet/model.onnx", CACHE);
  $("b-load").textContent = cached ? "Start the AI (already downloaded)" : "Download and start the AI (2.6 GB, one time)";
}
$("b-load").onclick = () => {
  $("b-load").disabled = true;
  $("progWrap").hidden = false;
  say("Loading the AI. Keep this tab open.");
  worker.postMessage({ type: "load", base: BASE, debug: PARAMS.has("debug"), force: FORCE });
};

/* ---------- generating ---------- */
function generate(newSeed) {
  if (!state.ready || state.busy) return;
  const text = $("prompt").value.trim();
  if (!text) { say("Type what you drew first (for example: a cat wearing a space helmet).", true); $("prompt").focus(); return; }
  if (newSeed) state.seed = (Math.random() * 2 ** 32) >>> 0;
  const suffix = STYLES.find((s) => s[0] === $("style").value)[1];
  state.busy = true;
  state.runId++;
  $("busy").hidden = false;
  $("busy").textContent = "working...";
  say("Drawing...");
  refreshButtons();
  const sketch = rgbaToChw(pad.pixels(), SIZE, SIZE);
  worker.postMessage({ type: "run", id: state.runId, prompt: text + suffix, sketch, keep: +$("freedom").value, seed: state.seed }, [sketch.buffer]);
}
$("b-gen").onclick = () => generate(false);
$("b-again").onclick = () => generate(true);
$("prompt").addEventListener("keydown", (e) => { if (e.key === "Enter") generate(false); });
$("b-save").onclick = () => {
  result.toBlob((blob) => {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "pix2pix-ai.png";
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }, "image/png");
};

/* ---------- drawing controls ---------- */
function setTool(t) {
  pad.tool = t;
  for (const [id, name] of [["t-pen", "pen"], ["t-eraser", "eraser"]]) {
    $(id).classList.toggle("btn-dark", name === t);
    $(id).classList.toggle("btn-outline-dark", name !== t);
    $(id).setAttribute("aria-pressed", String(name === t));
  }
}
$("t-pen").onclick = () => setTool("pen");
$("t-eraser").onclick = () => setTool("eraser");
$("b-undo").onclick = () => pad.undo();
$("b-redo").onclick = () => pad.redo();
$("b-clear").onclick = () => pad.clear();
$("color").oninput = (e) => { pad.color = e.target.value; setTool("pen"); };
$("size").oninput = (e) => { pad.brush = +e.target.value; $("sizeOut").textContent = e.target.value; };
$("photo").onchange = async (e) => {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  try { pad.loadImage(await createImageBitmap(file)); say("Picture loaded. You can draw on top of it."); }
  catch (err) { say("Could not read that image: " + err.message, true); }
  e.target.value = "";
};

boot();
