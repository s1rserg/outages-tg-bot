import {Buffer} from "node:buffer";
import {crc32, deflateSync, inflateSync} from "node:zlib";
import standard from "./chart-font.mjs";
import high from "./chart-font-960.mjs";
import geometry from "./chart-geometry.mjs";

const center = 240;
const paper = [16, 19, 25];
const ink = 17;
const palette = [...paper];
for (const color of [[255, 211, 74], [73, 81, 101], [255, 246, 222], [210, 169, 72], [116, 126, 147]]) {
  for (let opacity = 1; opacity <= 8; opacity++) {
    palette.push(...color.map((value, i) => Math.round(paper[i] + (value - paper[i]) * opacity / 8)));
  }
}

function chunk(type, data) {
  const bytes = new Uint8Array(data.length + 12);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, data.length);
  bytes.set(new TextEncoder().encode(type), 4);
  bytes.set(data, 8);
  view.setUint32(8 + data.length, crc32(bytes.subarray(4, 8 + data.length)));
  return bytes;
}

// Position mixed-size runs on one baseline, keeping digits tabular.
function paintLabel(pixels, stride, x, baseline, runs, color = ink) {
  const zoom = (stride - 1) / 480;
  const fonts = zoom === 2 ? high : standard;
  x *= zoom;
  baseline *= zoom;
  const glyphs = [];
  let width = 0;
  for (const [text, size, spacing, gap = 0] of runs) {
    width += gap * zoom;
    for (const [index, character] of Array.from(text).entries()) {
      if (index) width += spacing * zoom;
      if (character === " ") {
        width += 4 * zoom;
        continue;
      }
      const font = fonts[size];
      const [offset, rows] = font[character];
      const advance = /[0-9]/.test(character) ? font["0"][1][0].length : rows[0].length;
      glyphs.push({left: width + (advance - rows[0].length) / 2, offset, rows});
      width += advance;
    }
  }
  for (const {left, offset, rows} of glyphs) {
    const start = Math.round(x - width / 2 + left);
    for (const [row, coverage] of rows.entries()) {
      const line = (baseline + offset + row) * stride + 1 + start;
      for (let col = 0; col < coverage.length; col++) {
        const alpha = coverage.charCodeAt(col) - 48;
        if (alpha) pixels[line + col] = color + alpha - 1;
      }
    }
  }
}

export function outageMinutes(hours) {
  const minutes = new Uint8Array(1440);
  const minute = time => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
  for (const [start, end] of [...hours.matchAll(/(\d\d:\d\d)–(\d\d:\d\d)/g)].map(match => match.slice(1))) {
    minutes.fill(1, minute(start), minute(end));
  }
  return minutes;
}

// Load once per resolution per isolate. Only plain arrays are shared across requests.
const dials = new Map();
function loadDial(size) {
  if (dials.has(size)) return dials.get(size);
  const {data, ticks, spans, styles} = geometry[size];
  const bytes = inflateSync(Buffer.from(data, "base64"));
  // Packed tick positions, contiguous ring spans, then one 16-bit code per ring pixel.
  const marks = new Uint32Array(bytes.buffer, bytes.byteOffset, ticks);
  const runs = new Uint32Array(bytes.buffer, bytes.byteOffset + 4 * ticks, spans);
  const ring = new Uint16Array(bytes.buffer, bytes.byteOffset + 4 * (ticks + spans),
    (bytes.length - 4 * (ticks + spans)) / 2);
  const stride = size + 1;
  const pixels = new Uint8Array(size * stride);
  for (let i = 0; i < marks.length; i += 2) pixels[marks[i]] = ink + marks[i + 1] - 1;
  for (let hour = 0; hour < 24; hour++) {
    const angle = hour * Math.PI / 12;
    const major = hour % 6 === 0;
    const x = center + 208 * Math.sin(angle);
    const y = Math.round(center - 208 * Math.cos(angle));
    paintLabel(pixels, stride, x, y + (major ? 9 : 7), [[String(hour), major ? 25 : 20, 1]]);
  }

  paintLabel(pixels, stride, center, center + 2, [["БЕЗ СВІТЛА", 17, 2]]);
  const dial = {pixels, runs, ring, solid: styles.map(key => key >> 6), faded: styles.map(key => key & 63)};
  dials.set(size, dial);
  return dial;
}

function paintSchedule(size, {hours, queue, day}, elapsed) {
  const stride = size + 1, zoom = size / 480;
  const dial = loadDial(size);
  const {runs, ring, solid, faded} = dial;
  const pixels = dial.pixels.slice();
  const minutes = outageMinutes(hours);
  let cursor = 0;
  for (let i = 0; i < runs.length; i += 2) {
    const end = runs[i] + runs[i + 1];
    for (let p = runs[i]; p < end; p++) {
      const code = ring[cursor++];
      const minute = code & 2047;
      const base = (minute < elapsed ? faded : solid)[code >> 11];
      if (base) pixels[p] = base + minutes[minute] * 8;
    }
  }

  if (day) {
    paintLabel(pixels, stride, center - 35, center - 38, [[day.slice(5).split("-").reverse().join("."), 25, 2]]);
    for (let y = (center - 58) * zoom; y < (center - 35) * zoom; y++) {
      pixels.fill(ink + 5, y * stride + (center + 13) * zoom, y * stride + (center + 15) * zoom);
    }
  }
  paintLabel(pixels, stride, center + (day ? 49 : 0), center - 38, [[queue, 25, 2]]);

  const total = minutes.reduce((sum, value) => sum + value, 0);
  const duration = [];
  if (total >= 60 || !total) duration.push([String(Math.floor(total / 60)), 48, 2], ["год", 19, 1, 5]);
  if (total % 60) duration.push([String(total % 60), 48, 2, duration.length ? 9 : 0], ["хв", 19, 1, 5]);
  paintLabel(pixels, stride, center, center + 55, duration);
  return pixels;
}

export async function scheduleChart(schedule, elapsed = 0, size = 480) {
  if (size !== 480 && size !== 960) throw new RangeError("Unsupported chart size");
  const pixels = paintSchedule(size, schedule, elapsed);
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, size);
  view.setUint32(4, size);
  header.set([8, 3], 8);
  const compressed = deflateSync(pixels, {level: 1});
  return new Blob([
    Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10),
    chunk("IHDR", header), chunk("PLTE", Uint8Array.from(palette)),
    chunk("IDAT", new Uint8Array(compressed)), chunk("IEND", new Uint8Array()),
  ], {type: "image/png"});
}
