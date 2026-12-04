import { sketchToTensor, tensorToRGBA, inkCoverage, sobelEdges } from "./imageops.mjs";

const $ = (id) => document.getElementById(id);
const sketch = $("sketch"), result = $("result");
const sctx = sketch.getContext("2d", { willReadFrequently: true });
const rctx = result.getContext("2d");

const state = {
  models: [],
  model: null,
  size: 256,
  tool: "pen",
  brush: 4,
  noise: 0.5,
  seed: (Math.random() * 2 ** 32) >>> 0,
  live: true,
  ready: false,
  busy: false,
  dirty: false,
  reqId: 0,
  runs: 0,
};
const undoStack = [], redoStack = [];
const UNDO_LIMIT = 40;

/* ---------- status helpers ---------- */
function say(text, isError) {
  const el = $("status");
  el.textContent = text;
  el.classList.toggle("err", !!isError);
}
function setState(s) { document.body.dataset.state = s; }

/* ---------- worker ---------- */
const worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });

worker.onmessage = (e) => {
  const m = e.data;
  if (m.type === "ready") {
    state.ready = true;
    document.body.dataset.engine = m.ep;
    $("backend").textContent = m.ep === "webgpu" ? "Running on: graphics card" : "Running on: processor";
    setState("ready");
    say("Ready. Draw something.");
    request();
  } else if (m.type === "result") {
    state.busy = false;
    $("busy").hidden = true;
    if (m.id === state.reqId) {
      const px = tensorToRGBA(m.output, state.size, state.size);
      rctx.putImageData(new ImageData(px, state.size, state.size), 0, 0);
      state.runs++;
      document.body.dataset.runs = String(state.runs);
      say(`Done in ${Math.round(m.ms)} ms.`);
    }
    if (state.dirty) request();
  } else if (m.type === "error") {
    state.busy = false;
    $("busy").hidden = true;
    setState("error");
    say("Something went wrong: " + m.message, true);
  }
};
worker.onerror = (e) => { setState("error"); say("Could not start the worker: " + (e.message || "unknown error"), true); };

/* ---------- generation loop: always the latest sketch, never a queue ---------- */
function request() {
  if (!state.ready || !state.model) return;
  if (state.busy) { state.dirty = true; return; }
  state.dirty = false;
  const n = state.size;
  const img = sctx.getImageData(0, 0, n, n);
  if (inkCoverage(img.data, n, n) === 0) {
    // blank page, nothing to generate
    rctx.fillStyle = "#fff";
    rctx.fillRect(0, 0, n, n);
    say("Draw something on the left.");
    return;
  }
  const input = sketchToTensor(img.data, n, n, state.seed, state.noise);
  state.busy = true;
  state.reqId++;
  $("busy").hidden = false;
  worker.postMessage({ type: "run", id: state.reqId, input, w: n, h: n }, [input.buffer]);
}

/* ---------- models ---------- */
function loadModel(model) {
  state.model = model;
  state.ready = false;
  setState("loading");
  const size = model.sizes && model.sizes[0] ? model.sizes[0] : 256;
  if (size !== state.size) resizeCanvases(size);
  const banner = $("banner");
  banner.hidden = model.trained !== false;
  if (model.trained === false) banner.textContent = model.description;
  say(`Loading ${model.name}...`);
  $("backend").textContent = "loading";
  const url = new URL("../models/" + model.file, import.meta.url).href;
  worker.postMessage({ type: "load", url, prefer: $("engine").value });
}

function resizeCanvases(size) {
  state.size = size;
  for (const c of [sketch, result]) { c.width = size; c.height = size; }
  sctx.fillStyle = "#fff"; sctx.fillRect(0, 0, size, size);
  rctx.fillStyle = "#fff"; rctx.fillRect(0, 0, size, size);
  undoStack.length = 0; redoStack.length = 0;
  syncUndoButtons();
}

/* ---------- drawing ---------- */
let drawing = false, last = null;

function pos(ev) {
  const r = sketch.getBoundingClientRect();
  return { x: ((ev.clientX - r.left) / r.width) * state.size, y: ((ev.clientY - r.top) / r.height) * state.size };
}
function snapshot() {
  undoStack.push(sctx.getImageData(0, 0, state.size, state.size));
  if (undoStack.length > UNDO_LIMIT) undoStack.shift();
  redoStack.length = 0;
  syncUndoButtons();
}
function syncUndoButtons() {
  $("b-undo").disabled = undoStack.length === 0;
  $("b-redo").disabled = redoStack.length === 0;
}
function stroke(a, b) {
  sctx.strokeStyle = state.tool === "pen" ? "#000" : "#fff";
  sctx.fillStyle = sctx.strokeStyle;
  sctx.lineWidth = state.tool === "pen" ? state.brush : state.brush * 3;
  sctx.lineCap = sctx.lineJoin = "round";
  sctx.beginPath();
  sctx.moveTo(a.x, a.y);
  sctx.lineTo(b.x + 0.01, b.y + 0.01);   // a zero-length segment draws nothing; this makes a tap leave a dot
  sctx.stroke();
}

