import { Sketchpad } from "./sketchpad.mjs";
import { rgbaToChw, SIZE } from "./sd-pipeline.mjs";
import { isCached } from "./modelcache.mjs";

const $ = (id) => document.getElementById(id);
const DEFAULT_BASE = "https://huggingface.co/schmuell/sd-turbo-ort-web/resolve/main/";
// ?modelBase=http://localhost:8000/ lets you serve the model files yourself
const BASE = (new URLSearchParams(location.search).get("modelBase") || DEFAULT_BASE).replace(/\/?$/, "/");   // see PARAMS below for ?force and ?debug
const CACHE = "pix2pix-sd-turbo-v1";
// the CLIP model names your drawing when you have not typed what it is; ?clipUrl= to serve it yourself, ?clipUrl=none to leave it out
const CLIP_URL = new URLSearchParams(location.search).get("clipUrl") || "https://huggingface.co/Xenova/clip-vit-base-patch32/resolve/main/onnx/vision_model_quantized.onnx";
const USE_CLIP = CLIP_URL !== "none";
const FILE_SIZES = { text_encoder: 681393168, vae_encoder: 68430468, vae_decoder: 99094314, unet: 1733430199, ...(USE_CLIP ? { clip: 89117001 } : {}) };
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

const state = { ready: false, busy: false, seed: (Math.random() * 2 ** 32) >>> 0, runId: 0, got: {} };
const say = (t, err) => { $("status").textContent = t; $("status").classList.toggle("text-danger", !!err); $("status").classList.toggle("text-muted", !err); };
const result = $("result"), rctx = result.getContext("2d");
result.width = result.height = SIZE;
rctx.fillStyle = "#fff"; rctx.fillRect(0, 0, SIZE, SIZE);

