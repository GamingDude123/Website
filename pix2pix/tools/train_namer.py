"""Trains the drawing namer: a small classifier on top of CLIP image embeddings, using Quick, Draw! doodles.

    pip install torch onnxruntime pyarrow pillow numpy
    python tools/train_namer.py --work /tmp/namer --out sd/namer.json

Downloads CLIP ViT-B/32's 8-bit vision model (Xenova/clip-vit-base-patch32) and a 1% sample of Quick, Draw!
(kmewhort/quickdraw-bins-1pct-sample, from Google's CC BY 4.0 data), draws every doodle the way the page does
(512x512, black 8-pixel pen on white), shrinks it with the same area average as js/namer.mjs, embeds it, fits a softmax
classifier, reports accuracy on doodles it never saw, and writes the classifier as JSON for the page.
About 6 minutes on 4 CPU cores at the default 40 doodles per class.
"""
import argparse, base64, io, json, os, re, struct, sys, urllib.request
import numpy as np

HF = "https://huggingface.co"
CLIP = f"{HF}/Xenova/clip-vit-base-patch32/resolve/main/onnx/vision_model_quantized.onnx"
DATA = f"{HF}/datasets/kmewhort/quickdraw-bins-1pct-sample"
MEAN = np.array([0.48145466, 0.4578275, 0.40821073], np.float32)
STD = np.array([0.26862954, 0.26130258, 0.27577711], np.float32)


def fetch(url, path):
    if not os.path.exists(path):
        print("downloading", url, flush=True)
        urllib.request.urlretrieve(url, path)
    return path


def area_matrix(n_out, n_in):   # the same weights as areaWeights() in js/namer.mjs
    s = n_in / n_out
    m = np.zeros((n_out, n_in), np.float32)
    for i in range(n_out):
        a, b = i * s, (i + 1) * s
        for j in range(int(np.floor(a)), min(n_in, int(np.ceil(b)))):
            m[i, j] = max(0, min(b, j + 1) - max(a, j))
    return m / m.sum(1, keepdims=True)


def unpack_drawing(packed):
    f = io.BytesIO(packed)
    f.read(8 + 2 + 1 + 4)
    (n,) = struct.unpack("H", f.read(2))
    strokes = []
    for _ in range(n):
        (p,) = struct.unpack("H", f.read(2))
        xs = struct.unpack(f"{p}B", f.read(p))
        ys = struct.unpack(f"{p}B", f.read(p))
        strokes.append((xs, ys))
    return strokes


