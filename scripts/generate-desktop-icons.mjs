#!/usr/bin/env node
// node scripts/generate-desktop-icons.mjs [--check]
import fs from "node:fs";
import path from "node:path";
import { crc32, deflateSync, inflateSync } from "node:zlib";

const root = path.resolve(import.meta.dirname, "..");
const output = path.join(root, "packages/desktop/src-tauri/icons");
const size = 1024;
const signature = Buffer.from("89504e470d0a1a0a", "hex");

function uint32(value) {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(value);
  return bytes;
}

function header(width) {
  return Buffer.concat([uint32(width), uint32(width), Buffer.from([8, 6, 0, 0, 0])]);
}

// Both the brand master and our outputs are square RGBA8 PNGs with the Up filter.
export function decodePng(png, width) {
  if (!png.subarray(0, 8).equals(signature) || !png.subarray(16, 29).equals(header(width))) {
    throw new Error(`Expected a ${width}px square RGBA8 PNG`);
  }
  const data = [];
  for (let i = 8; i < png.length;) {
    const end = i + 8 + png.readUInt32BE(i);
    const type = png.toString("ascii", i + 4, i + 8);
    if (crc32(png.subarray(i + 4, end)) !== png.readUInt32BE(end)) {
      throw new Error(`Bad ${type} checksum`);
    }
    if (type === "IDAT") data.push(png.subarray(i + 8, end));
    i = end + 4;
  }
  const stride = width * 4;
  const length = width * (stride + 1);
  const raw = inflateSync(Buffer.concat(data), { maxOutputLength: length });
  if (raw.length !== length) throw new Error("Incomplete PNG");
  const pixels = Buffer.alloc(width * stride);
  for (let y = 0; y < width; y++) {
    const row = y * stride;
    if (raw[row + y] !== 2) throw new Error(`Expected PNG Up filter on row ${y}`);
    for (let i = row; i < row + stride; i++) {
      pixels[i] = raw[i + y + 1] + (y ? pixels[i - stride] : 0);
    }
  }
  return pixels;
}

function encodePng(pixels, width) {
  const stride = width * 4;
  const raw = Buffer.alloc(width * (stride + 1));
  for (let y = 0; y < width; y++) {
    const row = y * stride;
    raw[row + y] = 2;
    for (let i = row; i < row + stride; i++) {
      raw[i + y + 1] = pixels[i] - (y ? pixels[i - stride] : 0);
    }
  }
  function chunk(type, data) {
    const body = Buffer.concat([Buffer.from(type), data]);
    return Buffer.concat([uint32(data.length), body, uint32(crc32(body))]);
  }
  return Buffer.concat([
    signature, chunk("IHDR", header(width)),
    chunk("IDAT", deflateSync(raw, { level: 9 })), chunk("IEND", Buffer.alloc(0)),
  ]);
}

// Area sampling with premultiplied alpha keeps transparent RGB out of edge pixels.
function sample(pixels, left, top, right, bottom) {
  let r = 0, g = 0, b = 0, alpha = 0;
  for (let y = Math.floor(top); y < bottom; y++) {
    const dy = Math.min(y + 1, bottom) - Math.max(y, top);
    for (let x = Math.floor(left); x < right; x++) {
      const i = (y * size + x) * 4;
      const a = pixels[i + 3] * dy * (Math.min(x + 1, right) - Math.max(x, left));
      r += a * pixels[i];
      g += a * pixels[i + 1];
      b += a * pixels[i + 2];
      alpha += a;
    }
  }
  if (!alpha) return [0, 0, 0, 0];
  return [r / alpha, g / alpha, b / alpha, alpha / ((right - left) * (bottom - top))];
}

function stampLogo(canvas) {
  const logo = decodePng(fs.readFileSync(path.join(root, "assets/brand/hitch_logo_transparent_cobalt.png")), size);
  let left = size, top = size, right = 0, bottom = 0;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      // Ignore scattered near-transparent specks outside the H in the master.
      if (logo[4 * (y * size + x) + 3] < 10) continue;
      left = Math.min(left, x);
      right = Math.max(right, x + 1);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y + 1);
    }
  }
  if (top >= bottom) throw new Error("Empty brand logo");
  const height = 512;
  const step = (bottom - top) / height;
  const width = Math.round((right - left) / step);
  const dx = (right - left) / width;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const rgba = sample(logo, left + x * dx, top + y * step, left + (x + 1) * dx, top + (y + 1) * step);
      const i = 4 * ((y + (size - height) / 2) * size + x + Math.floor((size - width) / 2));
      for (let c = 0; c < 3; c++) {
        canvas[i + c] = Math.round(canvas[i + c] + (rgba[c] - canvas[i + c]) * rgba[3] / 255);
      }
    }
  }
}

