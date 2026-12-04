"""Train a sketch -> image model for pix2pix/models/. Needs a GPU for real runs (a free Colab T4 is enough).

    pip install torch torchvision pillow numpy
    python3 pix2pix/tools/train.py --data path/to/photos --out runs/cats --steps 60000

--data      a folder of ordinary photos (any subject: cats, shoes, faces, buildings...).
            Sketches are made from them on the fly, so you never have to draw a training set.
--paired    instead, each image in --data is already [sketch | photo] side by side (the edges2shoes format).

What is different from the 2017 pix2pix, and why:

  * The generator also gets a noise channel (the 4th input; the page's "Variation" slider scales it).
    A plain conditional GAN learns to ignore noise, so a mode-seeking loss (MSGAN) forces different
    noise to produce visibly different pictures.
  * Training sketches are made rough on purpose: random edge threshold, random line thickness (1-4 px,
    like the page's brush), dropped fragments. A model trained on clean 1 px edges falls apart on a
    real hand-drawn stroke.
  * Multi-scale spectral-norm PatchGAN with hinge loss and feature matching, plus an optional VGG
    perceptual loss, instead of a single PatchGAN with L1 alone. Sharper, fewer tiling artefacts.
  * Residual blocks and one self-attention layer at 8x8, so the generator can keep things consistent
    across the picture (both eyes the same colour, a sole that matches the shoe).
  * An exponential moving average of the generator is what gets exported; it is much steadier.

Output: <out>/ckpt.pt (training state) and <out>/samples/*.png. Export with export_onnx.py.
"""
import argparse
import copy
import glob
import os
import random

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F
from PIL import Image
from torch.nn.utils import spectral_norm
from torch.utils.data import DataLoader, Dataset

SIZE = 256


# --------------------------------------------------------------------------- model
class ResBlock(nn.Module):
    def __init__(self, ch):
        super().__init__()
        self.body = nn.Sequential(
            nn.InstanceNorm2d(ch, affine=True), nn.LeakyReLU(0.2), nn.Conv2d(ch, ch, 3, padding=1),
            nn.InstanceNorm2d(ch, affine=True), nn.LeakyReLU(0.2), nn.Conv2d(ch, ch, 3, padding=1),
        )

    def forward(self, x):
        return x + self.body(x)


