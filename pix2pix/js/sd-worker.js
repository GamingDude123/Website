/* Runs SD-Turbo on the graphics card, off the main thread.
 *
 *   -> { type: "load", base, namerUrl, debug, force }       base = folder holding text_encoder/, unet/, ...; namerUrl = CLIP vision model (optional);
 *                                                           debug = verbose logs; force = skip the shader-f16 check
 *   <- { type: "progress", file, got, total } ...  { type: "phase", text }
 *   <- { type: "ready", f16, namer }  |  { type: "error", message, code }
 *   -> { type: "run", id, subject, suffix, sketch: Float32Array(3*512*512), keep, seed }
 *                                                           subject = what the person typed ("" = work it out from the drawing); suffix = the style words
 *   <- { type: "named", id, guess }                        (only when nothing was typed and the drawing was named)
 *   <- { type: "step", id, k, n }  ...  { type: "result", id, rgba: Uint8ClampedArray, ms, guess: { name, phrase, p } | null }
 */
import * as ort from "../vendor/ort/ort.all.min.mjs";
import { ClipTokenizer } from "./clip.mjs";
import { fetchCached } from "./modelcache.mjs";
import { encodePrompt, img2img } from "./sd-pipeline.mjs";
import { Namer, decodeHead } from "./namer.mjs";

const HERE = new URL(".", import.meta.url);
ort.env.wasm.wasmPaths = {
  mjs: new URL("../vendor/ort/ort-wasm-simd-threaded.jsep.mjs", HERE).href,
  wasm: new URL("../../dj/vendor/separator/ort/ort-wasm-simd-threaded.jsep.wasm", HERE).href,
};
ort.env.wasm.numThreads = 1;
ort.env.wasm.proxy = false;
ort.env.logLevel = "error";

const CACHE = "pix2pix-sd-turbo-v1";
// fixed shapes let the graphics card plan memory ahead of time
const SHAPES = {
  text_encoder: { batch_size: 1, sequence_length: 77 },
  vae_encoder: { batch_size: 1, num_channels: 3, height: 512, width: 512, num_channels_latent: 4, height_latent: 64, width_latent: 64 },
  // `steps` (the timestep vector) must stay free: fixing all five UNet dimensions made onnxruntime-web 1.23 abort while loading it
  unet: { batch_size: 1, num_channels: 4, height: 64, width: 64, sequence_length: 77 },
  vae_decoder: { batch_size: 1, num_channels_latent: 4, height_latent: 64, width_latent: 64, num_channels: 3, height: 512, width: 512 },
};
// The biggest model goes first, so if this device cannot hold it the error shows up straight away, before any waiting.
const ORDER = ["unet", "text_encoder", "vae_encoder", "vae_decoder"];

let sessions = null, tokenizer = null, namer = null;
const embCache = new Map();
const post = (m, transfer) => self.postMessage(m, transfer || []);

async function makeSession(bytes, shapes) {
  // Most memory-friendly settings first; if the runtime refuses the model, fall back to plainer ones.
  const attempts = [
    { level: "all", lean: true },
    { level: "basic", lean: true },
    { level: "basic", lean: false },
  ];
  const errors = [];
  for (const a of attempts) {
    try {
      const opts = {
        executionProviders: [{ name: "webgpu", preferredLayout: "NHWC" }],
        graphOptimizationLevel: a.level,
        logSeverityLevel: 3,
        freeDimensionOverrides: shapes,
      };
      if (a.lean) {
        opts.enableMemPattern = false;
        opts.enableCpuMemArena = false;
        opts.extra = { session: { disable_prepacking: "1", use_device_allocator_for_initializers: "1", use_ort_model_bytes_directly: "1", use_ort_model_bytes_for_initializers: "1" } };
      }
      return await ort.InferenceSession.create(bytes, opts);
    } catch (err) {
      errors.push(`[${a.level}${a.lean ? ", lean" : ""}] ${(err && err.message) || err}`);
    }
  }
  throw new Error(errors.join(" | "));
}

