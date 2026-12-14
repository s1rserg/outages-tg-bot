// Pre-optimization renderer for pixel comparisons and local benchmarking only.
import standard from "../chart-font.mjs";
import high from "../chart-font-960.mjs";

const center = 240;
const paper = [16, 19, 25];
const track = 1, outage = 9, ink = 17;
const pastTrack = 25, pastOutage = 33;
const palette = [...paper];
for (const color of [[255, 211, 74], [73, 81, 101], [255, 246, 222], [210, 169, 72], [116, 126, 147]]) {
  for (let opacity = 1; opacity <= 8; opacity++) {
    palette.push(...color.map((value, i) => Math.round(paper[i] + (value - paper[i]) * opacity / 8)));
  }
}

const crcTable = Uint32Array.from({length: 256}, (_, value) => {
  for (let i = 0; i < 8; i++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  return value;
});

function chunk(type, data) {
  const bytes = new Uint8Array(data.length + 12);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, data.length);
  bytes.set(new TextEncoder().encode(type), 4);
  bytes.set(data, 8);
  let crc = 0xffffffff;
  for (let i = 4; i < bytes.length - 4; i++) crc = (crc >>> 8) ^ crcTable[(crc ^ bytes[i]) & 255];
  view.setUint32(bytes.length - 4, crc ^ 0xffffffff);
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

function paintSchedule(pixels, stride, {hours, queue, day}, elapsed) {
  const size = stride - 1, zoom = size / 480;
  const minutes = outageMinutes(hours);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = (x + 0.5) / zoom - center;
      const dy = (y + 0.5) / zoom - center;
      const squared = dx * dx + dy * dy;
      if (squared < 111 ** 2 || squared > 194 ** 2) continue;
      const radius = Math.sqrt(squared);
      const minute = (Math.atan2(dx, -dy) * 720 / Math.PI + 1440) % 1440;
      const hour = Math.round(minute / 60);
      const distance = Math.abs(minute - hour * 60);
      const scale = radius * Math.PI / 720;
      let color, edge, opacity = 8;
      if (radius < 182) {
        const off = minutes[Math.floor(minute)];
        color = off ? outage : track;
        if (minute < elapsed) {
          // Diagonal stripes over a muted version of the same schedule.
          if ((x + y) / zoom % 9 < 3) color = off ? pastOutage : pastTrack;
          else opacity = 4;
        }
        edge = Math.min(radius - 112, 181 - radius, distance * scale - 0.9);
      } else {
        const half = distance > 15;
        const major = !half && hour % 6 === 0;
        const length = half ? 4 : major ? 11 : 7;
        const width = half ? 1 : major ? 3 : 1.6;
        color = ink;
        edge = Math.min(radius - 182, 182 + length - radius,
          width / 2 - (half ? 30 - distance : distance) * scale);
      }
      const alpha = Math.round(opacity * Math.max(0, Math.min(1, edge * zoom + 0.5)));
      if (alpha) pixels[y * stride + 1 + x] = color + alpha - 1;
    }
  }
  for (let hour = 0; hour < 24; hour++) {
    const angle = hour * Math.PI / 12;
    const major = hour % 6 === 0;
    const x = center + 208 * Math.sin(angle);
    const y = Math.round(center - 208 * Math.cos(angle));
    paintLabel(pixels, stride, x, y + (major ? 9 : 7), [[String(hour), major ? 25 : 20, 1]]);
  }

  if (day) {
    paintLabel(pixels, stride, center - 35, center - 38, [[day.slice(5).split("-").reverse().join("."), 25, 2]]);
    for (let y = (center - 58) * zoom; y < (center - 35) * zoom; y++) {
      pixels.fill(ink + 5, y * stride + (center + 13) * zoom, y * stride + (center + 15) * zoom);
    }
  }
  paintLabel(pixels, stride, center + (day ? 49 : 0), center - 38, [[queue, 25, 2]]);
  paintLabel(pixels, stride, center, center + 2, [["БЕЗ СВІТЛА", 17, 2]], ink);

  const total = minutes.reduce((sum, value) => sum + value, 0);
  const duration = [];
  if (total >= 60 || !total) duration.push([String(Math.floor(total / 60)), 48, 2], ["год", 19, 1, 5]);
  if (total % 60) duration.push([String(total % 60), 48, 2, duration.length ? 9 : 0], ["хв", 19, 1, 5]);
  paintLabel(pixels, stride, center, center + 55, duration);
}

export async function scheduleChart(schedule, elapsed = 0, size = 480) {
  const stride = size + 1;
  const pixels = new Uint8Array(size * stride);
  paintSchedule(pixels, stride, schedule, elapsed);

  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, size);
  view.setUint32(4, size);
  header.set([8, 3], 8);
  const compressed = await new Response(new Blob([pixels]).stream().pipeThrough(new CompressionStream("deflate"))).arrayBuffer();
  return new Blob([
    Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10),
    chunk("IHDR", header), chunk("PLTE", Uint8Array.from(palette)),
    chunk("IDAT", new Uint8Array(compressed)), chunk("IEND", new Uint8Array()),
  ], {type: "image/png"});
}
