import load from "tesseract.js-core/tesseract-core-lstm.js";
import { readRegions } from "../detect/recognition.js";

async function asset(name: string) {
  const response = await fetch(chrome.runtime.getURL(`ocr/${name}`));
  if (!response.ok || !response.body) throw new Error("OCR resource unavailable");
  return response;
}

async function createEngine() {
  const wasmBinary = await (await asset("core.wasm")).arrayBuffer();
  const core = await load({ wasmBinary, TesseractProgress() {}, printErr() {} });
  const loaded = new Set<string>();
  async function recognize(languages: string[], mode: number, width: number, height: number) {
    for (const lang of languages) {
      if (loaded.has(lang)) continue;
      const stream = (await asset(`${lang}.traineddata.gz`)).body!.pipeThrough(new DecompressionStream("gzip"));
      core.FS.writeFile(`/${lang}.traineddata`, new Uint8Array(await new Response(stream).arrayBuffer()));
      loaded.add(lang);
    }
    const api = new core.TessBaseAPI();
    try {
      if (api.Init("/", languages.join("+"), 1) !== 0) throw new Error("OCR initialization failed");
      api.SetPageSegMode(mode);
      api.SetImageFile(0, 0);
      api.SetSourceResolution(150);
      if (api.Recognize(null) !== 0) throw new Error("OCR processing failed");
      return readRegions(api.GetTSVText(0), width, height, mode === 5);
    } finally {
      api.End();
      core.destroy(api);
    }
  }
  return async (bytes: Uint8Array, width: number, height: number) => {
    core.FS.writeFile("/input", bytes);
    try {
      const latin = await recognize(["eng"], 11, width, height);
      if (latin.length) return latin;
      const eastAsian = await recognize(["jpn", "chi_sim", "kor"], 11, width, height);
      if (eastAsian.length) return eastAsian;
      return await recognize(["jpn_vert"], 5, width, height);
    } finally { core.FS.unlink("/input"); }
  };
}

let engine: Awaited<ReturnType<typeof createEngine>> | undefined;
let idle: ReturnType<typeof setTimeout> | undefined;
let tail = Promise.resolve();

/** The WASM filesystem has one input slot. Limit the raster before native
 * decoding and serialize access across frames without retaining page pixels. */
export function recognizeLocal(dataUrl: string) {
  const task = tail.then(async () => {
    clearTimeout(idle);
    try {
      const raw = atob(dataUrl.slice(dataUrl.indexOf(",") + 1));
      const bytes = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
      const header = new DataView(bytes.buffer);
      const width = header.getUint32(16), height = header.getUint32(20);
      if (header.getUint32(12) !== 0x49484452 || !width || !height || width > 2400 ||
          height > 2400 || width * height > 4_000_000) throw new Error("Invalid OCR dimensions");
      engine ??= await createEngine();
      return await engine(bytes, width, height);
    } catch (error) {
      engine = undefined;
      throw error;
    } finally { idle = setTimeout(() => { engine = undefined; }, 20_000); }
  });
  tail = task.then(() => {}, () => {});
  return task;
}
