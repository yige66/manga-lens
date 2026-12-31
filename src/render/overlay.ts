import type { ImageDataLike } from "../detect/detect.js";

export interface LayerMetrics { togglePixelDiff: number; }

export class LayeredRasterOverlay {
  readonly width: number;
  readonly height: number;
  readonly source: Uint8ClampedArray;
  readonly eraseLayer: Uint8ClampedArray;
  readonly textLayer: Uint8ClampedArray;
  private visible = true;

  constructor(source: ImageDataLike) {
    this.width = source.width;
    this.height = source.height;
    this.source = new Uint8ClampedArray(source.data);
    this.eraseLayer = new Uint8ClampedArray(this.source.length);
    this.textLayer = new Uint8ClampedArray(this.source.length);
  }

  setErasePixel(x: number, y: number, color: [number, number, number, number]): void { this.setLayerPixel(this.eraseLayer, x, y, color); }
  setTextPixel(x: number, y: number, color: [number, number, number, number]): void { this.setLayerPixel(this.textLayer, x, y, color); }
  setVisible(value: boolean): void { this.visible = value; }
  isVisible(): boolean { return this.visible; }
  snapshot(visible = this.visible): Uint8ClampedArray {
    if (!visible) return new Uint8ClampedArray(this.source);
    const output = new Uint8ClampedArray(this.source);
    this.composite(output, this.eraseLayer);
    this.composite(output, this.textLayer);
    return output;
  }
  metrics(): LayerMetrics { const hidden = this.snapshot(false); let diff = 0; for (let i = 0; i < hidden.length; i++) if (hidden[i] !== this.source[i]) diff++; return { togglePixelDiff: diff }; }

  private setLayerPixel(layer: Uint8ClampedArray, x: number, y: number, color: [number, number, number, number]): void { if (x < 0 || y < 0 || x >= this.width || y >= this.height) return; const index = (y * this.width + x) * 4; layer.set(color, index); }
  private composite(output: Uint8ClampedArray, layer: Uint8ClampedArray): void { for (let i = 0; i < layer.length; i += 4) if (layer[i + 3]) { const alpha = layer[i + 3] / 255; output[i] = Math.round(layer[i] * alpha + output[i] * (1 - alpha)); output[i + 1] = Math.round(layer[i + 1] * alpha + output[i + 1] * (1 - alpha)); output[i + 2] = Math.round(layer[i + 2] * alpha + output[i + 2] * (1 - alpha)); output[i + 3] = 255; } }
}