sketch.addEventListener("pointerdown", (ev) => {
  if (ev.button !== 0 && ev.pointerType === "mouse") return;
  sketch.setPointerCapture(ev.pointerId);
  snapshot();
  drawing = true;
  last = pos(ev);
  stroke(last, last);
  if (state.live) request();
});
sketch.addEventListener("pointermove", (ev) => {
  if (!drawing) return;
  const events = ev.getCoalescedEvents ? ev.getCoalescedEvents() : [ev];
  for (const e of events.length ? events : [ev]) {
    const p = pos(e);
    stroke(last, p);
    last = p;
  }
  if (state.live) request();
});
function endStroke() {
  if (!drawing) return;
  drawing = false;
  request();   // always settle on the finished drawing, live or not
}
sketch.addEventListener("pointerup", endStroke);
sketch.addEventListener("pointercancel", endStroke);

function restore(from, to) {
  if (!from.length) return;
  to.push(sctx.getImageData(0, 0, state.size, state.size));
  sctx.putImageData(from.pop(), 0, 0);
  syncUndoButtons();
  request();
}

/* ---------- controls ---------- */
function setTool(t) {
  state.tool = t;
  for (const [id, name] of [["t-pen", "pen"], ["t-eraser", "eraser"]]) {
    $(id).classList.toggle("btn-dark", name === t);
    $(id).classList.toggle("btn-outline-dark", name !== t);
    $(id).setAttribute("aria-pressed", String(name === t));
  }
}
$("t-pen").onclick = () => setTool("pen");
$("t-eraser").onclick = () => setTool("eraser");
$("b-undo").onclick = () => restore(undoStack, redoStack);
$("b-redo").onclick = () => restore(redoStack, undoStack);
$("b-clear").onclick = () => {
  snapshot();
  sctx.fillStyle = "#fff";
  sctx.fillRect(0, 0, state.size, state.size);
  request();
};
$("b-vary").onclick = () => { state.seed = (Math.random() * 2 ** 32) >>> 0; request(); };
$("b-gen").onclick = () => request();
$("b-save").onclick = () => {
  result.toBlob((blob) => {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "pix2pix-result.png";
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }, "image/png");
};
$("size").oninput = (e) => { state.brush = +e.target.value; $("sizeOut").textContent = e.target.value; };
$("noise").oninput = (e) => { state.noise = +e.target.value; $("noiseOut").textContent = (+e.target.value).toFixed(2); request(); };
$("live").onchange = (e) => { state.live = e.target.checked; $("b-gen").hidden = state.live; };
$("model").onchange = (e) => loadModel(state.models[+e.target.value]);
$("engine").onchange = () => state.model && loadModel(state.model);

$("photo").onchange = async (e) => {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  try {
    const bmp = await createImageBitmap(file);
    const n = state.size;
    const tmp = document.createElement("canvas");
    tmp.width = tmp.height = n;
    const t = tmp.getContext("2d", { willReadFrequently: true });
    t.fillStyle = "#fff"; t.fillRect(0, 0, n, n);
    const s = Math.max(n / bmp.width, n / bmp.height);   // cover-fit, centred
    t.drawImage(bmp, (n - bmp.width * s) / 2, (n - bmp.height * s) / 2, bmp.width * s, bmp.height * s);
    const src = t.getImageData(0, 0, n, n);
    snapshot();
    sctx.putImageData(new ImageData(sobelEdges(src.data, n, n, +$("edges").value), n, n), 0, 0);
    request();
    say("Made a sketch from your photo. You can erase or add lines.");
  } catch (err) {
    say("Could not read that image: " + err.message, true);
  }
  e.target.value = "";
};

window.addEventListener("keydown", (ev) => {
  if (/INPUT|SELECT|TEXTAREA/.test(ev.target.tagName) && ev.target.type !== "range" && ev.target.type !== "checkbox") return;
  const k = ev.key.toLowerCase();
  if ((ev.ctrlKey || ev.metaKey) && k === "z") { ev.preventDefault(); (ev.shiftKey ? $("b-redo") : $("b-undo")).click(); }
  else if (!ev.ctrlKey && !ev.metaKey && !ev.altKey) {
    if (k === "p") setTool("pen");
    else if (k === "e") setTool("eraser");
    else if (k === "v") $("b-vary").click();
  }
});

/* ---------- boot ---------- */
(async function boot() {
  setState("loading");
  resizeCanvases(state.size);
  $("b-gen").hidden = state.live;
  try {
    const res = await fetch("models/models.json");
    if (!res.ok) throw new Error("models/models.json: " + res.status);
    state.models = (await res.json()).models || [];
    if (!state.models.length) throw new Error("models/models.json lists no models");
    // prefer a trained model over the stand-in
    state.models.sort((a, b) => (b.trained !== false) - (a.trained !== false));
    const sel = $("model");
    state.models.forEach((m, i) => sel.add(new Option(m.name, String(i))));
    loadModel(state.models[0]);
  } catch (err) {
    setState("error");
    say("Could not start: " + err.message, true);
  }
})();
