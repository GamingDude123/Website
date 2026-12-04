"""Turn a training checkpoint into an .onnx file the page can load.

    python3 pix2pix/tools/export_onnx.py runs/cats/ckpt.pt --name "Cats" --id cats

Writes pix2pix/models/<id>.onnx and adds it to pix2pix/models/models.json.
It also runs the exported file in onnxruntime and compares it with PyTorch, so a broken export fails here
and not in the browser.
"""
import argparse
import json
import os
import sys

import numpy as np
import torch

sys.path.insert(0, os.path.dirname(__file__))
from train import Generator  # noqa: E402

MODELS = os.path.join(os.path.dirname(__file__), "..", "models")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("ckpt")
    ap.add_argument("--id", required=True, help="file name without .onnx")
    ap.add_argument("--name", required=True, help="name shown in the model menu")
    ap.add_argument("--description", default="")
    ap.add_argument("--size", type=int, default=256)
    args = ap.parse_args()

    s = torch.load(args.ckpt, map_location="cpu")
    G = Generator(s["base"], s["attention"])
    G.load_state_dict(s["Gema"])   # the averaged weights, not the raw ones
    G.eval()

    out = os.path.join(MODELS, args.id + ".onnx")
    x = torch.randn(1, 4, args.size, args.size).clamp(-1, 1)
    torch.onnx.export(
        G, x, out, input_names=["input"], output_names=["output"], opset_version=17,
        dynamic_axes={"input": {2: "h", 3: "w"}, "output": {2: "h", 3: "w"}}, dynamo=False,
    )

    import onnxruntime as ort
    sess = ort.InferenceSession(out, providers=["CPUExecutionProvider"])
    got = sess.run(None, {"input": x.numpy()})[0]
    want = G(x).detach().numpy()
    err = float(np.abs(got - want).max())
    print(f"max difference between PyTorch and onnxruntime: {err:.2e}")
    if err > 1e-3:
        raise SystemExit("export does not match the PyTorch model, not adding it to models.json")

    path = os.path.join(MODELS, "models.json")
    data = json.load(open(path))
    data["models"] = [m for m in data["models"] if m["id"] != args.id]
    data["models"].append({"id": args.id, "name": args.name, "file": args.id + ".onnx", "sizes": [args.size],
                           "trained": True, "description": args.description})
    json.dump(data, open(path, "w"), indent=2)
    open(path, "a").write("\n")
    print(f"wrote {out} ({os.path.getsize(out) / 1e6:.1f} MB) and added it to models.json")


if __name__ == "__main__":
    main()
