import { afterEach, expect, it, vi } from "vitest";
import type { ImageEntry } from "../src/content/image-entry.js";
import { readImage } from "../src/content/image-pixels.js";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function setup(url: string) {
  const entry = {
    element: { currentSrc: url, naturalWidth: 1, naturalHeight: 1, complete: true, dataset: {}, isConnected: true },
    generation: 0, state: {}
  } as unknown as ImageEntry;
  const pixels = { width: 1, height: 1, data: new Uint8ClampedArray(4) };
  const getImageData = vi.fn(() => pixels);
  const drawImage = vi.fn();
  vi.stubGlobal("document", { createElement: () => ({ getContext: () => ({ drawImage, getImageData }) }) });
  const sendMessage = vi.fn();
  vi.stubGlobal("chrome", { runtime: { sendMessage } });
  return { entry, pixels, drawImage, getImageData, sendMessage };
}

function tainted(): never { throw new DOMException("Tainted canvas", "SecurityError"); }

it("retains sparse lettering between white page sample points", async () => {
  const { entry, pixels, getImageData } = setup("https://reader.test/sparse.png");
  const data = new Uint8ClampedArray(128 * 128 * 4).fill(255);
  for (let y = 12; y < 22; y++) for (const x of [12, 16, 20, 24, 28]) data.fill(0, (128*y+x)*4, (128*y+x)*4+3);
  Object.assign(pixels, { width: 128, height: 128, data });
  Object.assign(entry.element, { naturalWidth: 128, naturalHeight: 128 });
  getImageData.mockReturnValue(pixels);
  expect((await readImage(entry)).imageData.width).toBe(128);
});

it("waits for decode before drawing an incomplete image", async () => {
  const { entry, drawImage } = setup("https://reader.test/loading.png");
  let finish!: () => void;
  const decoding = new Promise<void>(resolve => { finish = resolve; });
  Object.assign(entry.element, { complete: false, decode: () => decoding });
  const reading = readImage(entry);
  expect(drawImage).not.toHaveBeenCalled();
  finish();
  await reading;
  expect(drawImage).toHaveBeenCalledOnce();
});

it("warns on white frames from canvas or fetch and retries without caching them", async () => {
  const { entry, pixels, getImageData, sendMessage } = setup("https://reader.test/blank.png");
  pixels.data.fill(255);
  await expect(readImage(entry)).rejects.toThrow("IMAGE_BLANK");
  expect(entry.state.warning).toBe("IMAGE_BLANK");
  sendMessage.mockResolvedValue({ ok: true, payload: { base64: "/9j/4A==" } });
  vi.stubGlobal("createImageBitmap", async () => ({ width: 1, height: 1, close: vi.fn() }));
  getImageData.mockImplementationOnce(tainted);
  await expect(readImage(entry)).rejects.toThrow("IMAGE_BLANK");
  expect(entry.state.warning).toBe("IMAGE_BLANK");
  getImageData.mockImplementationOnce(tainted);
  pixels.data[0] = 0;
  await readImage(entry);
  expect(sendMessage).toHaveBeenCalledTimes(2);
  expect(entry.state.warning).toBeUndefined();
});

it("warns without drawing if width is still zero after the 8s decode timeout", async () => {
  vi.useFakeTimers();
  const { entry, drawImage } = setup("https://reader.test/timeout.png");
  Object.assign(entry.element, { naturalWidth: 0, decode: () => new Promise<void>(() => {}) });
  const reading = readImage(entry);
  await vi.advanceTimersByTimeAsync(7999);
  expect(entry.state.warning).toBeUndefined();
  const rejection = expect(reading).rejects.toThrow("IMAGE_NOT_READY");
  await vi.advanceTimersByTimeAsync(1);
  await rejection;
  expect(entry.state.warning).toBe("IMAGE_NOT_READY");
  expect(drawImage).not.toHaveBeenCalled();
});

it("recovers tainted pixels from worker bytes and reuses them by URL", async () => {
  const url = "https://reader.test/chapter-1/page-01.jpg";
  const { entry, pixels, drawImage, getImageData, sendMessage } = setup(url);
  getImageData.mockImplementationOnce(tainted).mockImplementationOnce(() => pixels).mockImplementationOnce(tainted);
  sendMessage.mockResolvedValue({ ok: true, payload: { base64: "/9j/4A==" } });
  const bitmap = { width: 1, height: 1, close: vi.fn() };
  const decode = vi.fn(async (_blob: Blob) => bitmap);
  vi.stubGlobal("createImageBitmap", decode);

  expect((await readImage(entry)).imageData).toBe(pixels);
  expect((await readImage({ ...entry, element: { ...entry.element } })).imageData).toBe(pixels);
  expect(sendMessage).toHaveBeenCalledWith({ type: "fetchImage", url });
  expect(sendMessage).toHaveBeenCalledTimes(1);
  expect(new Uint8Array(await decode.mock.calls[0][0].arrayBuffer())).toEqual(Uint8Array.of(255, 216, 255, 224));
  expect(drawImage).toHaveBeenNthCalledWith(2, bitmap, 0, 0);
  expect(bitmap.close).toHaveBeenCalledOnce();
});

it("reads a same-origin image without contacting the worker", async () => {
  const { entry, pixels, sendMessage } = setup("https://reader.test/page.png");
  expect((await readImage(entry)).imageData).toBe(pixels);
  expect(sendMessage).not.toHaveBeenCalled();
});

it("marks blocked pixels and limits the diagnostic when the worker fails", async () => {
  const url = "https://cdn.test/blocked.png";
  const { entry, getImageData, sendMessage } = setup(url);
  getImageData.mockImplementation(tainted);
  sendMessage.mockResolvedValue({ ok: false, error: { message: `HTTP 403 ${"x".repeat(600)}` } });
  await expect(readImage(entry)).rejects.toThrow("HTTP 403");
  expect(entry.state.warning).toBe("image-cors-blocked");
  expect(entry.element.dataset.mlErr).toContain(url);
  expect(entry.element.dataset.mlErr).toContain("HTTP 403");
  expect(entry.element.dataset.mlErr).toHaveLength(500);
});
