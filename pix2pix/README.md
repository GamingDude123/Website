# Pix2Pix

Two ways to turn a drawing into a picture, both running in the visitor's browser with nothing uploaded.

- **Draw anything (AI)**, `anything.html`. Draw roughly, pick a style. Optionally type what it is, which helps a lot. It is live: the picture updates as you draw, as fast as your graphics card can make them (untick "Live" to press Make it yourself). Cmd/Ctrl+Z undoes, Cmd/Ctrl+Shift+Z redoes. A real image AI
  (Stable Diffusion's SD-Turbo) makes the picture on the visitor's graphics card.
- **Small model**, `index.html`. A small pix2pix-style network you train yourself. It can only draw the one kind of
  thing it was trained on (cats, shoes, ...). There is no trained one yet, only a placeholder.

Open them from a web server (`pix2pix/anything.html`).

## Draw anything (AI)

How it works: your drawing is encoded into the model's latent space, noise is added, and 2 or 3 denoising steps guided
by the prompt turn it into a picture. "Stay close to my drawing" uses 2 steps, "Let it go further" uses 3. More freedom
means a prettier picture that follows your lines less.

What to expect:

- It makes **illustrations** well (cartoon, pencil, watercolor, painting). With a "photo" style it follows the drawing
  loosely or ignores it. A real fix is a ControlNet model, and none exists in a browser-ready form.
- Colors in the drawing carry over, so painting a blue sky and green grass helps a lot.
- A blank page works too, it is then just text-to-image.

Needs:

- A browser with **WebGPU** (recent Chrome or Edge) and a graphics card with a few GB of memory that supports 16-bit
  shader math (`shader-f16`; most recent cards and drivers do). The page checks this before offering the download and says
  so if it is missing. Open it with `?force` to skip the check (expect blank pictures, see below).
- A **2.7 GB download**, once (2.6 GB picture AI + 89 MB drawing namer). The page loads the files from Hugging Face
  (`schmuell/sd-turbo-ort-web`, `Xenova/clip-vit-base-patch32`) and keeps them
  in the browser's Cache Storage. They are not in this repo. To host them yourself, copy that folder to your own server
  and open the page with `?modelBase=https://your-server/path/` (the folder that contains `unet/`, `vae_decoder/`, ...).
- The model's licence (Stability AI, **non-commercial**). Fine for a personal site, not for one that makes money.

The drawing namer (when you type nothing):

- The picture AI cannot tell what a rough drawing is. On a real drawing (a smiley face) it made a jar with no eyes; given
  the words "smiling cartoon face" the eyes and smile appeared. So when the box is empty, a second AI names the drawing
  first and its name is used as the words. Typing something always wins.
- How: CLIP ViT-B/32 (89 MB, 8-bit, runs on the processor so the graphics card stays free, about 0.2 s per drawing)
  turns the drawing into 512 numbers, and a small classifier (`sd/namer.json`, 0.5 MB) maps them to one of 345 doodle
  classes (cat, house, tree, face, ...). `js/namer.mjs` has the code, `tools/train_namer.py` retrains the classifier.
- How good, measured on 1,500 Quick, Draw! doodles it never saw: the right name comes first 52.6% of the time, in the top
  three 71.9%, in the top five 78.2%. Nothing gets near 95% overall: more training data barely moves it (20 to 40
  doodles per class gave +4.5 points, 47% to 51.5%), and many Quick, Draw! doodles are scribbles nobody could name.
  So the page is honest about how sure it is:

  | how sure | how often | right when it says it |
  |---|---|---|
  | 80% or more: "It looks like ..." | 11% of doodles | 95.6% |
  | 25% to 80%: "Maybe ...?" (used as the subject) | 51% | about 64% |
  | under 25%: "Not sure what this is" (plain subject) | 38% | - |

  Below 80% it shows its top three names as buttons; one tap uses that name. The numbers come from rendered doodles, not
  from drawings made on this page, so expect it to vary. `SURE_PROB` and `MIN_PROB` in `js/namer.mjs` are the two cut-offs.
- It only knows those 345 things. Anything else gets the nearest one or no name; type a few words for those.
- `?clipUrl=none` leaves it out, `?clipUrl=https://.../vision_model_quantized.onnx` serves the model yourself.
- Credits: Quick, Draw! data by Google, CC BY 4.0. CLIP by OpenAI, MIT. ONNX export by Xenova.

Files:

- `anything.html`, `js/anything.js` - the page.
- `js/sd-worker.js` - loads the four models and runs them in a web worker.
- `js/sd-pipeline.mjs` - the pipeline as plain functions (no browser needed, so node can test it).
- `js/clip.mjs` - the prompt tokenizer. `sd/tokenizer/` holds its vocabulary.
- `js/namer.mjs`, `sd/namer.json` - names the drawing when you have not typed what it is (see above).
- `js/fp16.mjs` - half-precision conversion for the VAE encoder.
- `js/modelcache.mjs` - downloads with progress and saves to Cache Storage.
- `js/sketchpad.mjs` - the drawing surface.

## Small model

The page works, but the only model in `models/` is a placeholder (`demo.onnx`). It is not trained, it just blurs your
lines into colors. For real pictures you have to train a model, see below. Until then the page shows a yellow warning.

### Files

- `index.html`, `css/`, `js/app.js` - the page. Sketch canvas, undo, eraser, photo-to-sketch, save.
- `js/worker.js` - runs the model in a web worker so drawing doesn't lag.
- `js/imageops.mjs` - turns canvas pixels into model input and back. Also the photo-to-lines code.
- `vendor/ort/` - onnxruntime-web 1.23.0. It reuses the `.wasm` file from `dj/vendor/separator/ort/`.
- `models/models.json` - the list of models in the menu.
- `tools/train.py`, `tools/export_onnx.py` - training and export.
- `tools/make_demo_model.py` - rebuilds the placeholder.

### Making a real model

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
node pix2pix/test/imageops.test.mjs        # pixel maths for the small model
node pix2pix/test/clip.test.mjs            # prompt tokenizer, half floats, scheduler (vs Hugging Face / diffusers)
node pix2pix/test/browser.test.js          # small-model page in chromium (needs playwright)
node pix2pix/test/anything.browser.test.js # draw-anything page in chromium, AI worker stood in
node pix2pix/test/namer.test.mjs           # drawing namer maths against the Python it was trained with
```

Two more need the SD-Turbo files on disk, so they skip themselves unless you set `SD_DIR`. See the top of each file.

- `sd.pipeline.test.mjs` runs the JavaScript pipeline on the real models (onnxruntime-node, CPU) and compares it with
  the Python reference made by `tools/sd_reference.py`.
- `sd.webgpu.test.js` runs the real page, worker and WebGPU backend in chromium, records the exact inputs, repeats them on
  the CPU and compares the two pictures. Headless chromium's WebGPU is software emulation without `shader-f16`, so the
  page refuses to run there and the test skips (`SD_FORCE=1` runs it anyway, many minutes, and shows the blank result).

What has and hasn't been checked, honestly:

- The tokenizer, scheduler and pipeline match the Python/diffusers reference on the real models.
- The small-model page and the draw-anything page behave correctly in a browser (the latter with a stand-in worker).
- **Not checked on a real graphics card.** The only WebGPU available here was software emulation without `shader-f16`.
  On it, all four models load but return all zeros (a flat gray picture) because the graphics shaders onnxruntime-web
  writes for the 16-bit weights fail to compile ("'f16' type used without 'f16' extension enabled"), while a tiny float32
  test model computes correctly. That is why the page requires `shader-f16` and also rejects a flat result.
  Whether the models give the right picture, how fast, and in how much memory on a real GPU is unknown.
- Things learned about onnxruntime-web 1.23 that the worker depends on: the page must use `ort.all.min.mjs` with the
  shipped jsep runtime (`ort.webgpu.min.mjs` needs a different wasm file), and fixing all five UNet dimensions with
  `freeDimensionOverrides` makes the runtime abort while loading it, so the `steps` dimension is left free.
- The small-model training run is only checked end to end on fake data, and the VGG loss was never exercised.
