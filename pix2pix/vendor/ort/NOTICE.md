# vendor/ort

- `ort.all.min.mjs` and `ort-wasm-simd-threaded.jsep.mjs`: unmodified builds of **onnxruntime-web 1.23.0**
  (MIT, Copyright (c) Microsoft Corporation), minus the `sourceMappingURL` comment.
- Why `ort.all` and not `ort.webgpu`: in 1.23.0 the `ort.webgpu.min.mjs` build needs a different WebAssembly file
  (the "asyncify" one). `ort.all.min.mjs` pairs with the "jsep" files, which are the ones `dj/` already ships.
- The matching WebAssembly runtime, `ort-wasm-simd-threaded.jsep.wasm` (23 MB), is not duplicated here: it is the
  same file already in `dj/vendor/separator/ort/`, and the workers in `js/` point at that copy.
