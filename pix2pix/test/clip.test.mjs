// node pix2pix/test/clip.test.mjs
import fs from "node:fs";
import { ClipTokenizer } from "../js/clip.mjs";
import { floatToHalf, halfToFloat } from "../js/fp16.mjs";
import { makeSchedule, sigmaTable, noiseFor, rgbaToChw } from "../js/sd-pipeline.mjs";

let fails = 0;
function check(name, cond, extra) {
  console.log((cond ? "PASS " : "FAIL ") + name + (extra !== undefined ? "  " + extra : ""));
  if (!cond) fails++;
}
const here = new URL(".", import.meta.url);
const read = (p) => fs.readFileSync(new URL(p, here), "utf8");

// --- tokenizer: must give exactly the ids the Hugging Face tokenizer gives
const tok = new ClipTokenizer(JSON.parse(read("../sd/tokenizer/vocab.json")), read("../sd/tokenizer/merges.txt"));
const expected = JSON.parse(read("fixtures/tokenizer.json"));
let bad = 0;
for (const [prompt, ids] of Object.entries(expected)) {
  const got = Array.from(tok.encode(prompt));
  const same = got.length === ids.length && got.every((v, i) => v === ids[i]);
  if (!same) { bad++; console.log("   mismatch for", JSON.stringify(prompt.slice(0, 50)), got.slice(0, 12), ids.slice(0, 12)); }
}
check(`token ids match the reference tokenizer on ${Object.keys(expected).length} prompts`, bad === 0);
check("starts with BOS, ends the text with EOS, pads with 0", tok.encode("a cat")[0] === 49406 && tok.encode("a cat")[3] === 49407 && tok.encode("a cat")[4] === 0);
check("an over-long prompt is cut to 77 with EOS last", (() => { const e = tok.encode("word ".repeat(200)); return e.length === 77 && e[76] === 49407; })());

// --- half floats against numpy
const fx = JSON.parse(read("fixtures/fp16.json"));
const bits = floatToHalf(Float32Array.from(fx.in));
let wrong = 0;
bits.forEach((b, i) => { if (b !== fx.bits[i]) { wrong++; if (wrong < 4) console.log("   ", fx.in[i], b.toString(16), fx.bits[i].toString(16)); } });
check(`float -> half matches numpy on ${fx.in.length} values (rounding, subnormals, overflow)`, wrong === 0, wrong ? wrong + " wrong" : "");
const all = new Uint16Array(65536).map((_, i) => i);
const back = floatToHalf(halfToFloat(all));
let rt = 0; for (let i = 0; i < 65536; i++) { const isNan = (i & 0x7c00) === 0x7c00 && (i & 0x3ff); if (!isNan && back[i] !== i) rt++; }
check("every one of the 65536 half values survives a round trip", rt === 0, rt ? rt + " failed" : "");

// --- scheduler against diffusers' EulerDiscreteScheduler
const ref = JSON.parse(read("fixtures/scheduler.json"));
const full = makeSchedule(4);
check("timesteps 999, 749, 499, 249", full.timesteps.join() === ref.timesteps.map(Math.round).join(), full.timesteps.join());
check("sigmas match diffusers to 4 decimals", full.sigmas.every((s, i) => Math.abs(s - ref.sigmas[i]) < 1e-4), full.sigmas.map((s) => s.toFixed(4)).join(" "));
check("keep=2 uses the last two steps", makeSchedule(2).timesteps.join() === "499,249");
check("keep out of range is refused", (() => { try { makeSchedule(0); return false; } catch (e) { return true; } })() && (() => { try { makeSchedule(5); return false; } catch (e) { return true; } })());
check("sigma grows with timestep", sigmaTable()[999] > sigmaTable()[500] && sigmaTable()[500] > sigmaTable()[0]);

// --- noise and image prep
const n1 = noiseFor(5), n2 = noiseFor(5), n3 = noiseFor(6);
check("latent noise is seeded", n1.every((v, i) => v === n2[i]) && n1.some((v, i) => v !== n3[i]) && n1.length === 4 * 64 * 64);
const px = new Uint8ClampedArray([0, 0, 0, 0, 255, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255, 255]);
const chw = rgbaToChw(px, 2, 2);
check("transparent -> white, red channel and black map to [-1, 1]", Math.abs(chw[0] - 1) < 1e-6 && Math.abs(chw[1] - 1) < 1e-6 && Math.abs(chw[2] + 1) < 1e-6 && Math.abs(chw[5] + 1) < 1e-6);

console.log(fails ? `\n${fails} failed` : "\nall passed");
process.exit(fails ? 1 : 0);
