/* Sketch + prompt -> picture with SD-Turbo, as plain functions over onnxruntime sessions.
 * No DOM and no worker here, so node can run the same code against onnxruntime-node and compare it with
 * the Python reference (test/sd.pipeline.test.mjs).
 *
 * Image-to-image: the sketch is encoded into the model's latent space, noise is added to it, and a few
 * denoising steps (guided by the prompt) pull it into a picture. Fewer steps = stays closer to the sketch.
 */
import { mulberry32, gaussian, tensorToRGBA } from "./imageops.mjs";
import { floatToHalf, halfToFloat } from "./fp16.mjs";

export const SIZE = 512;          // picture size in pixels; SD-Turbo is trained for this
export const LAT = SIZE / 8;      // latent grid, 64 x 64
export const LAT_CH = 4;
export const SCALE = 0.18215;     // VAE latent scaling
export const TRAIN_STEPS = 1000;
export const STEPS = 4;           // SD-Turbo is built for 1 to 4 steps
export const SEQ = 77;            // prompt length in tokens
export const DIM = 1024;          // text embedding width

/** Noise level (sigma) for each of the 1000 training timesteps (scaled-linear betas, as the model was trained). */
export function sigmaTable() {
  const a = Math.sqrt(0.00085), b = Math.sqrt(0.012);
  const sig = new Float64Array(TRAIN_STEPS);
  let cum = 1;
  for (let i = 0; i < TRAIN_STEPS; i++) {
    const beta = (a + ((b - a) * i) / (TRAIN_STEPS - 1)) ** 2;
    cum *= 1 - beta;
    sig[i] = Math.sqrt((1 - cum) / cum);
  }
  return sig;
}

/**
 * The last `keep` of `total` evenly spaced timesteps ("trailing" spacing: 999, 749, 499, 249 for 4).
 * keep = 2 starts from timestep 499 and stays close to the sketch; keep = 3 starts from 749 and goes further.
 */
export function makeSchedule(keep, total = STEPS) {
  if (!(keep >= 1 && keep <= total)) throw new Error(`keep must be 1..${total}`);
  const table = sigmaTable();
  const all = [];
  for (let i = 0; i < total; i++) all.push(Math.round(TRAIN_STEPS - (i * TRAIN_STEPS) / total) - 1);
  const timesteps = all.slice(total - keep);
  const sigmas = timesteps.map((t) => table[t]);
  sigmas.push(0);
  return { timesteps, sigmas };
}

/** Seeded standard-normal noise for the latent grid. */
export function noiseFor(seed) {
  const rng = mulberry32(seed);
  const n = new Float32Array(LAT_CH * LAT * LAT);
  for (let i = 0; i < n.length; i++) n[i] = gaussian(rng);
  return n;
}

/** Canvas pixels -> [3, H, W] floats in [-1, 1], with transparency composited onto white paper. */
export function rgbaToChw(rgba, w, h) {
  const n = w * h, out = new Float32Array(3 * n);
  for (let i = 0; i < n; i++) {
    const a = rgba[i * 4 + 3] / 255;
    for (let c = 0; c < 3; c++) out[c * n + i] = (rgba[i * 4 + c] * a + 255 * (1 - a)) / 127.5 - 1;
  }
  return out;
}

const readTensor = async (t) => (t.getData ? await t.getData() : t.data);
const toF32 = (d) => {
  if (d instanceof Float32Array) return d;
  if (d && d.constructor && d.constructor.name === "Float16Array") return Float32Array.from(d);
  return halfToFloat(d);
};

/** Prompt ids (Int32Array, 77) -> text embedding (Float32Array, 77 * 1024). */
export async function encodePrompt(ort, session, ids) {
  const out = await session.run({ input_ids: new ort.Tensor("int32", ids, [1, SEQ]) });
  return new Float32Array(await readTensor(out.last_hidden_state));
}

/** Picture ([3, 512, 512] floats) -> scaled latent (Float32Array, 4 * 64 * 64). */
export async function encodeImage(ort, session, chw) {
  const out = await session.run({ sample: new ort.Tensor("float16", floatToHalf(chw), [1, 3, SIZE, SIZE]) });
  const lat = toF32(await readTensor(out.latent_sample));
  const r = new Float32Array(lat.length);
  for (let i = 0; i < r.length; i++) r[i] = lat[i] * SCALE;
  return r;
}

/** Add noise, then run the denoising steps. Euler discrete scheduler, epsilon prediction, no guidance. */
export async function denoise(ort, unet, latent, noise, emb, schedule, onStep) {
  const n = latent.length, x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = latent[i] + schedule.sigmas[0] * noise[i];
  const embT = new ort.Tensor("float32", emb, [1, SEQ, DIM]);
  const steps = schedule.timesteps.length;
  for (let k = 0; k < steps; k++) {
    const sigma = schedule.sigmas[k], next = schedule.sigmas[k + 1];
    const c = 1 / Math.sqrt(sigma * sigma + 1);
    const xin = new Float32Array(n);
    for (let i = 0; i < n; i++) xin[i] = x[i] * c;
    const out = await unet.run({
      sample: new ort.Tensor("float32", xin, [1, LAT_CH, LAT, LAT]),
      timestep: new ort.Tensor("int64", BigInt64Array.from([BigInt(schedule.timesteps[k])]), [1]),
      encoder_hidden_states: embT,
    });
    const eps = await readTensor(out.out_sample);
    const d = next - sigma;
    for (let i = 0; i < n; i++) x[i] += d * eps[i];
    if (onStep) onStep(k + 1, steps);
  }
  return x;
}

/** Latent -> picture ([3, 512, 512] floats in about [-1, 1]). */
export async function decode(ort, session, latent) {
  const scaled = new Float32Array(latent.length);
  for (let i = 0; i < scaled.length; i++) scaled[i] = latent[i] / SCALE;
  const out = await session.run({ latent_sample: new ort.Tensor("float32", scaled, [1, LAT_CH, LAT, LAT]) });
  return new Float32Array(await readTensor(out.sample));
}

/**
 * Everything after the prompt is embedded. `sessions` = { vaeEncoder, unet, vaeDecoder }.
 * Pass either `seed` or an explicit `noise` array. Returns RGBA pixels (512 x 512) and the raw output.
 */
export async function img2img({ ort, sessions, sketch, emb, keep, seed = 0, noise, onStep }) {
  const latent = await encodeImage(ort, sessions.vaeEncoder, sketch);
  const schedule = makeSchedule(keep);
  const x = await denoise(ort, sessions.unet, latent, noise || noiseFor(seed), emb, schedule, onStep);
  const chw = await decode(ort, sessions.vaeDecoder, x);
  return { chw, rgba: tensorToRGBA(chw, SIZE, SIZE), latent: x };
}
