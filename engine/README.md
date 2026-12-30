# CRDT engine

## Prerequisites

- A C++20 compiler (GCC or Clang, plus a build generator such as Make or Ninja)
- CMake 3.20 or newer, including CTest
- Emscripten SDK with `em++` available on `PATH` for WebAssembly builds

To activate Emscripten from an SDK checkout:

```sh
source /path/to/emsdk/emsdk_env.sh
```

## Native build and test

From the repository root:

```sh
cmake -S engine -B engine/build
cmake --build engine/build --parallel
ctest --test-dir engine/build --output-on-failure
```

`fuzz_convergence` is registered with CTest. To run only that test:

```sh
ctest --test-dir engine/build --output-on-failure -R '^fuzz_convergence$'
```

You can also run the compiled test binary directly:

```sh
./engine/build/fuzz_convergence
```

The fuzz test checks that concurrent operations converge to the same document.

## WebAssembly build

With Emscripten activated, run from the repository root:

```sh
bash engine/build_wasm.sh
```

The script compiles the engine sources and `engine/wasm_bridge.cpp` with `em++`
using `-Iengine/include` and these flags:

```text
-std=c++20 -O3 -flto -Wall -Wextra -Werror
-sMODULARIZE=1 -sEXPORT_ES6=1 -sENVIRONMENT=worker,web
-sALLOW_MEMORY_GROWTH=1 -sINITIAL_MEMORY=2MB
-sEXPORTED_FUNCTIONS='["_malloc","_free"]'
-sEXPORTED_RUNTIME_METHODS='["HEAPU8","HEAPU32"]'
```

This produces an ES6 modularized WebAssembly build for workers and browsers.
The outputs are `crdt_engine.js` and `crdt_engine.wasm` in
`packages/core/src/wasm/`, which the script then copies to
`web/src/worker/wasm/`.
