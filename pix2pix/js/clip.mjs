/* CLIP text tokenizer (the one Stable Diffusion uses), so the prompt can be turned into ids in the browser.
 * Same algorithm as OpenAI's simple_tokenizer; checked against the Hugging Face tokenizer in test/clip.test.mjs.
 */

function bytesToUnicode() {
  // every byte gets a printable stand-in character, so BPE never sees raw control bytes or spaces
  const bs = [];
  for (let i = 33; i <= 126; i++) bs.push(i);
  for (let i = 161; i <= 172; i++) bs.push(i);
  for (let i = 174; i <= 255; i++) bs.push(i);
  const cs = bs.slice();
  let n = 0;
  for (let b = 0; b < 256; b++) {
    if (!bs.includes(b)) { bs.push(b); cs.push(256 + n); n++; }
  }
  const map = new Map();
  bs.forEach((b, i) => map.set(b, String.fromCharCode(cs[i])));
  return map;
}

const PATTERN = /<\|startoftext\|>|<\|endoftext\|>|'s|'t|'re|'ve|'m|'ll|'d|[\p{L}]+|[\p{N}]|[^\s\p{L}\p{N}]+/gu;

export class ClipTokenizer {
  /** vocab: the parsed vocab.json (token -> id). mergesText: the contents of merges.txt. */
  constructor(vocab, mergesText) {
    this.vocab = vocab;
    this.ranks = new Map();
    mergesText.split("\n").slice(1).forEach((line, i) => { if (line.trim()) this.ranks.set(line, i); });
    this.byteMap = bytesToUnicode();
    this.cache = new Map([["<|startoftext|>", "<|startoftext|>"], ["<|endoftext|>", "<|endoftext|>"]]);
    this.bos = vocab["<|startoftext|>"];
    this.eos = vocab["<|endoftext|>"];
  }

  bpe(token) {
    const hit = this.cache.get(token);
    if (hit !== undefined) return hit;
    let word = Array.from(token);
    word[word.length - 1] += "</w>";
    const pairsOf = (w) => { const p = []; for (let i = 0; i < w.length - 1; i++) p.push([w[i], w[i + 1]]); return p; };
    let pairs = pairsOf(word);
    if (!pairs.length) { this.cache.set(token, token + "</w>"); return token + "</w>"; }
    for (;;) {
      let best = null, bestRank = Infinity;
      for (const p of pairs) {
        const r = this.ranks.get(p[0] + " " + p[1]);
        if (r !== undefined && r < bestRank) { best = p; bestRank = r; }
      }
      if (!best) break;
      const [first, second] = best, merged = [];
      for (let i = 0; i < word.length;) {
        const j = word.indexOf(first, i);
        if (j === -1) { merged.push(...word.slice(i)); break; }
        merged.push(...word.slice(i, j));
        i = j;
        if (word[i] === first && i < word.length - 1 && word[i + 1] === second) { merged.push(first + second); i += 2; }
        else { merged.push(word[i]); i++; }
      }
      word = merged;
      if (word.length === 1) break;
      pairs = pairsOf(word);
    }
    const out = word.join(" ");
    this.cache.set(token, out);
    return out;
  }

  /**
   * Text -> token ids, no padding. This model's tokenizer registers "!" as its padding token, so every "!"
   * in a prompt becomes id 0 (the Hugging Face tokenizer does the same) instead of going through BPE.
   */
  tokenize(text) {
    const parts = text.split("!"), ids = [];
    parts.forEach((part, i) => {
      ids.push(...this.tokenizePart(part));
      if (i < parts.length - 1) ids.push(0);
    });
    return ids;
  }

  tokenizePart(text) {
    const clean = text.normalize("NFC").replace(/\s+/g, " ").trim().toLowerCase();
    const ids = [];
    for (const m of clean.matchAll(PATTERN)) {
      const bytes = new TextEncoder().encode(m[0]);
      const mapped = Array.from(bytes, (b) => this.byteMap.get(b)).join("");
      for (const piece of this.bpe(mapped).split(" ")) {
        const id = this.vocab[piece];
        if (id !== undefined) ids.push(id);
      }
    }
    return ids;
  }

  /** What the text encoder wants: BOS, ids, EOS, padded with 0 to `length` (77). Long prompts are cut, EOS kept. */
  encode(text, length = 77) {
    const ids = this.tokenize(text).slice(0, length - 2);
    const out = new Int32Array(length);   // zeros = the "!" pad token this model was trained with
    out[0] = this.bos;
    ids.forEach((id, i) => { out[i + 1] = id; });
    out[ids.length + 1] = this.eos;
    return out;
  }
}
