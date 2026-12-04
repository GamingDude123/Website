# vendor/ort

- `ort.webgpu.min.mjs` and `ort-wasm-simd-threaded.jsep.mjs`: unmodified builds of **onnxruntime-web 1.23.0**
  (MIT, Copyright (c) Microsoft Corporation), minus the `sourceMappingURL` comment.
- The matching WebAssembly runtime, `ort-wasm-simd-threaded.jsep.wasm` (23 MB), is not duplicated here: it is the
  same file already shipped in `dj/vendor/separator/ort/`, and `js/worker.js` points at that copy.
