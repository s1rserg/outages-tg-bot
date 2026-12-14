import {crc32, deflateSync} from "node:zlib";
import standard from "./chart-font.mjs";
import high from "./chart-font-960.mjs";

const PAPER = [255, 250, 241];
const ON = [189, 222, 208];
const OFF = [219, 67, 44];
const PAST_ON = [224, 239, 232];
const PAST_OFF = [235, 178, 168];
const WHITE = [255, 255, 255];
const SEP = [203, 213, 225];
const INK = [24, 48, 40];
const MUTED = [75, 85, 99];
const ON_INK = [24, 58, 45];
const PAST_ON_INK = [116, 146, 134];
const PAST_RED_INK = [152, 72, 62];

const IDX_ON = 1;
const IDX_OFF = 2;
const IDX_PAST_ON = 3;
const IDX_PAST_OFF = 4;
const IDX_WHITE = 5;
const IDX_SEP = 6;
const IDX_INK = 7;

const RAMP_INK = 8;
const RAMP_MUTED = 16;
const RAMP_ON = 24;
const RAMP_OFF = 32;
const RAMP_PAST_ON = 40;
const RAMP_PAST_OFF = 48;
const RAMP_WHITE = 56;
const RAMP_RED_PAPER = 64;

const CELL_RAMPS = new Uint8Array([
  RAMP_INK, RAMP_ON, RAMP_OFF, RAMP_PAST_ON, RAMP_PAST_OFF, RAMP_WHITE, RAMP_INK, RAMP_INK,
]);

const palette = [...PAPER, ...ON, ...OFF, ...PAST_ON, ...PAST_OFF, ...WHITE, ...SEP, ...INK];
for (const [fg, bg] of [
  [INK, PAPER],
  [MUTED, PAPER],
  [ON_INK, ON],
  [WHITE, OFF],
  [PAST_ON_INK, PAST_ON],
  [PAST_RED_INK, PAST_OFF],
  [INK, WHITE],
  [OFF, PAPER],
]) {
  for (let alpha = 1; alpha <= 8; alpha++) {
    palette.push(
      Math.round(bg[0] + (fg[0] - bg[0]) * alpha / 8),
      Math.round(bg[1] + (fg[1] - bg[1]) * alpha / 8),
      Math.round(bg[2] + (fg[2] - bg[2]) * alpha / 8),
    );
  }
}
const PLTE_DATA = Uint8Array.from(palette);

const ROWS = [
  {label: "Ніч", range: "00–06", startHour: 0},
  {label: "Ранок", range: "06–12", startHour: 6},
  {label: "День", range: "12–18", startHour: 12},
  {label: "Вечір", range: "18–24", startHour: 18},
];

function chunk(type, data) {
  const bytes = new Uint8Array(data.length + 12);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, data.length);
  bytes.set(new TextEncoder().encode(type), 4);
  bytes.set(data, 8);
  view.setUint32(8 + data.length, crc32(bytes.subarray(4, 8 + data.length)));
  return bytes;
}

const PNG_SIG = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const PLTE_CHUNK = chunk("PLTE", PLTE_DATA);
const IEND_CHUNK = chunk("IEND", new Uint8Array(0));

function layoutText(fonts, text, size, spacing, zoom) {
  const font = fonts[size];
  const digitWidth = font["0"] ? font["0"][1][0].length : 0;
  const glyphs = [];
  let width = 0;
  for (let i = 0; i < text.length; i++) {
    if (i) width += spacing * zoom;
    const ch = text[i];
    if (ch === " ") {
      width += 4 * zoom;
      continue;
    }
    const [offset, rows] = font[ch];
    const w = rows[0].length;
    const advance = ch >= "0" && ch <= "9" && digitWidth ? digitWidth : w;
    glyphs.push({left: width + ((advance - w) >> 1), offset, rows});
    width += advance;
  }
  return {glyphs, width};
}

function paintText(pixels, stride, zoom, text, size, spacing, x, baseline, align, ramp) {
  const fonts = zoom === 2 ? high : standard;
  const {glyphs, width} = layoutText(fonts, text, size, spacing, zoom);
  const baseX = align === "left" ? Math.round(x * zoom)
    : align === "right" ? Math.round(x * zoom - width)
    : Math.round(x * zoom - width / 2);
  const baseY = Math.round(baseline * zoom);
  for (const {left, offset, rows} of glyphs) {
    const startX = baseX + left;
    for (let r = 0; r < rows.length; r++) {
      const line = (baseY + offset + r) * stride + 1 + startX;
      const coverage = rows[r];
      for (let c = 0; c < coverage.length; c++) {
        const alpha = coverage.charCodeAt(c) - 48;
        if (alpha) pixels[line + c] = ramp + alpha - 1;
      }
    }
  }
}

