/* Runs the generator off the main thread so drawing never stalls.
 *
 *   -> { type: "load", url, prefer: "auto" | "webgpu" | "wasm" }
 *   <- { type: "ready", ep, inputName, outputName }  |  { type: "error", message }
 *   -> { type: "run", id, input: Float32Array, w, h }
 *   <- { type: "result", id, output: Float32Array, ms }  |  { type: "error", id, message }
 */
import * as ort from "../vendor/ort/ort.webgpu.min.mjs";

const HERE = new URL(".", import.meta.url);
ort.env.wasm.wasmPaths = {
  mjs: new URL("../vendor/ort/ort-wasm-simd-threaded.jsep.mjs", HERE).href,
  // the same 23 MB runtime the DJ page already ships; not duplicated here
  wasm: new URL("../../dj/vendor/separator/ort/ort-wasm-simd-threaded.jsep.wasm", HERE).href,
};
ort.env.wasm.numThreads = 1;   // threads need cross-origin isolation, which a plain static host does not give
ort.env.wasm.proxy = false;    // we are already in a worker
ort.env.logLevel = "error";    // ORT reports harmless hardware-probe warnings through console.error

let session = null;

async function load(url, prefer) {
  session = null;
  const res = await fetch(url);
  if (!res.ok) throw new Error("model fetch failed: " + res.status + " " + url);
  const bytes = new Uint8Array(await res.arrayBuffer());
  const order = prefer === "wasm" ? ["wasm"] : prefer === "webgpu" ? ["webgpu"] : ["webgpu", "wasm"];
  let lastErr = null;
  for (const ep of order) {
    if (ep === "webgpu" && !(self.navigator && self.navigator.gpu)) { lastErr = new Error("WebGPU is not available here"); continue; }
    try {
      session = await ort.InferenceSession.create(bytes, { executionProviders: [ep], graphOptimizationLevel: "all" });
      return { ep, inputName: session.inputNames[0], outputName: session.outputNames[0] };
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error("no execution provider worked");
}

self.onmessage = async (e) => {
  const m = e.data;
  try {
    if (m.type === "load") {
      const info = await load(m.url, m.prefer);
      self.postMessage({ type: "ready", ...info });
    } else if (m.type === "run") {
      if (!session) throw new Error("no model loaded");
      const t0 = performance.now();
      const feeds = { [session.inputNames[0]]: new ort.Tensor("float32", m.input, [1, 4, m.h, m.w]) };
      const out = await session.run(feeds);
      const tensor = out[session.outputNames[0]];
      const data = await tensor.getData();
      const copy = new Float32Array(data);   // detach from the runtime's buffer
      self.postMessage({ type: "result", id: m.id, output: copy, ms: performance.now() - t0 }, [copy.buffer]);
    }
  } catch (err) {
    self.postMessage({ type: "error", id: m.id, message: String((err && err.message) || err) });
  }
};
