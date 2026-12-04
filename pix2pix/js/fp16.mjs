/* 16-bit float <-> 32-bit float. The VAE encoder wants half-precision input and gives half-precision output,
 * and browsers do not all have Float16Array yet.
 */
const f32 = new Float32Array(1);
const u32 = new Uint32Array(f32.buffer);

/** Float32Array -> Uint16Array of IEEE half bits, rounding to nearest even. */
export function floatToHalf(src) {
  const out = new Uint16Array(src.length);
  for (let i = 0; i < src.length; i++) {
    f32[0] = src[i];
    const x = u32[0];
    const sign = (x >>> 16) & 0x8000;
    let exp = (x >>> 23) & 0xff;
    let mant = x & 0x7fffff;
    if (exp === 0xff) { out[i] = sign | 0x7c00 | (mant ? 0x200 : 0); continue; }   // inf / nan
    exp = exp - 127 + 15;
    if (exp >= 0x1f) { out[i] = sign | 0x7c00; continue; }                          // too big -> inf
    if (exp <= 0) {                                                                  // subnormal half, or zero
      if (exp < -10) { out[i] = sign; continue; }
      mant |= 0x800000;
      const shift = 14 - exp;
      let h = mant >>> shift;
      const rem = mant & ((1 << shift) - 1), half = 1 << (shift - 1);
      if (rem > half || (rem === half && (h & 1))) h++;
      out[i] = sign | h;
      continue;
    }
    let h = (exp << 10) | (mant >>> 13);
    const rem = mant & 0x1fff;
    if (rem > 0x1000 || (rem === 0x1000 && (h & 1))) h++;                           // carries into the exponent correctly
    out[i] = sign | h;
  }
  return out;
}

/** Uint16Array of half bits -> Float32Array. */
export function halfToFloat(src) {
  const out = new Float32Array(src.length);
  for (let i = 0; i < src.length; i++) {
    const h = src[i];
    const sign = (h & 0x8000) ? -1 : 1;
    const exp = (h >>> 10) & 0x1f;
    const mant = h & 0x3ff;
    if (exp === 0) out[i] = sign * mant * 5.960464477539063e-8;                    // 2^-24
    else if (exp === 0x1f) out[i] = mant ? NaN : sign * Infinity;
    else out[i] = sign * (1 + mant / 1024) * 2 ** (exp - 15);
  }
  return out;
}