function paintCellHour(pixels, stride, zoom, text, cx, baseline) {
  const fonts = zoom === 2 ? high : standard;
  const {glyphs, width} = layoutText(fonts, text, 18, 1, zoom);
  const baseX = Math.round(cx * zoom - width / 2);
  const baseY = Math.round(baseline * zoom);
  for (const {left, offset, rows} of glyphs) {
    const startX = baseX + left;
    for (let r = 0; r < rows.length; r++) {
      const line = (baseY + offset + r) * stride + 1 + startX;
      const coverage = rows[r];
      for (let c = 0; c < coverage.length; c++) {
        const alpha = coverage.charCodeAt(c) - 48;
        if (!alpha) continue;
        const pos = line + c;
        const ramp = CELL_RAMPS[pixels[pos]] ?? RAMP_INK;
        pixels[pos] = ramp + alpha - 1;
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

// Pre-render the static background & row labels once per isolate per resolution.
const templates = new Map();
function loadTemplate(size) {
  if (templates.has(size)) return templates.get(size);
  const zoom = size / 480;
  const width = size;
  const height = 384 * zoom;
  const stride = width + 1;
  const pixels = new Uint8Array(height * stride);

  for (let i = 0; i < ROWS.length; i++) {
    const y = 58 + i * 80;
    paintText(pixels, stride, zoom, ROWS[i].label, 17, 0.5, 14, y + 32, "left", RAMP_INK);
    paintText(pixels, stride, zoom, ROWS[i].range, 13, 0.5, 14, y + 52, "left", RAMP_MUTED);
  }

  const radius = 8 * zoom;
  const cornerDx = new Uint8Array(radius);
  for (let dy = 0; dy < radius; dy++) {
    const d = radius - dy - 0.5;
    cornerDx[dy] = Math.max(0, Math.round(radius - Math.sqrt(radius * radius - d * d)));
  }

  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  header.set([8, 3], 8);
  const ihdr = chunk("IHDR", header);

  const entry = {width, height, stride, zoom, pixels, radius, cornerDx, ihdr};
  templates.set(size, entry);
  return entry;
}

function fillRect(pixels, stride, x0, y0, x1, y1, color) {
  for (let y = y0; y < y1; y++) {
    pixels.fill(color, y * stride + 1 + x0, y * stride + 1 + x1);
  }
}

function paintHeader(pixels, stride, zoom, day, queue, totalMinutes) {
  const fonts = zoom === 2 ? high : standard;
  const parts = [];
  if (day) {
    parts.push({runs: [[day.slice(5).split("-").reverse().join("."), 22, 1, 0]], ramp: RAMP_INK});
  }
  parts.push({runs: [[queue, 22, 1, 0]], ramp: RAMP_INK});

  const durRuns = [];
  const hours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  if (hours || !totalMinutes) durRuns.push([String(hours), 22, 1, 0], ["год", 15, 0.5, 4]);
  if (mins) durRuns.push([String(mins), 22, 1, durRuns.length ? 6 : 0], ["хв", 15, 0.5, 4]);
  durRuns.push(["без світла", 15, 0.5, 6]);
  parts.push({runs: durRuns, ramp: totalMinutes ? RAMP_RED_PAPER : RAMP_INK});

  const sepGap = 10 * zoom;
  const sepW = 2 * zoom;
  const measured = parts.map(part => {
    const items = [];
    let width = 0;
    for (const [text, size, spacing, gap] of part.runs) {
      width += gap * zoom;
      const layout = layoutText(fonts, text, size, spacing, zoom);
      items.push({offsetX: width, glyphs: layout.glyphs});
      width += layout.width;
    }
    return {...part, items, width};
  });

  const totalWidth = measured.reduce((sum, p) => sum + p.width, 0) + (measured.length - 1) * (sepGap * 2 + sepW);
  let cursor = Math.round(240 * zoom - totalWidth / 2);
  const baseY = 38 * zoom;

  for (let i = 0; i < measured.length; i++) {
    if (i > 0) {
      cursor += sepGap;
      fillRect(pixels, stride, cursor, 17 * zoom, cursor + sepW, 41 * zoom, IDX_SEP);
      cursor += sepW + sepGap;
    }
    const {items, width, ramp} = measured[i];
    for (const {offsetX, glyphs} of items) {
      for (const {left, offset, rows} of glyphs) {
        const startX = cursor + offsetX + left;
        for (let r = 0; r < rows.length; r++) {
          const line = (baseY + offset + r) * stride + 1 + startX;
          const coverage = rows[r];
          for (let c = 0; c < coverage.length; c++) {
            const alpha = coverage.charCodeAt(c) - 48;
            if (alpha) pixels[line + c] = ramp + alpha - 1;
          }
        }
      }
    }
    cursor += width;
  }
}

function paintSchedule(size, {hours, queue, day}, elapsed) {
  const {stride, zoom, pixels: base, radius, cornerDx} = loadTemplate(size);
  const pixels = base.slice();
  const minutes = outageMinutes(hours);
  let totalMinutes = 0;
  for (let i = 0; i < 1440; i++) totalMinutes += minutes[i];

  // Header: "14.12  |  2.2  |  11 год 30 хв" (or without date if undated)
  paintHeader(pixels, stride, zoom, day, queue, totalMinutes);

  const cellW = 59 * zoom;
  const cellH = 70 * zoom;
  const gapX = 5 * zoom;
  const startX = 84 * zoom;
  const cellLine = new Uint8Array(cellW);
  const dividerHalf = zoom;

  for (let r = 0; r < 4; r++) {
    const yLog = 58 + r * 80;
    const y0 = yLog * zoom;
    for (let c = 0; c < 6; c++) {
      const hour = r * 6 + c;
      const m0 = hour * 60;
      const x0 = startX + c * (cellW + gapX);

      // Build one horizontal scanline for this hour block (minute-accurate).
      let prevState = -1;
      for (let px = 0; px < cellW; px++) {
        const minute = m0 + Math.min(59, Math.floor(px * 60 / cellW));
        const off = minutes[minute];
        const past = minute < elapsed;
        const color = off
          ? (past ? IDX_PAST_OFF : IDX_OFF)
          : (past ? IDX_PAST_ON : IDX_ON);
        cellLine[px] = color;
        if (prevState !== -1 && off !== prevState) {
          cellLine.fill(IDX_WHITE, Math.max(0, px - dividerHalf), Math.min(cellW, px + dividerHalf));
        }
        prevState = off;
      }

      // Stamp top rounded rows, middle flat rows, and bottom rounded rows.
      for (let dy = 0; dy < radius; dy++) {
        const dx = cornerDx[dy];
        pixels.set(cellLine.subarray(dx, cellW - dx), (y0 + dy) * stride + 1 + x0 + dx);
      }
      for (let dy = radius; dy < cellH - radius; dy++) {
        pixels.set(cellLine, (y0 + dy) * stride + 1 + x0);
      }
      for (let dy = 0; dy < radius; dy++) {
        const dx = cornerDx[radius - 1 - dy];
        pixels.set(cellLine.subarray(dx, cellW - dx), (y0 + cellH - radius + dy) * stride + 1 + x0 + dx);
      }

      // Big centered hour label inside the block.
      const cxLog = 84 + c * 64 + 29.5;
      paintCellHour(pixels, stride, zoom, String(hour).padStart(2, "0"), cxLog, yLog + 42);

      // Crisp vertical "now" marker on the active hour for updated schedules.
      if (elapsed > m0 && elapsed < m0 + 60) {
        const nx = x0 + Math.round(((elapsed - m0) / 60) * cellW);
        const barHalf = zoom;
        fillRect(pixels, stride, nx - barHalf, y0 - 4 * zoom, nx + barHalf, y0 + cellH + 4 * zoom, IDX_INK);
        const dotR = 3 * zoom;
        fillRect(pixels, stride, nx - dotR, y0 - 6 * zoom, nx + dotR, y0 - 2 * zoom, IDX_INK);
      }
    }
  }

  return pixels;
}

export async function scheduleChart(schedule, elapsed = 0, size = 480) {
  if (size !== 480 && size !== 960) throw new RangeError("Unsupported chart size");
  const {ihdr} = loadTemplate(size);
  const pixels = paintSchedule(size, schedule, elapsed);
  const compressed = deflateSync(pixels, {level: 1});
  return new Blob([PNG_SIG, ihdr, PLTE_CHUNK, chunk("IDAT", compressed), IEND_CHUNK], {type: "image/png"});
}