function squircle(radius) {
  const mask = new Float32Array(size * size);
  const powers = Float64Array.from({ length: size * 4 }, (_, i) =>
    Math.abs((i + 0.5) / 4 - size / 2) ** 5);
  const limit = radius ** 5;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let hits = 0;
      for (let sy = 0; sy < 4; sy++) {
        for (let sx = 0; sx < 4; sx++) {
          if (powers[4 * x + sx] + powers[4 * y + sy] <= limit) hits++;
        }
      }
      mask[y * size + x] = hits / 16;
    }
  }
  return mask;
}

// Separable Gaussian, sigma 17px. The 51px kernel reach plus 12px offset fits the 100px inset.
function blur(mask, stride) {
  const weights = Float64Array.from({ length: 103 }, (_, i) => Math.exp(-0.5 * ((i - 51) / 17) ** 2));
  const sum = weights.reduce((a, b) => a + b);
  const result = new Float32Array(mask.length);
  for (let i = 51 * stride; i < mask.length - 51 * stride; i++) {
    let value = 0;
    for (let j = 0; j < weights.length; j++) value += weights[j] * mask[i + (j - 51) * stride];
    result[i] = value / sum;
  }
  return result;
}

function render() {
  const outer = squircle(412);
  const inner = squircle(411);
  const shadow = blur(blur(outer, 1), size);
  const canvas = Buffer.alloc(size * size * 4);
  const rim = [217, 214, 206];
  for (let y = 12; y < size; y++) {
    const t = (y - 100) / 823;
    const fill = [253 - 10 * t, 252 - 13 * t, 248 - 18 * t];
    for (let x = 0; x < size; x++) {
      const i = y * size + x;
      const alpha = outer[i] + (1 - outer[i]) * 0.2 * shadow[i - 12 * size];
      canvas[4 * i + 3] = Math.round(alpha * 255);
      if (!outer[i]) continue;
      const edge = (outer[i] - inner[i]) * 0.85;
      const light = Math.max(0, inner[i] - inner[i - 2 * size]) * 0.7;
      for (let c = 0; c < 3; c++) {
        const color = fill[c] * (outer[i] - edge - light) + rim[c] * edge + 255 * light;
        canvas[4 * i + c] = Math.round(color / alpha);
      }
    }
  }
  stampLogo(canvas);
  return canvas;
}

function resize(canvas, width) {
  const pixels = Buffer.alloc(width * width * 4);
  const step = size / width;
  let i = 0;
  for (let y = 0; y < size; y += step) {
    for (let x = 0; x < size; x += step) {
      const rgba = sample(canvas, x, y, x + step, y + step);
      for (const value of rgba) pixels[i++] = Math.round(value);
    }
  }
  return pixels;
}

function icns(type, data) {
  return Buffer.concat([Buffer.from(type), uint32(8 + data.length), data]);
}

if (import.meta.main) {
  const check = process.argv[2] === "--check";
  if (process.argv.length !== (check ? 3 : 2)) throw new Error("Expected only [--check]");
  const canvas = render();
  const png = new Map();
  for (let width = 16; width <= size; width *= 2) {
    png.set(width, encodePng(width === size ? canvas : resize(canvas, width), width));
  }
  const frames = {
    icp4: 16, icp5: 32, icp6: 64, ic07: 128, ic08: 256, ic09: 512,
    // Retina: 16, 32, 128, 256 and 512 points at 2x, respectively.
    ic11: 32, ic12: 64, ic13: 256, ic14: 512, ic10: 1024,
  };
  const chunks = Object.entries(frames).map(([type, width]) => icns(type, png.get(width)));
  const files = {
    "icon.icns": icns("icns", Buffer.concat(chunks)),
    "32x32.png": png.get(32),
    "128x128.png": png.get(128),
    "128x128@2x.png": png.get(256),
    "icon.png": png.get(512),
  };
  for (const [name, bytes] of Object.entries(files)) {
    const file = path.join(output, name);
    if (check) {
      if (!fs.readFileSync(file).equals(bytes)) throw new Error(`Stale icon: ${name}`);
    } else {
      fs.writeFileSync(file, bytes);
    }
    console.log(`${check ? "Checked" : "Wrote"} ${name} (${bytes.length} bytes)`);
  }
}