async function loadNamer(url) {
  // Optional: if it fails, pictures still work, the person just has to type what they drew.
  try {
    const head = decodeHead(await (await fetch(new URL("../sd/namer.json", HERE))).json());
    const bytes = await fetchCached(url, CACHE, (got, total) => post({ type: "progress", file: "clip", got, total }));
    post({ type: "phase", text: "Starting the drawing namer..." });
    // 8-bit weights: the plain processor runs these, and it keeps the graphics card free for the picture
    const session = await ort.InferenceSession.create(bytes, { executionProviders: ["wasm"], graphOptimizationLevel: "all", logSeverityLevel: 3 });
    return new Namer(ort, session, head);
  } catch (err) {
    console.error("namer failed to load:", err);
    return null;
  }
}

async function load(base, namerUrl, debug, force) {
  if (debug) { ort.env.logLevel = "verbose"; ort.env.debug = true; }
  if (!self.navigator || !self.navigator.gpu) throw Object.assign(new Error("This browser has no WebGPU."), { code: "no-webgpu" });
  const adapter = await self.navigator.gpu.requestAdapter();
  if (!adapter) throw Object.assign(new Error("No usable graphics card was found for WebGPU."), { code: "no-adapter" });
  const f16 = adapter.features.has("shader-f16");
  // These models store their weights in 16-bit floats. Without shader-f16 the graphics card returns all zeros (checked in a
  // software WebGPU: every model gave a blank result), so refuse now instead of after a 2.6 GB download. ?force overrides.
  if (!f16 && !force) throw Object.assign(new Error("This graphics card has no 16-bit shader support (shader-f16)."), { code: "no-f16" });

  const vocab = await (await fetch(new URL("../sd/tokenizer/vocab.json", HERE))).json();
  const merges = await (await fetch(new URL("../sd/tokenizer/merges.txt", HERE))).text();
  tokenizer = new ClipTokenizer(vocab, merges);

  const out = {};
  for (const name of ORDER) {
    const url = base + name + "/model.onnx";
    const bytes = await fetchCached(url, CACHE, (got, total) => post({ type: "progress", file: name, got, total }));
    post({ type: "phase", text: `Starting ${name.replace("_", " ")} on the graphics card...` });
    out[name] = await makeSession(bytes, SHAPES[name]);
  }
  sessions = { textEncoder: out.text_encoder, vaeEncoder: out.vae_encoder, unet: out.unet, vaeDecoder: out.vae_decoder };
  namer = namerUrl ? await loadNamer(namerUrl) : null;
  return { f16, namer: !!namer };
}

async function run(m) {
  const t0 = performance.now();
  // nothing typed: name the drawing; if that is not possible or not certain, a plain "a picture"
  const guess = m.subject ? null : namer ? await namer.guess(m.sketch) : null;
  if (guess) post({ type: "named", id: m.id, guess: { name: guess.name, phrase: guess.phrase, p: guess.p } });   // show it while the picture is being made
  const prompt = (m.subject || (guess && guess.phrase) || "a picture") + m.suffix;
  let emb = embCache.get(prompt);
  if (!emb) {
    emb = await encodePrompt(ort, sessions.textEncoder, tokenizer.encode(prompt));
    if (embCache.size > 8) embCache.clear();
    embCache.set(prompt, emb);
  }
  const res = await img2img({
    ort, sessions, sketch: m.sketch, emb, keep: m.keep, seed: m.seed,
    onStep: (k, n) => post({ type: "step", id: m.id, k, n }),
  });
  const c = res.chw;
  let flat = true;
  for (let i = 1; i < c.length; i++) if (c[i] !== c[0]) { flat = false; break; }
  if (flat) throw Object.assign(new Error("The AI returned a blank picture. This graphics card probably can't run it properly."), { code: "blank" });
  post({ type: "result", id: m.id, rgba: res.rgba, ms: performance.now() - t0, guess: guess && { name: guess.name, phrase: guess.phrase, p: guess.p } }, [res.rgba.buffer]);
}

self.onmessage = async (e) => {
  const m = e.data;
  try {
    if (m.type === "load") post({ type: "ready", ...(await load(m.base, m.namerUrl, m.debug, m.force)) });
    else if (m.type === "run") await run(m);
  } catch (err) {
    post({ type: "error", id: m.id, code: err && err.code, message: String((err && err.message) || err) });
  }
};
