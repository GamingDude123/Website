/* The JS pipeline against the Python (diffusers) reference, on the real SD-Turbo models, on the CPU.
 * Optional: needs the model files, reference outputs and onnxruntime-node.
 *
 *   SD_DIR=path/with/{text_encoder,vae_encoder,unet,vae_decoder}/model.onnx \
 *   SD_FIXTURES=path/to/reference/outputs  ORT_NODE=path/to/node_modules/onnxruntime-node \
 *   node pix2pix/test/sd.pipeline.test.mjs
 *
 * The reference outputs come from tools/sd_reference.py.
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { ClipTokenizer } from "../js/clip.mjs";
import { SIZE, encodePrompt, img2img } from "../js/sd-pipeline.mjs";

const { SD_DIR, SD_FIXTURES, ORT_NODE } = process.env;
if (!SD_DIR || !SD_FIXTURES) { console.log("SKIP: set SD_DIR and SD_FIXTURES (see the header of this file)"); process.exit(0); }
const ort = createRequire(import.meta.url)(ORT_NODE || "onnxruntime-node");

let fails = 0;
function check(name, cond, extra) {
  console.log((cond ? "PASS " : "FAIL ") + name + (extra !== undefined ? "  " + extra : ""));
  if (!cond) fails++;
}
const f32 = (f) => { const b = fs.readFileSync(path.join(SD_FIXTURES, f)); return new Float32Array(b.buffer, b.byteOffset, b.length / 4); };
const maxDiff = (a, b) => { let m = 0; for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i] - b[i])); return m; };
const meanDiff = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]); return s / a.length; };
// onnxruntime-node 1.23 cannot load this UNet at the default optimization level (a bug in its graph fusion), so use "basic"
const LEVEL = process.env.ORT_LEVEL || "basic";
const open = (n) => ort.InferenceSession.create(path.join(SD_DIR, n, "model.onnx"), { executionProviders: ["cpu"], logSeverityLevel: 3, graphOptimizationLevel: LEVEL });

const here = new URL(".", import.meta.url);
const tok = new ClipTokenizer(JSON.parse(fs.readFileSync(new URL("../sd/tokenizer/vocab.json", here))), fs.readFileSync(new URL("../sd/tokenizer/merges.txt", here), "utf8"));
const sessions = { vaeEncoder: await open("vae_encoder"), unet: await open("unet"), vaeDecoder: await open("vae_decoder") };
const te = await open("text_encoder");

const emb = await encodePrompt(ort, te, tok.encode("a cartoon cat, flat colors, bold outline"));
// the model computes in half precision inside, and this runtime is a different version from the one that made the reference,
// so "matches" means close, not bit-identical
const range = (a) => a.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
const ed = maxDiff(emb, f32("emb.f32"));
check("text embedding matches the reference", ed / range(f32("emb.f32")) < 5e-3, `max diff ${ed.toExponential(2)} on values up to ${range(f32("emb.f32")).toFixed(1)}`);

const sketch = f32("sketch.f32");
check("sketch fixture is a 3 x 512 x 512 picture", sketch.length === 3 * SIZE * SIZE);
const t0 = Date.now();
const steps = [];
const res = await img2img({ ort, sessions, sketch, emb, keep: 3, noise: f32("noise.f32"), onStep: (k, n) => steps.push(k + "/" + n) });
console.log("   generated in " + ((Date.now() - t0) / 1000).toFixed(1) + " s, steps " + steps.join(" "));
check("progress callback fired once per step", steps.join() === "1/3,2/3,3/3");
check("final latent matches the reference", meanDiff(res.latent, f32("final_latent.f32")) < 1e-2, `mean abs diff ${meanDiff(res.latent, f32("final_latent.f32")).toExponential(2)}, max ${maxDiff(res.latent, f32("final_latent.f32")).toExponential(2)}`);
check("decoded picture matches the reference", meanDiff(res.chw, f32("out.f32")) < 5e-3, "mean abs diff " + meanDiff(res.chw, f32("out.f32")).toExponential(2));
check("picture is RGBA, opaque, full size", res.rgba.length === 4 * SIZE * SIZE && res.rgba[3] === 255);
const mean = res.rgba.reduce((s, v, i) => s + (i % 4 === 3 ? 0 : v), 0) / (3 * SIZE * SIZE);
check("picture is not blank", mean < 250 && mean > 5, "mean brightness " + mean.toFixed(0));

console.log(fails ? `\n${fails} failed` : "\nall passed");
process.exit(fails ? 1 : 0);
