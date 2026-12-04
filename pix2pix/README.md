# Pix2Pix

Draw a sketch, get a picture back. The model runs in the visitor's browser (onnxruntime-web, on the graphics card
if the browser has WebGPU, on the processor if not). Nothing is uploaded and there is no server.

Open `pix2pix/index.html` from a web server.

## Status

The page works, but the only model in `models/` is a placeholder (`demo.onnx`). It is not trained, it just blurs
your lines into colors. For real pictures you have to train a model, see below. Until then the page shows a
yellow warning.

## Files

- `index.html`, `css/`, `js/app.js` - the page. Sketch canvas, undo, eraser, photo-to-sketch, save.
- `js/worker.js` - runs the model in a web worker so drawing doesn't lag.
- `js/imageops.mjs` - turns canvas pixels into model input and back. Also the photo-to-lines code.
- `vendor/ort/` - onnxruntime-web 1.23.0. It reuses the `.wasm` file from `dj/vendor/separator/ort/`.
- `models/models.json` - the list of models in the menu.
- `tools/train.py`, `tools/export_onnx.py` - training and export.
- `tools/make_demo_model.py` - rebuilds the placeholder.
- `test/` - see Tests.

## Making a real model

You need a GPU. A free Colab one is enough.

1. Collect a folder of photos of one kind of thing (cats, shoes, buildings, a few thousand is a good start).
   You don't have to draw anything, `train.py` makes sketches from the photos.
2. Train:

   ```sh
   pip install torch torchvision pillow numpy onnxruntime
   python3 pix2pix/tools/train.py --data path/to/photos --out runs/cats --steps 60000
   ```

   Look at `runs/cats/samples/` as it goes. Each row is sketch, real photo, then two results with different noise.
   Add `--paired` if your images are already `[sketch | photo]` side by side (the edges2shoes format).

3. Export:

   ```sh
   python3 pix2pix/tools/export_onnx.py runs/cats/ckpt.pt --id cats --name "Cats"
   ```

   This writes `models/cats.onnx`, checks it against PyTorch, and adds it to `models.json`. Reload the page.
   Trained models are listed before the placeholder.

### What is different from the original pix2pix

- The generator gets a noise channel, which the "Randomness" slider controls. A mode-seeking loss makes different
  noise give different pictures. The original mostly gave the same picture every time.
- Training sketches are made rough on purpose (random thickness, dropped line pieces), so the model copes with
  hand-drawn lines and not only clean edge maps.
- Multi-scale discriminator with hinge loss and feature matching, optional VGG loss, and a self-attention layer.
- The exported weights are a moving average of the training weights, which is steadier.

Speed: the generator's cost goes up with the square of `--base`. On this repo's test machine (CPU, no WebGPU) a
`--base 16` model took about 0.6 s per picture. The default `--base 64` is meant for WebGPU and will be slow
(several seconds) on the processor path. If you want it to feel live for everyone, train with `--base 32`.

### Model file format

`input` is `[1, 4, H, W]`: sketch RGB in -1..1 (paper +1, ink -1) and one noise channel. `output` is `[1, 3, H, W]`
in -1..1. H and W must be multiples of 32. Any ONNX file with that shape works, whether or not it came from
`train.py`. Add an entry to `models/models.json` (`sizes` is the square size the page uses).

## Tests

```sh
node pix2pix/test/imageops.test.mjs     # pixel maths, no browser
node pix2pix/test/browser.test.js       # the real page in chromium (needs playwright)
```

The browser test runs the processor path, since headless chromium has no WebGPU. The WebGPU path has not been
tested here.

`train.py` and `export_onnx.py` were run end to end here on a few steps of fake data (train, resume, export, load in
the page), so the code path works. A real training run has not been done, so no real model exists yet and the
picture quality is unknown. The VGG loss was not exercised, because its weights could not be downloaded here.
