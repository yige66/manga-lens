import { build } from "esbuild";
import { cp, mkdir } from "node:fs/promises";

const outdir = "dist";
await mkdir(outdir, { recursive: true });

await Promise.all([
  build({ entryPoints: ["src/content/index.ts"], bundle: true, format: "iife", platform: "browser", target: "es2022", loader: { ".css": "text" }, outfile: `${outdir}/content.js` }),
  build({ entryPoints: ["src/content/detect-worker.ts"], bundle: true, format: "iife", platform: "browser", target: "es2022", outfile: `${outdir}/detect-worker.js` }),
  build({ entryPoints: ["src/content/main-world.ts"], bundle: true, format: "iife", platform: "browser", target: "es2022", outfile: `${outdir}/main-world.js` }),
  // The bundled core includes an unreachable Node-only loader.
  build({ entryPoints: ["src/background/index.ts"], bundle: true, format: "esm", platform: "browser", target: "es2022", external: ["fs", "path"], outfile: `${outdir}/background.js` }),
  build({ entryPoints: ["src/popup/index.ts"], bundle: true, format: "iife", platform: "browser", target: "es2022", outfile: `${outdir}/popup.js` }),
  build({ entryPoints: ["src/options/index.ts"], bundle: true, format: "iife", platform: "browser", target: "es2022", outfile: `${outdir}/options.js` })
]);

await Promise.all([
  cp("node_modules/tesseract.js-core/tesseract-core-lstm.wasm", `${outdir}/ocr/core.wasm`),
  cp("node_modules/tesseract.js-core/LICENSE", `${outdir}/ocr/LICENSE`),
  ...["eng", "jpn", "jpn_vert", "chi_sim", "kor"].map(lang =>
    cp(`node_modules/@tesseract.js-data/${lang}/4.0.0_best_int/${lang}.traineddata.gz`, `${outdir}/ocr/${lang}.traineddata.gz`)),
  cp("manifest.json", `${outdir}/manifest.json`),
  cp("src/content/content.css", `${outdir}/content.css`),
  cp("src/popup/popup.html", `${outdir}/popup.html`),
  cp("src/options/options.html", `${outdir}/options.html`),
  cp("src/ui/tokens.css", `${outdir}/tokens.css`),
  cp("src/ui/controls.css", `${outdir}/controls.css`),
  cp("src/assets/brand", `${outdir}/assets/brand`, { recursive: true }),
  cp("assets/fonts", `${outdir}/fonts`, { recursive: true })
]);
console.log(`built ${outdir}`);
