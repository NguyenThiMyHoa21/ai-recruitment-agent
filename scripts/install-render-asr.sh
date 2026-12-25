#!/usr/bin/env bash
set -euo pipefail

[[ ${RENDER:-} == true ]] || exit 0

runtime=backend/.speech-runtime
model=sherpa-onnx-zipformer-vi-30M-int8-2026-02-09
mkdir -p "$runtime"
python3 -m pip install --disable-pip-version-check --only-binary=:all: \
    --target "$runtime/render-deps" sherpa-onnx==2.0.4 numpy \
    'av==16.1.0; python_version < "3.12"' \
    'av==19.1.0; python_version >= "3.12"'

archive=$(mktemp)
trap 'rm -f "$archive"' EXIT
curl --fail --silent --show-error --location --retry 2 --max-time 120 \
    "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/$model.tar.bz2" \
    --output "$archive"
printf '%s  %s\n' da8b637947091829d7ee9eda23da2a4ec7caa399233a3f4e34eb719fb2ea6b9b "$archive" | sha256sum -c -
tar -xjf "$archive" -C "$runtime" \
    "$model/tokens.txt" "$model/encoder.int8.onnx" "$model/decoder.onnx" "$model/joiner.int8.onnx"
