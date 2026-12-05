/* The drawing namer's maths against the Python it was trained with (fixtures/namer.json). No model files needed. */
import { readFileSync } from "node:fs";
import { resizeArea, decodeHead, classify, phrase, grayFromChw, clipInput } from "../js/namer.mjs";

const fx = JSON.parse(readFileSync(new URL("./fixtures/namer.json", import.meta.url)));
const head = decodeHead(JSON.parse(readFileSync(new URL("../sd/namer.json", import.meta.url))));
let fails = 0;
const check = (name, ok, extra) => { console.log((ok ? "PASS " : "FAIL ") + name + (extra !== undefined ? "  " + extra : "")); if (!ok) fails++; };

// resize: a[y][x] = ((13*y + 7*x) % 256) / 255, 512 -> 224, same as numpy
const a = new Float32Array(512 * 512);
for (let y = 0; y < 512; y++) for (let x = 0; x < 512; x++) a[y * 512 + x] = ((13 * y + 7 * x) % 256) / 255;
const r = resizeArea(a);
let worst = 0;
for (const [y, x, v] of fx.resize.samples) worst = Math.max(worst, Math.abs(r[y * 224 + x] - v));
check("resize matches numpy at 8 sample pixels", worst < 1e-4, "worst difference " + worst.toExponential(1));
const sum = r.reduce((s, v) => s + v, 0);
check("resize matches numpy overall", Math.abs(sum - fx.resize.sum) / fx.resize.sum < 1e-4, `${sum.toFixed(2)} vs ${fx.resize.sum.toFixed(2)}`);

// head: same top 5 and probabilities as torch
const top = classify(head, Float32Array.from(fx.head.embedding)).slice(0, 5);
check("same top 5 names as torch", top.every((t, i) => t.name === fx.head.top5[i][1]), top.map((t) => t.name).join(", "));
check("probabilities match torch", top.every((t, i) => Math.abs(t.p - fx.head.top5[i][2]) < 2e-3), top.map((t) => t.p.toFixed(3)).join(" "));
check("probabilities add up to 1", Math.abs(classify(head, Float32Array.from(fx.head.embedding)).reduce((s, t) => s + t.p, 0) - 1) < 1e-6);

// phrases
const ph = { "smiley face": "a smiley face", "apple": "an apple", "hourglass": "an hourglass", "The Eiffel Tower": "The Eiffel Tower", "scissors": "scissors", "ice cream": "ice cream", "yoga": "a person doing yoga", "teddy-bear": "a teddy bear", "face": "a cartoon face", "umbrella": "an umbrella", "cat": "a cat" };
check("phrases read naturally", Object.entries(ph).every(([k, v]) => phrase(k) === v), Object.entries(ph).filter(([k, v]) => phrase(k) !== v).map(([k]) => k + " -> " + phrase(k)).join("; ") || undefined);
check("every class has a phrase", head.names.every((n) => typeof phrase(n) === "string" && phrase(n).length > 1));

// blank page / ink
const blank = new Float32Array(3 * 512 * 512).fill(1);
check("a blank page is not named", grayFromChw(blank) === null);
const inked = blank.slice(); for (let i = 1000; i < 1200; i++) for (let c = 0; c < 3; c++) inked[c * 512 * 512 + i] = -1;
check("a page with ink is passed on", grayFromChw(inked) !== null);
check("clip input is 3 x 224 x 224", clipInput(new Float32Array(224 * 224)).length === 3 * 224 * 224);

console.log(fails ? `${fails} failed` : "all passed");
process.exit(fails ? 1 : 0);