def render(packed, size=512, pad=40, width=8):
    from PIL import Image, ImageDraw
    im = Image.new("L", (size, size), 255)
    d = ImageDraw.Draw(im)
    sc = (size - 2 * pad) / 256
    for xs, ys in unpack_drawing(packed):
        pts = [(pad + x * sc, pad + y * sc) for x, y in zip(xs, ys)]
        if len(pts) > 1:
            d.line(pts, fill=0, width=width, joint="curve")
        for x, y in (pts[0], pts[-1]):
            d.ellipse([x - width / 2, y - width / 2, x + width / 2, y + width / 2], fill=0)
    return im


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--work", default="/tmp/namer")
    ap.add_argument("--out", default="sd/namer.json")
    ap.add_argument("--per-class", type=int, default=40, help="training doodles per class")
    ap.add_argument("--test-n", type=int, default=1500, help="held-out doodles to report accuracy on")
    a = ap.parse_args()
    import onnxruntime as ort, pyarrow.parquet as pq, torch
    os.makedirs(a.work, exist_ok=True)
    so = ort.SessionOptions(); so.log_severity_level = 3
    sess = ort.InferenceSession(fetch(CLIP, f"{a.work}/vision_q.onnx"), so, providers=["CPUExecutionProvider"])
    readme = open(fetch(f"{DATA}/raw/main/README.md", f"{a.work}/README.md")).read()
    nm = {int(m.group(1)): m.group(2).strip().strip("'\"") for m in re.finditer(r"^\s+'(\d+)': (.+)$", readme, re.M)}
    names = [nm[i] for i in range(len(nm))]
    train = pq.read_table(fetch(f"{DATA}/resolve/main/data/train-00000-of-00001-e6a6d2a63c557611.parquet", f"{a.work}/train.parquet"))
    test = pq.read_table(fetch(f"{DATA}/resolve/main/data/test-00000-of-00001-261c73749f39a3c2.parquet", f"{a.work}/test.parquet"))
    M = area_matrix(224, 512)

    def embed(table, rows):
        col = table.column("packed_drawing"); out = []
        for k in range(0, len(rows), 50):
            xs = []
            for i in rows[k:k + 50]:
                g = M @ (np.asarray(render(col[int(i)].as_py()), np.float32) / 255.0) @ M.T
                xs.append((np.stack([g, g, g]) - MEAN[:, None, None]) / STD[:, None, None])
            e = sess.run(None, {"pixel_values": np.stack(xs).astype(np.float32)})[0]
            out.append(e / np.linalg.norm(e, axis=1, keepdims=True))
            if (k // 50) % 20 == 0:
                print(f"  embedded {k}/{len(rows)}", flush=True)
        return np.concatenate(out)

    rng = np.random.default_rng(5)
    lt = train.column("label").to_numpy(); rows = []
    for c in range(len(names)):
        ix = np.where(lt == c)[0]; rows += list(rng.choice(ix, min(a.per_class, len(ix)), replace=False))
    rng.shuffle(rows)
    X = torch.tensor(embed(train, rows)); y = torch.tensor(lt[rows])
    trows = list(np.random.default_rng(1).choice(test.num_rows, min(a.test_n, test.num_rows), replace=False))
    Xt = torch.tensor(embed(test, trows)); yt = torch.tensor(test.column("label").to_numpy()[trows])

    torch.manual_seed(0)
    def fit(Xa, ya, wd, epochs=400, lr=0.05):
        W = torch.zeros(len(names), 512, requires_grad=True); b = torch.zeros(len(names), requires_grad=True); s = torch.tensor(20.0, requires_grad=True)
        opt = torch.optim.Adam([W, b, s], lr=lr)
        for _ in range(epochs):
            opt.zero_grad()
            loss = torch.nn.functional.cross_entropy(s * (Xa @ W.T) + b, ya, label_smoothing=0.1) + wd * (W ** 2).sum()
            loss.backward(); opt.step()
        return W.detach(), b.detach(), s.detach()
    def top1(W, b, s, Xe, ye): return float((torch.softmax(s * (Xe @ W.T) + b, 1).argmax(1) == ye).float().mean()) * 100
    perm = torch.randperm(len(y)); nv = len(y) // 10; vi, ti = perm[:nv], perm[nv:]
    best = max(((top1(*fit(X[ti], y[ti], wd), X[vi], y[vi]), wd) for wd in (0, 1e-4, 1e-3, 1e-2)))
    print(f"weight decay {best[1]:g} (validation top-1 {best[0]:.1f}%)")
    W, b, s = fit(X, y, best[1])
    p = torch.softmax(s * (Xt @ W.T) + b, 1); o = p.argsort(1, descending=True)
    print("held-out doodles:", "  ".join(f"top-{k} {float((o[:, :k] == yt[:, None]).any(1).float().mean()) * 100:.1f}%" for k in (1, 3, 5)))
    conf, pred = p.max(1)
    for tau in (0.2, 0.25, 0.3, 0.4, 0.5):
        m = conf >= tau
        print(f"  named when sure to {tau:.2f}: {float(m.float().mean()) * 100:.0f}% of doodles, right {float((pred == yt)[m].float().mean()) * 100 if m.any() else 0:.0f}% of those")
    json.dump({"about": "Names a doodle: softmax(scale * (embedding . w) + b) over CLIP ViT-B/32 image embeddings. Trained on Quick, Draw! doodles (CC BY 4.0, Google). See pix2pix/README.md.",
               "dim": 512, "scale": float(s), "names": names, "bias": [round(float(v), 5) for v in b],
               "weights_f16_b64": base64.b64encode(W.numpy().astype(np.float16).tobytes()).decode()}, open(a.out, "w"), separators=(",", ":"))
    print("wrote", a.out)


if __name__ == "__main__":
    sys.exit(main())