const pad = new Sketchpad($("sketch"), {
  size: SIZE,
  onChange: () => { $("b-undo").disabled = !pad.undoStack.length; $("b-redo").disabled = !pad.redoStack.length; },
  onDraw: () => live(),       // while the pen moves
  onStrokeEnd: () => live(),  // and once more when it lifts, so the last bit is in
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
    const noNamer = USE_CLIP && !m.namer ? " The part that names your drawing didn't load, so type what it is for the best pictures." : "";
    say((m.f16 ? "Ready. Draw something and press Make it." : "Ready, but your graphics card doesn't support 16-bit math, so it may be slow or run out of memory. Draw something and press Make it.") + noNamer);
  } else if (m.type === "named") {
    if (m.id === state.runId && m.guess.used) $("busy").textContent = `looks like ${m.guess.phrase}...`;
  } else if (m.type === "step") {
    if (m.id === state.runId) $("busy").textContent = `step ${m.k} of ${m.n}`;
  } else if (m.type === "result") {
    if (m.id !== state.runId) return;
    rctx.putImageData(new ImageData(m.rgba, SIZE, SIZE), 0, 0);
    state.busy = false;
    state.hasResult = true;
    $("busy").hidden = true;
    document.body.dataset.runs = String((+document.body.dataset.runs || 0) + 1);
    // with no text the picture AI guesses the subject from the lines and often guesses wrong (a face became a jar), so a separate AI names the drawing
    // It only says "It looks like" when it is sure (95.6% right on test doodles); otherwise it asks, and offers its top three as buttons.
    const typed = $("prompt").value.trim(), g = m.guess;
    let tip = "";
    if (!typed) {
      tip = !g ? " It can't tell what you drew. Type a few words (like \"smiling face\") and press Enter for a much better picture."
        : g.sure ? ` It looks like ${g.phrase}. Wrong? Pick another or type a few words.`
        : g.used ? ` Maybe ${g.phrase}? Pick the right one below, or type a few words.`
        : " Not sure what this is. Pick one below, or type a few words.";
    }
    showChips(!typed && g ? g.top : null);
    say(`Done in ${(m.ms / 1000).toFixed(1)} seconds.${tip}`);
    refreshButtons();
    if (liveDirty) live();   // the drawing moved on while this one was being made
  } else if (m.type === "error") {
    liveDirty = false;   // never retry in a loop after a failure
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
  worker.postMessage({ type: "load", base: BASE, namerUrl: USE_CLIP ? CLIP_URL : null, debug: PARAMS.has("debug"), force: FORCE });
};

/* ---------- name suggestions ---------- */
function showChips(top) {
  const box = $("chips");
  box.textContent = "";
  box.hidden = !top;
  for (const t of top || []) {
    const b = document.createElement("button");
    b.type = "button"; b.className = "btn btn-sm btn-outline-secondary mr-1"; b.dataset.phrase = t.phrase;
    b.textContent = t.name.replace(/^The /, "the ");
    box.append(b);
  }
}
$("chips").onclick = (e) => {
  const b = e.target.closest("button[data-phrase]");
  if (!b) return;
  $("prompt").value = b.dataset.phrase;   // the same as typing it
  showChips(null);
  if ($("auto").checked) live(); else generate(false);
};
$("prompt").addEventListener("input", () => showChips(null));

/* ---------- generating ---------- */
// Live: the picture follows the drawing. One picture is made at a time; when it is done, if the drawing has changed
// meanwhile, the next one starts straight away from the latest drawing. So it updates as fast as the graphics card allows.
let liveDirty = false;
function live() {
  if (!$("auto").checked || !state.ready) return;
  liveDirty = true;
  if (!state.busy) generate(false);
}
function generate(newSeed) {
  if (!state.ready || state.busy) return;
  const text = $("prompt").value.trim();   // typing is optional: with nothing typed the worker names the drawing itself
  if (newSeed) state.seed = (Math.random() * 2 ** 32) >>> 0;
  const suffix = STYLES.find((s) => s[0] === $("style").value)[1];   // the worker adds it to what you typed
  liveDirty = false;
  state.busy = true;
  state.runId++;
  $("busy").hidden = false;
  $("busy").textContent = "working...";
  say("Drawing...");
  refreshButtons();
  const sketch = rgbaToChw(pad.pixels(), SIZE, SIZE);
  worker.postMessage({ type: "run", id: state.runId, subject: text, suffix, sketch, keep: +$("freedom").value, seed: state.seed }, [sketch.buffer]);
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
$("b-undo").onclick = () => { pad.undo(); live(); };
$("b-redo").onclick = () => { pad.redo(); live(); };
$("b-clear").onclick = () => { pad.clear(); live(); };
$("style").onchange = $("freedom").onchange = $("prompt").onchange = () => { if (state.hasResult) live(); };
$("auto").onchange = () => { if ($("auto").checked && state.hasResult) live(); };
$("color").oninput = (e) => { pad.color = e.target.value; setTool("pen"); };
$("size").oninput = (e) => { pad.brush = +e.target.value; $("sizeOut").textContent = e.target.value; };
$("photo").onchange = async (e) => {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  try { pad.loadImage(await createImageBitmap(file)); say("Picture loaded. You can draw on top of it."); live(); }
  catch (err) { say("Could not read that image: " + err.message, true); }
  e.target.value = "";
};

// Cmd/Ctrl+Z undoes, Cmd/Ctrl+Shift+Z (or Ctrl+Y) redoes. Left alone while typing in the text box.
window.addEventListener("keydown", (ev) => {
  if (/INPUT|SELECT|TEXTAREA/.test(ev.target.tagName) && ev.target.type !== "range" && ev.target.type !== "checkbox") return;
  if (!(ev.ctrlKey || ev.metaKey) || ev.altKey) return;
  const k = ev.key.toLowerCase();
  if (k === "z") { ev.preventDefault(); (ev.shiftKey ? $("b-redo") : $("b-undo")).click(); }
  else if (k === "y") { ev.preventDefault(); $("b-redo").click(); }
});

boot();
