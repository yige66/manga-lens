declare module "tesseract.js-core/tesseract-core-lstm.js" {
  interface Api {
    Init(path: string, languages: string, mode: number): number;
    SetPageSegMode(mode: number): void;
    SetImageFile(angle: number, grayscale: number): void;
    SetSourceResolution(dpi: number): void;
    Recognize(monitor: null): number;
    GetTSVText(page: number): string;
    End(): void;
  }
  export default function load(options: {
    wasmBinary: ArrayBuffer; TesseractProgress(): void; printErr(): void;
  }): Promise<{
    FS: { writeFile(name: string, data: Uint8Array): void; unlink(name: string): void };
    TessBaseAPI: new () => Api;
    destroy(api: Api): void;
  }>;
}
