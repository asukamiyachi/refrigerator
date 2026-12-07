#!/bin/sh
# PaddleOCR（PP-OCRv5 mobile）のモデルと onnxruntime-web を取得し直す（public/vendor/paddle/ に置く）
# PP-OCRv5 mobile（Apache-2.0）: https://huggingface.co/PaddlePaddle
set -e
cd "$(dirname "$0")"
for m in det rec; do
  curl -fL -o $m.onnx "https://huggingface.co/PaddlePaddle/PP-OCRv5_mobile_${m}_onnx/resolve/main/inference.onnx"
  curl -fL -o $m.yml "https://huggingface.co/PaddlePaddle/PP-OCRv5_mobile_${m}_onnx/resolve/main/inference.yml"
done
# 認識モデルの文字表（rec.yml の character_dict）を JSON にする
node -e "
const s=require('fs').readFileSync('rec.yml','utf8').split('\n');
let i=s.findIndex(l=>l.includes('character_dict'))+1,out=[];
for(;i<s.length&&s[i].startsWith('  -');i++){let v=s[i].slice(4);if(v.startsWith(\"'\")&&v.endsWith(\"'\"))v=v.slice(1,-1).replace(/''/g,\"'\");out.push(v)}
require('fs').writeFileSync('dict.json',JSON.stringify(out));console.log('dict',out.length)"
mkdir -p ort && cd ort
npm pack onnxruntime-web@1.22.0 --silent >/dev/null
tar xzf onnxruntime-web-1.22.0.tgz
cp package/dist/ort.wasm.min.js package/dist/ort-wasm-simd-threaded.wasm package/dist/ort-wasm-simd-threaded.mjs .
rm -rf package onnxruntime-web-1.22.0.tgz
cd .. && rm -f det.yml rec.yml
