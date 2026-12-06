/* Names a drawing ("a smiley face") so the picture AI knows what it is looking at without being told.
 *
 * Two parts: CLIP (a small image model, ViT-B/32, 89 MB) turns the drawing into 512 numbers, and a tiny trained head
 * (sd/namer.json, 345 doodle classes from Google's Quick, Draw! data) turns those into a name. On doodles it never saw,
 * the head is right first time about 52% of the time and has the right answer in its top 3 about 72% of the time.
 * Its best guess is used as the picture's subject once it is 25% sure (MIN_PROB) and called certain at 80% (SURE_PROB, 95.6% right on
 * held-out doodles). Below that it still offers its top three as suggestions, and the picture AI is left to guess, as before.
 *
 * Plain functions with no browser needed (the model session is passed in), so node can test them.
 */
import { halfToFloat } from "./fp16.mjs";

export const CANVAS = 512, CLIP = 224;
export const MIN_PROB = 0.25;   // the best guess is used as the picture's subject from here up (right about 2 times in 3 on held-out doodles)
export const SURE_PROB = 0.8;   // and stated as fact from here up: right 95.6% of the time on held-out doodles, though only reached on about 1 in 9
const MEAN = [0.48145466, 0.4578275, 0.40821073];
const STD = [0.26862954, 0.26130258, 0.27577711];

/** For each of nOut output pixels: the first input pixel it covers and how much of each input pixel it takes. */
export function areaWeights(nOut, nIn) {
  const s = nIn / nOut, out = [];
  for (let i = 0; i < nOut; i++) {
    const a = i * s, b = (i + 1) * s, first = Math.floor(a), w = [];
    for (let j = first; j < Math.min(nIn, Math.ceil(b)); j++) w.push(Math.max(0, Math.min(b, j + 1) - Math.max(a, j)));
    const sum = w.reduce((x, y) => x + y, 0);
    out.push({ first, w: w.map((v) => v / sum) });
  }
  return out;
}

/** 512x512 grey (0..1) -> 224x224 grey (0..1), averaging the area each output pixel covers. */
export function resizeArea(gray, nIn = CANVAS, nOut = CLIP) {
  const W = areaWeights(nOut, nIn), tmp = new Float32Array(nIn * nOut), out = new Float32Array(nOut * nOut);
  for (let y = 0; y < nIn; y++) for (let x = 0; x < nOut; x++) {
    const { first, w } = W[x]; let s = 0;
    for (let k = 0; k < w.length; k++) s += w[k] * gray[y * nIn + first + k];
    tmp[y * nOut + x] = s;
  }
  for (let y = 0; y < nOut; y++) {
    const { first, w } = W[y];
    for (let x = 0; x < nOut; x++) {
      let s = 0;
      for (let k = 0; k < w.length; k++) s += w[k] * tmp[(first + k) * nOut + x];
      out[y * nOut + x] = s;
    }
  }
  return out;
}

/** The drawing as the picture AI gets it (3 x 512 x 512, -1..1) -> grey 0..1 (ordinary luma). Returns null when the page is blank. */
export function grayFromChw(chw) {
  const n = chw.length / 3, g = new Float32Array(n);
  let ink = 0;
  for (let i = 0; i < n; i++) {
    const v = (0.299 * chw[i] + 0.587 * chw[n + i] + 0.114 * chw[2 * n + i] + 1) / 2;
    g[i] = v;
    if (v < 0.97) ink++;
  }
  return ink < 30 ? null : g;
}

/** Grey 224x224 -> the tensor data CLIP wants: 3 x 224 x 224, normalised. */
export function clipInput(gray224) {
  const n = CLIP * CLIP, x = new Float32Array(3 * n);
  for (let c = 0; c < 3; c++) for (let i = 0; i < n; i++) x[c * n + i] = (gray224[i] - MEAN[c]) / STD[c];
  return x;
}

/** namer.json -> { names, scale, bias, weights (Float32Array classes x dim) } */
export function decodeHead(json) {
  const bin = atob(json.weights_f16_b64), bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const weights = halfToFloat(new Uint16Array(bytes.buffer));
  if (weights.length !== json.names.length * json.dim) throw new Error("namer head is the wrong size");
  return { names: json.names, dim: json.dim, scale: json.scale, bias: Float32Array.from(json.bias), weights };
}

/** 512 numbers (CLIP's image embedding) -> sorted [{ index, name, p }] over all classes. */
export function classify(head, embedding) {
  let norm = 0;
  for (let i = 0; i < head.dim; i++) norm += embedding[i] * embedding[i];
  norm = Math.sqrt(norm) || 1;
  const n = head.names.length, logits = new Float64Array(n);
  let max = -Infinity;
  for (let c = 0; c < n; c++) {
    let s = 0;
    for (let i = 0; i < head.dim; i++) s += (embedding[i] / norm) * head.weights[c * head.dim + i];
    logits[c] = head.scale * s + head.bias[c];
    if (logits[c] > max) max = logits[c];
  }
  let sum = 0;
  for (let c = 0; c < n; c++) { logits[c] = Math.exp(logits[c] - max); sum += logits[c]; }
  return Array.from(logits, (v, index) => ({ index, name: head.names[index], p: v / sum })).sort((a, b) => b.p - a.p);
}

// Words for the picture AI. Most names just need "a" or "an".
const NO_ARTICLE = new Set(["binoculars", "pants", "scissors", "shorts", "stairs", "flip flops", "drums", "grapes", "peas", "headphones", "matches", "stitches",
  "rollerskates", "eyeglasses", "grass", "rain", "ocean", "bread", "camouflage", "underwear", "toothpaste", "animal migration", "ice cream"]);
const SPECIAL = { "yoga": "a person doing yoga", "teddy-bear": "a teddy bear", "hourglass": "an hourglass", "face": "a cartoon face" };
export function phrase(name) {
  if (SPECIAL[name]) return SPECIAL[name];
  if (/^The /.test(name) || NO_ARTICLE.has(name)) return name;
  return (/^[aeiou]/i.test(name) ? "an " : "a ") + name;
}

/** The model session plus the head.
 *  guess(sketch) -> null for a blank page, else { name, phrase, p, top: [{ name, phrase, p } x3], used, sure }
 *  used = sure enough to be the picture's subject, sure = sure enough to call it certain. */
export class Namer {
  constructor(ort, session, head) { this.ort = ort; this.session = session; this.head = head; }
  async embed(chw) {
    const gray = grayFromChw(chw);
    if (!gray) return null;
    const x = new this.ort.Tensor("float32", clipInput(resizeArea(gray)), [1, 3, CLIP, CLIP]);
    const out = await this.session.run({ [this.session.inputNames[0]]: x });
    return out[this.session.outputNames[0]].data;
  }
  async guess(chw) {
    const e = await this.embed(chw);
    if (!e) return null;
    const top = classify(this.head, e).slice(0, 3).map((t) => ({ name: t.name, phrase: phrase(t.name), p: t.p }));
    return { ...top[0], top, used: top[0].p >= MIN_PROB, sure: top[0].p >= SURE_PROB };
  }
}
