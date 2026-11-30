// Self-host the Silero VAD model, audio worklet and onnxruntime wasm under public/vad/
// so the mic works offline and versions always match the installed packages.
import { copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const out = join(here, "..", "public", "vad");
mkdirSync(out, { recursive: true });

const vadDist = dirname(require.resolve("@ricky0123/vad-web/package.json")) + "/dist";
const ortDist = dirname(require.resolve("onnxruntime-web/package.json")) + "/dist";

const files = [
  [vadDist, "silero_vad_v5.onnx"],
  [vadDist, "silero_vad_legacy.onnx"],
  [vadDist, "vad.worklet.bundle.min.js"],
  ...readdirSync(ortDist).filter((f) => f.endsWith(".wasm") || f.endsWith(".mjs")).map((f) => [ortDist, f]),
];
let n = 0;
for (const [dir, f] of files) {
  const src = join(dir, f);
  if (existsSync(src)) {
    copyFileSync(src, join(out, f));
    n++;
  }
}
console.log(`[vad] copied ${n} asset files to public/vad`);
