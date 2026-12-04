// node pix2pix/test/imageops.test.mjs
import { mulberry32, gaussian, sketchToTensor, tensorToRGBA, inkCoverage, sobelEdges } from "../js/imageops.mjs";

let fails = 0;
function check(name, cond, extra) {
  console.log((cond ? "PASS " : "FAIL ") + name + (extra !== undefined ? "  " + extra : ""));
  if (!cond) fails++;
}

const W = 16, H = 16, N = W * H;
const rgba = (fn) => {
  const a = new Uint8ClampedArray(4 * N);
  for (let i = 0; i < N; i++) { const [r, g, b, al] = fn(i % W, (i / W) | 0); a.set([r, g, b, al], i * 4); }
  return a;
};
const white = rgba(() => [255, 255, 255, 255]);

// --- tensor layout and range
const t = sketchToTensor(white, W, H, 1, 0);
check("tensor has 4 channels CHW", t.length === 4 * N);
check("white paper -> +1 in RGB", t.slice(0, 3 * N).every((v) => Math.abs(v - 1) < 1e-6));
check("noise 0 -> exactly zero channel", t.slice(3 * N).every((v) => v === 0));

const black = rgba(() => [0, 0, 0, 255]);
check("black ink -> -1", sketchToTensor(black, W, H, 1, 0).slice(0, 3 * N).every((v) => Math.abs(v + 1) < 1e-6));

const clear = rgba(() => [0, 0, 0, 0]);
check("transparent is treated as white paper", sketchToTensor(clear, W, H, 1, 0).slice(0, 3 * N).every((v) => Math.abs(v - 1) < 1e-6));
const half = rgba(() => [0, 0, 0, 128]);
const hv = sketchToTensor(half, W, H, 1, 0)[0];
check("half-transparent black composites onto white", Math.abs(hv - (255 * (1 - 128 / 255)) / 127.5 + 1) < 1e-5, hv.toFixed(3));

// --- noise
const a = sketchToTensor(white, W, H, 42, 1), b = sketchToTensor(white, W, H, 42, 1), c = sketchToTensor(white, W, H, 43, 1);
check("same seed -> same noise", a.every((v, i) => v === b[i]));
check("different seed -> different noise", a.slice(3 * N).some((v, i) => v !== c[3 * N + i]));
const big = 200000, rng = mulberry32(7);
let s = 0, s2 = 0;
for (let i = 0; i < big; i++) { const g = gaussian(rng); s += g; s2 += g * g; }
const mean = s / big, sd = Math.sqrt(s2 / big - mean * mean);
check("gaussian mean ~ 0 and sd ~ 1", Math.abs(mean) < 0.02 && Math.abs(sd - 1) < 0.02, `mean=${mean.toFixed(3)} sd=${sd.toFixed(3)}`);
const scaled = sketchToTensor(white, W, H, 5, 0.5).slice(3 * N);
const sd05 = Math.sqrt(scaled.reduce((p, v) => p + v * v, 0) / N);
check("noise strength scales the spread", sd05 > 0.3 && sd05 < 0.7, sd05.toFixed(2));

// --- output
const out = new Float32Array(3 * N);
out.fill(-1, 0, N); out.fill(0, N, 2 * N); out.fill(1, 2 * N);
const px = tensorToRGBA(out, W, H);
check("-1 -> 0, 0 -> 128, +1 -> 255", px[0] === 0 && px[1] === 128 && px[2] === 255 && px[3] === 255, Array.from(px.slice(0, 4)).join(","));
const wild = new Float32Array(3 * N); wild.fill(7);
check("out-of-range output is clamped, not wrapped", tensorToRGBA(wild, W, H)[0] === 255);

// --- ink coverage
check("blank page has no ink", inkCoverage(white, W, H) === 0);
const dot = rgba((x, y) => (x === 3 && y === 3 ? [0, 0, 0, 255] : [255, 255, 255, 255]));
check("one dot is counted", Math.abs(inkCoverage(dot, W, H) - 1 / N) < 1e-9);
check("a transparent page has no ink", inkCoverage(clear, W, H) === 0);

// --- photo -> sketch: a flat photo gives nothing, a hard edge gives a line there
const E = 32, EN = E * E;
const split = new Uint8ClampedArray(4 * EN);
for (let i = 0; i < EN; i++) { const v = (i % E) < E / 2 ? 30 : 230; split.set([v, v, v, 255], i * 4); }
const edges = sobelEdges(split, E, E, 0.5);
const inkAt = (img, x, y) => 255 - img[(y * E + x) * 4];
const flat32 = new Uint8ClampedArray(4 * EN); for (let i = 0; i < EN; i++) flat32.set([120, 120, 120, 255], i * 4);
const fe = sobelEdges(flat32, E, E, 0.5);
let flatInk = 0; for (let i = 0; i < EN; i++) flatInk += 255 - fe[i * 4];
check("flat photo draws no lines", flatInk === 0, "ink=" + flatInk);
check("a hard vertical edge draws a dark line at the seam", inkAt(edges, E / 2, 16) > 200 || inkAt(edges, E / 2 - 1, 16) > 200,
  `seam ink = ${inkAt(edges, E / 2 - 1, 16)}/${inkAt(edges, E / 2, 16)}`);
check("...and nothing far from it", inkAt(edges, 4, 16) === 0 && inkAt(edges, 27, 16) === 0);
const noisy = new Uint8ClampedArray(4 * EN);
const r2 = mulberry32(3);
for (let i = 0; i < EN; i++) { const v = 128 + (i % E < E / 2 ? 0 : 60) + Math.round((r2() - 0.5) * 6); noisy.set([v, v, v, 255], i * 4); }
const lo = sobelEdges(noisy, E, E, 0.0), hi = sobelEdges(noisy, E, E, 1.0);
const sum = (im) => { let t = 0; for (let i = 0; i < EN; i++) t += 255 - im[i * 4]; return t; };
check("higher sensitivity keeps at least as many edges", sum(hi) >= sum(lo), `${sum(lo)} -> ${sum(hi)}`);

console.log(fails ? `\n${fails} failed` : "\nall passed");
process.exit(fails ? 1 : 0);
