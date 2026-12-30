import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { resolveGameLaunchCommand } from "../../src/godot/locator.js";
import { comparePngBuffers, decodePng } from "../../src/pilot/png-diff.js";

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let j = 0; j < 8; j++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crcBuf]);
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function encodePng(
  width: number,
  height: number,
  pixels: Uint8Array,
  colorType: 2 | 6 = 6,
  filterForRow: (y: number) => 0 | 1 | 2 | 3 | 4 = () => 0,
): Buffer {
  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const filtered = Buffer.alloc((stride + 1) * height);

  for (let y = 0; y < height; y++) {
    const f = filterForRow(y);
    const outStart = y * (stride + 1);
    filtered[outStart] = f;
    for (let x = 0; x < stride; x++) {
      const cur = pixels[y * stride + x];
      const left = x >= bpp ? pixels[y * stride + x - bpp] : 0;
      const up = y > 0 ? pixels[(y - 1) * stride + x] : 0;
      const upLeft = y > 0 && x >= bpp ? pixels[(y - 1) * stride + x - bpp] : 0;
      let val = cur;
      if (f === 1) val = (cur - left) & 0xff;
      else if (f === 2) val = (cur - up) & 0xff;
      else if (f === 3) val = (cur - ((left + up) >> 1)) & 0xff;
      else if (f === 4) val = (cur - paeth(left, up, upLeft)) & 0xff;
      filtered[outStart + 1 + x] = val;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.writeUInt8(8, 8);
  ihdr.writeUInt8(colorType, 9);
  ihdr.writeUInt8(0, 10);
  ihdr.writeUInt8(0, 11);
  ihdr.writeUInt8(0, 12);

  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([
    sig,
    makeChunk("IHDR", ihdr),
    makeChunk("IDAT", deflateSync(filtered)),
    makeChunk("IEND", Buffer.alloc(0)),
  ]);
}

describe("png-diff", () => {
  it("decodes RGBA and RGB PNGs across all 5 scanline filters", () => {
    const w = 4;
    const h = 5;
    const rgba = new Uint8Array(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      rgba[i * 4] = (i * 37) & 0xff;
      rgba[i * 4 + 1] = (i * 73) & 0xff;
      rgba[i * 4 + 2] = (i * 19) & 0xff;
      rgba[i * 4 + 3] = i % 2 === 0 ? 255 : 180;
    }
    const pngRgba = encodePng(w, h, rgba, 6, (y) => (y % 5) as 0 | 1 | 2 | 3 | 4);
    const decodedRgba = decodePng(pngRgba);
    expect(decodedRgba.width).toBe(w);
    expect(decodedRgba.height).toBe(h);
    expect(Buffer.from(decodedRgba.rgba)).toEqual(Buffer.from(rgba));

    const rgb = new Uint8Array(w * h * 3);
    for (let i = 0; i < w * h; i++) {
      rgb[i * 3] = rgba[i * 4];
      rgb[i * 3 + 1] = rgba[i * 4 + 1];
      rgb[i * 3 + 2] = rgba[i * 4 + 2];
    }
    const pngRgb = encodePng(w, h, rgb, 2, (y) => ((y + 2) % 5) as 0 | 1 | 2 | 3 | 4);
    const decodedRgb = decodePng(pngRgb);
    expect(decodedRgb.rgba[3]).toBe(255);
    expect(decodedRgb.rgba[0]).toBe(rgb[0]);
  });

  it("compares identical images, tolerance thresholds, changed pixels, and dimension mismatches", () => {
    const base = new Uint8Array(2 * 2 * 4).fill(100);
    const slight = new Uint8Array(base);
    slight[0] = 103; // within tolerance 4
    const changed = new Uint8Array(base);
    changed[0] = 200; // 1 of 4 pixels changed

    const pngBase = encodePng(2, 2, base);
    const pngSlight = encodePng(2, 2, slight);
    const pngChanged = encodePng(2, 2, changed);
    const pngOtherSize = encodePng(3, 2, new Uint8Array(3 * 2 * 4).fill(100));

    expect(comparePngBuffers(pngBase, pngBase).diffRatio).toBe(0);
    expect(comparePngBuffers(pngSlight, pngBase, { channelTolerance: 4 }).diffPixels).toBe(0);
    expect(comparePngBuffers(pngSlight, pngBase, { channelTolerance: 1 }).diffPixels).toBe(1);
    const diff = comparePngBuffers(pngChanged, pngBase, { channelTolerance: 4 });
    expect(diff.dimensionMismatch).toBe(false);
    expect(diff.diffPixels).toBe(1);
    expect(diff.diffRatio).toBeCloseTo(0.25, 5);

    const mismatch = comparePngBuffers(pngOtherSize, pngBase);
    expect(mismatch.dimensionMismatch).toBe(true);
    expect(mismatch.diffRatio).toBe(1);
  });
});

describe("resolveGameLaunchCommand", () => {
  it("handles native darwin, Linux with DISPLAY, Linux xvfb-run wrap, missing xvfb error, and explicit headless", () => {
    const darwin = resolveGameLaunchCommand("/opt/homebrew/bin/godot", ["--path", "/p", "--windowed"], {
      platform: "darwin",
      env: {},
    });
    expect(darwin).toEqual({
      command: "/opt/homebrew/bin/godot",
      args: ["--path", "/p", "--windowed"],
      displayMode: "native",
      detached: false,
    });

    const linuxDisplay = resolveGameLaunchCommand("/usr/bin/godot", ["--path", "/p", "--windowed"], {
      platform: "linux",
      env: { DISPLAY: ":0" },
    });
    expect(linuxDisplay.displayMode).toBe("native");
    expect(linuxDisplay.detached).toBe(false);

    const linuxXvfb = resolveGameLaunchCommand("/usr/bin/godot", ["--path", "/p", "--windowed"], {
      platform: "linux",
      env: {},
      resolution: { width: 800, height: 600 },
      xvfbPath: "/usr/bin/xvfb-run",
    });
    expect(linuxXvfb.displayMode).toBe("xvfb");
    expect(linuxXvfb.detached).toBe(true);
    expect(linuxXvfb.command).toBe("/usr/bin/xvfb-run");
    expect(linuxXvfb.args.slice(0, 4)).toEqual(["-a", "-s", "-screen 0 1280x720x24", "/usr/bin/godot"]);

    expect(() =>
      resolveGameLaunchCommand("/usr/bin/godot", ["--path", "/p", "--windowed"], {
        platform: "linux",
        env: {},
        xvfbPath: null,
      }),
    ).toThrow(/xvfb-run/i);

    const headless = resolveGameLaunchCommand("/usr/bin/godot", ["--path", "/p", "--windowed"], {
      platform: "linux",
      env: {},
      headless: true,
    });
    expect(headless.displayMode).toBe("headless");
    expect(headless.args).toContain("--headless");
    expect(headless.args).not.toContain("--windowed");
  });
});