class SelfAttention(nn.Module):
    """Single-head self-attention over spatial positions (written with plain matmul/softmax so it exports to ONNX)."""

    def __init__(self, ch):
        super().__init__()
        self.q, self.k, self.v = (nn.Conv2d(ch, ch // 2 if n != "v" else ch, 1) for n in "qkv")
        self.gamma = nn.Parameter(torch.zeros(1))
        self.scale = (ch // 2) ** -0.5

    def forward(self, x):
        b, c, h, w = x.shape
        q = self.q(x).flatten(2).transpose(1, 2)           # b, hw, c/2
        k = self.k(x).flatten(2)                            # b, c/2, hw
        v = self.v(x).flatten(2).transpose(1, 2)            # b, hw, c
        att = torch.softmax(torch.matmul(q, k) * self.scale, dim=-1)
        out = torch.matmul(att, v).transpose(1, 2).reshape(b, c, h, w)
        return x + self.gamma * out


class Down(nn.Sequential):
    def __init__(self, cin, cout):
        super().__init__(nn.Conv2d(cin, cout, 4, 2, 1), nn.InstanceNorm2d(cout, affine=True), nn.LeakyReLU(0.2), ResBlock(cout))


class Up(nn.Module):
    def __init__(self, cin, cskip, cout):
        super().__init__()
        self.up = nn.Upsample(scale_factor=2, mode="nearest")   # export-friendly at any input size
        self.conv = nn.Conv2d(cin + cskip, cout, 3, padding=1)
        self.post = nn.Sequential(nn.InstanceNorm2d(cout, affine=True), nn.LeakyReLU(0.2), ResBlock(cout))

    def forward(self, x, skip):
        return self.post(self.conv(torch.cat([self.up(x), skip], 1)))


class Generator(nn.Module):
    """input [B,4,H,W] (sketch RGB + noise) in [-1,1]  ->  output [B,3,H,W] in [-1,1]. H,W multiples of 32."""

    def __init__(self, base=64, attention=True):
        super().__init__()
        c = [base, base * 2, base * 4, base * 8, base * 8]       # 128, 64, 32, 16, 8 at 256 input
        self.stem = nn.Sequential(nn.Conv2d(4, base, 3, padding=1), nn.LeakyReLU(0.2), ResBlock(base))
        self.d1, self.d2, self.d3, self.d4, self.d5 = (Down(a, b) for a, b in zip([base] + c[:-1], c))
        self.mid = nn.Sequential(ResBlock(c[4]), SelfAttention(c[4]) if attention else nn.Identity(), ResBlock(c[4]))
        self.u4 = Up(c[4], c[3], c[3])
        self.u3 = Up(c[3], c[2], c[2])
        self.u2 = Up(c[2], c[1], c[1])
        self.u1 = Up(c[1], c[0], c[0])
        self.u0 = Up(c[0], base, base)
        self.head = nn.Conv2d(base, 3, 3, padding=1)

    def forward(self, x):
        s0 = self.stem(x)
        s1 = self.d1(s0); s2 = self.d2(s1); s3 = self.d3(s2); s4 = self.d4(s3); s5 = self.d5(s4)
        m = self.mid(s5)
        y = self.u4(m, s4); y = self.u3(y, s3); y = self.u2(y, s2); y = self.u1(y, s1); y = self.u0(y, s0)
        return torch.tanh(self.head(y))


class PatchD(nn.Module):
    def __init__(self, cin=6, base=64):
        super().__init__()
        sn = spectral_norm
        self.layers = nn.ModuleList([
            nn.Sequential(sn(nn.Conv2d(cin, base, 4, 2, 1)), nn.LeakyReLU(0.2)),
            nn.Sequential(sn(nn.Conv2d(base, base * 2, 4, 2, 1)), nn.LeakyReLU(0.2)),
            nn.Sequential(sn(nn.Conv2d(base * 2, base * 4, 4, 2, 1)), nn.LeakyReLU(0.2)),
            nn.Sequential(sn(nn.Conv2d(base * 4, base * 8, 4, 1, 1)), nn.LeakyReLU(0.2)),
            sn(nn.Conv2d(base * 8, 1, 4, 1, 1)),
        ])

    def forward(self, x):
        feats = []
        for layer in self.layers:
            x = layer(x)
            feats.append(x)
        return feats[-1], feats[:-1]


class MultiD(nn.Module):
    def __init__(self, scales=3):
        super().__init__()
        self.ds = nn.ModuleList(PatchD() for _ in range(scales))

    def forward(self, sketch, image):
        x = torch.cat([sketch, image], 1)
        outs = []
        for d in self.ds:
            outs.append(d(x))
            x = F.avg_pool2d(x, 3, 2, 1, count_include_pad=False)
        return outs


class VGGLoss(nn.Module):
    def __init__(self):
        super().__init__()
        from torchvision.models import VGG19_Weights, vgg19
        feats = vgg19(weights=VGG19_Weights.IMAGENET1K_V1).features.eval()
        for p in feats.parameters():
            p.requires_grad_(False)
        self.slices = nn.ModuleList([feats[:4], feats[4:9], feats[9:18], feats[18:27]])
        self.register_buffer("mean", torch.tensor([0.485, 0.456, 0.406]).view(1, 3, 1, 1))
        self.register_buffer("std", torch.tensor([0.229, 0.224, 0.225]).view(1, 3, 1, 1))

    def forward(self, a, b):
        a, b = ((a + 1) / 2 - self.mean) / self.std, ((b + 1) / 2 - self.mean) / self.std
        loss = 0.0
        for s in self.slices:
            a, b = s(a), s(b)
            loss = loss + F.l1_loss(a, b)
        return loss


# --------------------------------------------------------------------------- data
def edge_map(img):
    """img: [3,H,W] in [-1,1] -> a rough hand-drawn-looking sketch [3,H,W] in [-1,1] (ink = -1, paper = +1)."""
    g = (img * 0.5 + 0.5).mean(0, keepdim=True)[None]                       # 1,1,H,W
    g = F.avg_pool2d(F.pad(g, (1, 1, 1, 1), mode="replicate"), 3, 1)        # light blur
    g = F.pad(g, (1, 1, 1, 1), mode="replicate")                             # replicate, so the image border is not an "edge"
    kx = torch.tensor([[-1., 0, 1], [-2, 0, 2], [-1, 0, 1]]).view(1, 1, 3, 3)
    mag = torch.hypot(F.conv2d(g, kx), F.conv2d(g, kx.transpose(2, 3)))
    g = g[..., 1:-1, 1:-1]
    ref = torch.quantile(mag.flatten(), 0.98).clamp_min(1e-6)
    lo = random.uniform(0.08, 0.35)                                          # random sensitivity
    ink = ((mag / ref - lo) / 0.25).clamp(0, 1)
    ink = (ink > 0.5).float()
    t = random.choice([1, 1, 2, 3, 4])                                       # random stroke thickness
    if t > 1:
        ink = F.max_pool2d(ink, t, 1, t // 2)[..., : g.shape[2], : g.shape[3]]
    keep = (torch.rand(1, 1, g.shape[2] // 16, g.shape[3] // 16) > random.uniform(0.0, 0.25)).float()
    ink = ink * F.interpolate(keep, size=ink.shape[2:], mode="nearest")      # drop some fragments
    sketch = 1 - 2 * ink[0]                                                  # 1,H,W
    return sketch.expand(3, -1, -1).contiguous()


class Photos(Dataset):
    def __init__(self, folder, paired):
        exts = ("jpg", "jpeg", "png", "webp", "bmp")
        self.files = sorted(f for e in exts for f in glob.glob(os.path.join(folder, "**", f"*.{e}"), recursive=True))
        if not self.files:
            raise SystemExit(f"no images found under {folder}")
        self.paired = paired

    def __len__(self):
        return len(self.files)

    def __getitem__(self, i):
        im = Image.open(self.files[i]).convert("RGB")
        sketch = None
        if self.paired:
            w, h = im.size
            sketch_im, im = im.crop((0, 0, w // 2, h)), im.crop((w // 2, 0, w, h))
        # random square crop, resize, flip
        w, h = im.size
        s = int(min(w, h) * random.uniform(0.7, 1.0))
        x, y = random.randint(0, w - s), random.randint(0, h - s)
        flip = random.random() < 0.5
        def prep(p):
            p = p.crop((x, y, x + s, y + s)).resize((SIZE, SIZE), Image.BICUBIC)
            if flip:
                p = p.transpose(Image.FLIP_LEFT_RIGHT)
            return torch.from_numpy(np.asarray(p, dtype=np.float32) / 127.5 - 1).permute(2, 0, 1)
        if self.paired:
            photo = prep(im)
            sketch_im = sketch_im.resize(im.size, Image.BICUBIC)
            sketch = prep(sketch_im)
        else:
            photo = prep(im)
            sketch = edge_map(photo)
        return sketch, photo


# --------------------------------------------------------------------------- training
def hinge_d(real_outs, fake_outs):
    return sum(F.relu(1 - r[0]).mean() + F.relu(1 + f[0]).mean() for r, f in zip(real_outs, fake_outs))


def hinge_g(fake_outs):
    return -sum(f[0].mean() for f in fake_outs)


def feature_match(real_outs, fake_outs):
    loss, n = 0.0, 0
    for r, f in zip(real_outs, fake_outs):
        for a, b in zip(r[1], f[1]):
            loss = loss + F.l1_loss(b, a.detach()); n += 1
    return loss / max(n, 1)


@torch.no_grad()
def ema_update(ema, model, decay):
    for pe, pm in zip(ema.parameters(), model.parameters()):
        pe.mul_(decay).add_(pm.detach(), alpha=1 - decay)


def save_samples(path, G, sketch, photo, noise):
    G.eval()
    with torch.no_grad():
        outs = [G(torch.cat([sketch, torch.randn_like(noise)], 1)) for _ in range(2)]
    G.train()
    rows = torch.cat([sketch, photo] + outs, 3)      # sketch | real | two different noise draws
    grid = torch.cat(list(rows[:4]), 1)              # stack 4 examples
    arr = ((grid.clamp(-1, 1) + 1) * 127.5).byte().permute(1, 2, 0).cpu().numpy()
    Image.fromarray(arr).save(path)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--data", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--paired", action="store_true")
    ap.add_argument("--steps", type=int, default=60000)
    ap.add_argument("--batch", type=int, default=16)
    ap.add_argument("--lr", type=float, default=2e-4)
    ap.add_argument("--base", type=int, default=64, help="generator width; 48 gives a smaller, faster model for phones")
    ap.add_argument("--l1", type=float, default=50.0)
    ap.add_argument("--fm", type=float, default=10.0)
    ap.add_argument("--vgg", type=float, default=10.0, help="perceptual loss weight; 0 turns it off (and skips the VGG download)")
    ap.add_argument("--ms", type=float, default=1.0, help="mode-seeking weight (diversity from the noise input); 0 turns it off")
    ap.add_argument("--no-attention", action="store_true")
    ap.add_argument("--ema", type=float, default=0.999)
    ap.add_argument("--sample-every", type=int, default=1000)
    ap.add_argument("--workers", type=int, default=4)
    ap.add_argument("--resume", action="store_true")
    ap.add_argument("--device", default="cuda" if torch.cuda.is_available() else "cpu")
    args = ap.parse_args()

    dev = torch.device(args.device)
    os.makedirs(os.path.join(args.out, "samples"), exist_ok=True)
    G = Generator(args.base, not args.no_attention).to(dev)
    D = MultiD().to(dev)
    Gema = copy.deepcopy(G).eval()
    for p in Gema.parameters():
        p.requires_grad_(False)
    oG = torch.optim.Adam(G.parameters(), args.lr, betas=(0.5, 0.999))
    oD = torch.optim.Adam(D.parameters(), args.lr, betas=(0.5, 0.999))
    vgg = VGGLoss().to(dev) if args.vgg > 0 else None

    step, ck = 0, os.path.join(args.out, "ckpt.pt")
    if args.resume and os.path.exists(ck):
        s = torch.load(ck, map_location=dev)
        G.load_state_dict(s["G"]); D.load_state_dict(s["D"]); Gema.load_state_dict(s["Gema"])
        oG.load_state_dict(s["oG"]); oD.load_state_dict(s["oD"]); step = s["step"]
        print("resumed at step", step)

    data = DataLoader(Photos(args.data, args.paired), args.batch, shuffle=True, num_workers=args.workers, drop_last=True, persistent_workers=args.workers > 0)
    print(f"{len(data.dataset)} images, generator {sum(p.numel() for p in G.parameters()) / 1e6:.1f}M params, device {dev}")
    # the linear lr decay over the second half keeps the late training from jittering
    sched = lambda st: 1.0 if st < args.steps // 2 else max(0.0, 2.0 * (1 - st / args.steps))

    while step < args.steps:
        for sketch, photo in data:
            if step >= args.steps:
                break
            sketch, photo = sketch.to(dev), photo.to(dev)
            for o in (oG, oD):
                for g in o.param_groups:
                    g["lr"] = args.lr * sched(step)
            z1 = torch.randn(sketch.shape[0], 1, SIZE, SIZE, device=dev)
            z2 = torch.randn_like(z1)

            # --- discriminator
            with torch.no_grad():
                fake = G(torch.cat([sketch, z1], 1))
            lossD = hinge_d(D(sketch, photo), D(sketch, fake))
            oD.zero_grad(set_to_none=True); lossD.backward(); oD.step()

            # --- generator
            fake = G(torch.cat([sketch, z1], 1))
            fake_outs, real_outs = D(sketch, fake), D(sketch, photo)
            lossG = hinge_g(fake_outs) + args.fm * feature_match(real_outs, fake_outs) + args.l1 * F.l1_loss(fake, photo)
            if vgg is not None:
                lossG = lossG + args.vgg * vgg(fake, photo)
            if args.ms > 0:
                fake2 = G(torch.cat([sketch, z2], 1))
                ratio = (fake2 - fake).abs().mean() / (z2 - z1).abs().mean()
                lossG = lossG + args.ms * (1.0 / (ratio + 1e-5)).clamp(max=20.0)
            oG.zero_grad(set_to_none=True); lossG.backward(); oG.step()
            ema_update(Gema, G, args.ema)
            step += 1

            if step % 100 == 0:
                print(f"step {step}/{args.steps}  D {lossD.item():.3f}  G {lossG.item():.3f}", flush=True)
            if step % args.sample_every == 0 or step == args.steps:
                save_samples(os.path.join(args.out, "samples", f"{step:06d}.png"), Gema, sketch[:4], photo[:4], z1[:4])
                torch.save({"G": G.state_dict(), "D": D.state_dict(), "Gema": Gema.state_dict(), "oG": oG.state_dict(),
                            "oD": oD.state_dict(), "step": step, "base": args.base, "attention": not args.no_attention}, ck)
    print("done. next: python3 pix2pix/tools/export_onnx.py", ck)


if __name__ == "__main__":
    main()
