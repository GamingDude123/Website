/* Pure image maths for the sketch -> image pipeline. No DOM, so node can test it.
 *
 * Model contract (see ../README.md):
 *   input   float32 [1, 4, H, W]   channels 0-2 = sketch RGB in [-1, 1] (paper = +1, ink = -1)
 *                                  channel  3   = noise map, N(0,1) * strength
 *   output  float32 [1, 3, H, W]   RGB in [-1, 1]
 */

/** Small, fast, seedable PRNG so "variation" is reproducible. */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** One standard-normal sample (Box-Muller). */
export function gaussian(rng) {
  let u = 0;
  while (u === 0) u = rng();
  const v = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

/**
 * Canvas pixels -> model input. Transparent pixels are composited onto white
 * paper first, so an empty (transparent) canvas and a white one are the same.
 */
export function sketchToTensor(rgba, w, h, seed, noiseStrength) {
  const n = w * h;
  const out = new Float32Array(4 * n);
  const rng = mulberry32(seed);
  for (let i = 0; i < n; i++) {
    const a = rgba[i * 4 + 3] / 255;
    for (let c = 0; c < 3; c++) {
      const v = rgba[i * 4 + c] * a + 255 * (1 - a);
      out[c * n + i] = v / 127.5 - 1;
    }
    out[3 * n + i] = noiseStrength > 0 ? gaussian(rng) * noiseStrength : 0;
  }
  return out;
}

/** Model output [-1,1] CHW -> canvas pixels. */
export function tensorToRGBA(chw, w, h) {
  const n = w * h;
  const out = new Uint8ClampedArray(4 * n);
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < 3; c++) {
      out[i * 4 + c] = Math.round((chw[c * n + i] + 1) * 127.5);
    }
    out[i * 4 + 3] = 255;
  }
  return out;
}

/** Share of pixels that are clearly ink. Used to skip generating from a blank page. */
export function inkCoverage(rgba, w, h) {
  const n = w * h;
  let ink = 0;
  for (let i = 0; i < n; i++) {
    const a = rgba[i * 4 + 3] / 255;
    const lum = (rgba[i * 4] * 0.299 + rgba[i * 4 + 1] * 0.587 + rgba[i * 4 + 2] * 0.114) * a + 255 * (1 - a);
    if (lum < 200) ink++;
  }
  return ink / n;
}

/**
 * Photo -> line drawing, so any picture can be pushed through a sketch model.
 * Gaussian blur, Sobel gradient, then a soft threshold relative to the
 * strongest edges in the picture. Output is black ink on white paper.
 *
 * `sensitivity` is 0..1: higher keeps fainter edges.
 */
export function sobelEdges(rgba, w, h, sensitivity = 0.5) {
  const n = w * h;
  const gray = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const a = rgba[i * 4 + 3] / 255;
    gray[i] = (rgba[i * 4] * 0.299 + rgba[i * 4 + 1] * 0.587 + rgba[i * 4 + 2] * 0.114) * a + 255 * (1 - a);
  }
  // 3x3 gaussian, clamped at the borders
  const blur = new Float32Array(n);
  const k = [1, 2, 1, 2, 4, 2, 1, 2, 1];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let s = 0, ki = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = Math.min(h - 1, Math.max(0, y + dy));
        for (let dx = -1; dx <= 1; dx++) {
          const xx = Math.min(w - 1, Math.max(0, x + dx));
          s += gray[yy * w + xx] * k[ki++];
        }
      }
      blur[y * w + x] = s / 16;
    }
  }
  const mag = new Float32Array(n);
  let peak = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const at = (dx, dy) => blur[Math.min(h - 1, Math.max(0, y + dy)) * w + Math.min(w - 1, Math.max(0, x + dx))];
      const gx = -at(-1, -1) - 2 * at(-1, 0) - at(-1, 1) + at(1, -1) + 2 * at(1, 0) + at(1, 1);
      const gy = -at(-1, -1) - 2 * at(0, -1) - at(1, -1) + at(-1, 1) + 2 * at(0, 1) + at(1, 1);
      const m = Math.hypot(gx, gy);
      mag[y * w + x] = m;
      if (m > peak) peak = m;
    }
  }
  const out = new Uint8ClampedArray(4 * n);
  // the 98th percentile is steadier than the single strongest pixel
  const sorted = Float32Array.from(mag).sort();
  const ref = Math.max(1e-6, sorted[Math.floor(n * 0.98)] || peak);
  const lo = 0.35 - 0.3 * sensitivity;         // edge strength (fraction of ref) where ink starts
  const hi = lo + 0.25;                         // ...and where it is fully black
  for (let i = 0; i < n; i++) {
    const t = Math.min(1, Math.max(0, (mag[i] / ref - lo) / (hi - lo)));
    const v = Math.round(255 * (1 - t));
    out[i * 4] = out[i * 4 + 1] = out[i * 4 + 2] = v;
    out[i * 4 + 3] = 255;
  }
  return out;
}
