#!/bin/sh
set -eu
mkdir -p dist
cd ../codemirror-helix
pnpm exec esbuild --format=esm --platform=neutral --bundle --packages=external \
  --define:process.env.NODE_ENV='"production"' --outfile=../codemirror-helix-cm6/dist/wasm.js src/wasm.ts
pnpm exec tsc --noEmit false --declaration --emitDeclarationOnly \
  --outDir ../codemirror-helix-cm6/dist --rootDir src --stripInternal
