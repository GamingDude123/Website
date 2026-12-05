---
name: verify
description: How to run and drive this static site (esp. pix2pix/) in a real browser to check a change.
---

Static site, no build. Serve the repo root and open pages in Chromium (Playwright is preinstalled in cloud sessions).

- Serve: `python3 -m http.server 8000` in the repo root (the AI page needs http://localhost, not file://).
- Pages: `pix2pix/index.html` (small model, runs on wasm with the placeholder model), `pix2pix/anything.html` (SD-Turbo, needs WebGPU).
- Bootstrap/jQuery come from a CDN, so in a sandbox without internet the pages render unstyled; that is not a bug.
- No GPU in the sandbox. Headless Chromium has only software WebGPU (flags: `--enable-unsafe-webgpu --enable-features=Vulkan --use-angle=swiftshader --use-webgpu-adapter=swiftshader --ignore-gpu-blocklist`), which lacks `shader-f16`.
  `anything.html` refuses to run there (a clear notice, by design). `?force` skips the check; the models then load but every picture comes back blank and the page shows an error. So the picture quality cannot be judged in a sandbox.
- To drive the AI page's UI without a GPU, replace `window.Worker` with a stand-in via `page.addInitScript` and fake `navigator.gpu.requestAdapter` to report `shader-f16`.
- To judge picture quality, run the real models on CPU (onnxruntime, ~1 minute per picture); model files come from `?modelBase=` (default Hugging Face `schmuell/sd-turbo-ort-web`, 2.6 GB).
- Cache Storage only keeps the 2.6 GB download in a normal browser profile (use `launchPersistentContext`); a plain Playwright context re-downloads every time.
- Heavy runs compete for memory: don't run the CPU renderer and a software-WebGPU page at the same time (the OOM killer ends one of them).
