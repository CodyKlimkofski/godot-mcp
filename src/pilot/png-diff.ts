import { inflateSync } from "node:zlib";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export interface DecodedPng {
  width: number;
  height: number;
  rgba: Uint8Array;
}

export interface PngDiffResult {
  width: number;
  height: number;
  expectedWidth: number;
  expectedHeight: number;
  dimensionMismatch: boolean;
  diffPixels: number;
  totalPixels: number;
  diffRatio: number;
  meanAbsDiff: number;
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

export function decodePng(buf: Buffer): DecodedPng {
  if (buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error("Invalid PNG header");
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idatChunks: Buffer[] = [];

  while (offset + 8 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString("ascii");
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buf.length) {
      throw new Error(`Truncated PNG chunk "${type}"`);
    }

    if (type === "IHDR") {
      if (length < 13) throw new Error("Invalid PNG IHDR length");
      width = buf.readUInt32BE(dataStart);
      height = buf.readUInt32BE(dataStart + 4);
      bitDepth = buf.readUInt8(dataStart + 8);
      colorType = buf.readUInt8(dataStart + 9);
      const compression = buf.readUInt8(dataStart + 10);
      const filter = buf.readUInt8(dataStart + 11);
      interlace = buf.readUInt8(dataStart + 12);
      if (compression !== 0 || filter !== 0) {
        throw new Error(`Unsupported PNG compression/filter (${compression}/${filter})`);
      }
      if (bitDepth !== 8) {
        throw new Error(`Unsupported PNG bit depth: ${bitDepth} (expected 8)`);
      }
      if (interlace !== 0) {
        throw new Error("Interlaced PNG images are not supported");
      }
    } else if (type === "IDAT") {
      idatChunks.push(buf.subarray(dataStart, dataEnd));
    } else if (type === "IEND") {
      break;
    }

    offset = dataEnd + 4;
  }

  if (width <= 0 || height <= 0) {
    throw new Error("PNG missing valid IHDR dimensions");
  }

  let bpp: number;
  switch (colorType) {
    case 0: // Grayscale
      bpp = 1;
      break;
    case 2: // RGB
      bpp = 3;
      break;
    case 4: // Grayscale + Alpha
      bpp = 2;
      break;
    case 6: // RGBA
      bpp = 4;
      break;
    default:
      throw new Error(`Unsupported PNG color type: ${colorType} (expected 0, 2, 4, or 6)`);
  }

  const stride = width * bpp;
  const raw = inflateSync(Buffer.concat(idatChunks));
  const expectedLen = (stride + 1) * height;
  if (raw.length < expectedLen) {
    throw new Error(`Inflated PNG data too short (${raw.length} < ${expectedLen})`);
  }

  const unfiltered = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const filterType = raw[y * (stride + 1)];
    const rowIn = y * (stride + 1) + 1;
    const rowOut = y * stride;
    const prevOut = (y - 1) * stride;

    for (let x = 0; x < stride; x++) {
      const byte = raw[rowIn + x];
      const left = x >= bpp ? unfiltered[rowOut + x - bpp] : 0;
      const up = y > 0 ? unfiltered[prevOut + x] : 0;
      const upLeft = y > 0 && x >= bpp ? unfiltered[prevOut + x - bpp] : 0;

      let value: number;
      switch (filterType) {
        case 0: // None
          value = byte;
          break;
        case 1: // Sub
          value = (byte + left) & 0xff;
          break;
        case 2: // Up
          value = (byte + up) & 0xff;
          break;
        case 3: // Average
          value = (byte + ((left + up) >> 1)) & 0xff;
          break;
        case 4: // Paeth
          value = (byte + paethPredictor(left, up, upLeft)) & 0xff;
          break;
        default:
          throw new Error(`Unsupported PNG scanline filter type: ${filterType}`);
      }
      unfiltered[rowOut + x] = value;
    }
  }

  const rgba = new Uint8Array(width * height * 4);
  if (colorType === 6) {
    rgba.set(unfiltered);
  } else if (colorType === 2) {
    for (let i = 0, j = 0; i < width * height; i++, j += 3) {
      const o = i * 4;
      rgba[o] = unfiltered[j];
      rgba[o + 1] = unfiltered[j + 1];
      rgba[o + 2] = unfiltered[j + 2];
      rgba[o + 3] = 255;
    }
  } else if (colorType === 0) {
    for (let i = 0; i < width * height; i++) {
      const g = unfiltered[i];
      const o = i * 4;
      rgba[o] = g;
      rgba[o + 1] = g;
      rgba[o + 2] = g;
      rgba[o + 3] = 255;
    }
  } else {
    // colorType === 4: grayscale + alpha
    for (let i = 0, j = 0; i < width * height; i++, j += 2) {
      const g = unfiltered[j];
      const o = i * 4;
      rgba[o] = g;
      rgba[o + 1] = g;
      rgba[o + 2] = g;
      rgba[o + 3] = unfiltered[j + 1];
    }
  }

  return { width, height, rgba };
}

export function comparePngBuffers(
  actualBuf: Buffer,
  expectedBuf: Buffer,
  opts?: { channelTolerance?: number },
): PngDiffResult {
  const actual = decodePng(actualBuf);
  const expected = decodePng(expectedBuf);
  const totalPixels = Math.max(actual.width * actual.height, expected.width * expected.height);

  if (actual.width !== expected.width || actual.height !== expected.height) {
    return {
      width: actual.width,
      height: actual.height,
      expectedWidth: expected.width,
      expectedHeight: expected.height,
      dimensionMismatch: true,
      diffPixels: totalPixels,
      totalPixels,
      diffRatio: 1,
      meanAbsDiff: 255,
    };
  }

  const tolerance = opts?.channelTolerance ?? 4;
  let diffPixels = 0;
  let totalAbsDiff = 0;
  const count = actual.width * actual.height;

  for (let i = 0; i < count; i++) {
    const o = i * 4;
    const dr = Math.abs(actual.rgba[o] - expected.rgba[o]);
    const dg = Math.abs(actual.rgba[o + 1] - expected.rgba[o + 1]);
    const db = Math.abs(actual.rgba[o + 2] - expected.rgba[o + 2]);
    const da = Math.abs(actual.rgba[o + 3] - expected.rgba[o + 3]);
    totalAbsDiff += dr + dg + db + da;
    if (dr > tolerance || dg > tolerance || db > tolerance || da > tolerance) {
      diffPixels++;
    }
  }

  return {
    width: actual.width,
    height: actual.height,
    expectedWidth: expected.width,
    expectedHeight: expected.height,
    dimensionMismatch: false,
    diffPixels,
    totalPixels: count,
    diffRatio: count > 0 ? diffPixels / count : 0,
    meanAbsDiff: count > 0 ? totalAbsDiff / (count * 4) : 0,
  };
}
