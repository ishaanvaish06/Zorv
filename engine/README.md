# CRDT engine

The native engine requires a C++20 compiler and CMake 3.20 or newer.

## Native build and test

From the repository root:

```sh
cmake -S engine -B engine/build
cmake --build engine/build --parallel
ctest --test-dir engine/build --output-on-failure
```

The `fuzz_convergence` test is registered with CTest and checks that concurrent
operations converge to the same document.

## WebAssembly build

Install and activate the Emscripten SDK so `em++` is available, then run:

```sh
bash engine/build_wasm.sh
```

The script compiles the engine and bridge as an ES6 modularized WebAssembly
module for workers and browsers, with memory growth enabled. It writes
`crdt_engine.js` and `crdt_engine.wasm` to `packages/core/src/wasm/`, then copies
both files to `web/src/worker/wasm/`.
