import {crc32, deflateSync} from "node:zlib";
import standard from "./chart-font.mjs";
import high from "./chart-font-960.mjs";

const PAPER = [255, 250, 241];
const ON = [189, 222, 208];
const OFF = [219, 67, 44];
const PAST_ON = [224, 239, 232];
const PAST_OFF = [235, 178, 168];
const INK = [24, 48, 40];
const MUTED = [107, 130, 120];
const HAIRLINE = [232, 224, 209];
const PILL_BG = [239, 234, 224];

const RAMP_ON = 1;
const RAMP_OFF = 9;
const RAMP_PAST_ON = 17;
const RAMP_PAST_OFF = 25;
const RAMP_INK = 33;
const RAMP_MUTED = 41;
const RAMP_HAIRLINE = 49;
const RAMP_PILL = 57;
const RAMP_PILL_INK = 65;

const palette = [...PAPER];
for (const [fg, bg] of [
  [ON, PAPER],
  [OFF, PAPER],
  [PAST_ON, PAPER],
  [PAST_OFF, PAPER],
  [INK, PAPER],
  [MUTED, PAPER],
  [HAIRLINE, PAPER],
  [PILL_BG, PAPER],
  [INK, PILL_BG],
]) {
  for (let alpha = 1; alpha <= 8; alpha++) {
    palette.push(
      Math.round(bg[0] + (fg[0] - bg[0]) * alpha / 8),
      Math.round(bg[1] + (fg[1] - bg[1]) * alpha / 8),
      Math.round(bg[2] + (fg[2] - bg[2]) * alpha / 8),
    );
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

const PNG_SIG = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const PLTE_CHUNK = chunk("PLTE", Uint8Array.from(palette));
const IEND_CHUNK = chunk("IEND", new Uint8Array(0));

const CENTER = 240;
const INNER_R = 128;
const OUTER_R = 200;
const HAIRLINE_R = 119;
const LABEL_R = 221;

function paintRuns(pixels, stride, zoom, cx, baseline, runs, ramp) {
  const fonts = zoom === 2 ? high : standard;
  const glyphs = [];
  let width = 0;
  for (const [text, size, spacing, gap = 0] of runs) {
    width += gap * zoom;
    const font = fonts[size];
    const digitW = font["0"] ? font["0"][1][0].length : 0;
    for (let i = 0; i < text.length; i++) {
      if (i) width += spacing * zoom;
      const ch = text[i];
      if (ch === " ") {
        width += 4 * zoom;
        continue;
      }
      const [offset, rows] = font[ch];
      const w = rows[0].length;
      const advance = ch >= "0" && ch <= "9" && digitW ? digitW : w;
      glyphs.push({left: width + ((advance - w) >> 1), offset, rows});
      width += advance;
    }
  }
  const baseX = Math.round(cx * zoom - width / 2);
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
  return width / zoom;
}

function paintPill(pixels, stride, zoom, cx, cy, w, h, ramp) {
  const halfW = (w / 2) * zoom;
  const rad = (h / 2) * zoom;
  const flatHalf = Math.max(0, halfW - rad);
  const xCenter = cx * zoom;
  const yCenter = cy * zoom;
  const xMin = Math.floor(xCenter - halfW - 1);
  const xMax = Math.ceil(xCenter + halfW + 1);
  const yMin = Math.floor(yCenter - rad - 1);
  const yMax = Math.ceil(yCenter + rad + 1);
  for (let y = yMin; y <= yMax; y++) {
    const dy = y + 0.5 - yCenter;
    const rowOff = y * stride + 1;
    for (let x = xMin; x <= xMax; x++) {
      const dx = Math.max(0, Math.abs(x + 0.5 - xCenter) - flatHalf);
      const dist = Math.sqrt(dx * dx + dy * dy);
      const alpha = Math.round(8 * Math.max(0, Math.min(1, rad - dist + 0.5)));
      if (alpha) pixels[rowOff + x] = ramp + alpha - 1;
    }
  }
}

function paintDot(pixels, stride, zoom, cx, cy, radius, ramp) {
  const xCenter = cx * zoom;
  const yCenter = cy * zoom;
  const rad = radius * zoom;
  const xMin = Math.floor(xCenter - rad - 1);
  const xMax = Math.ceil(xCenter + rad + 1);
  const yMin = Math.floor(yCenter - rad - 1);
  const yMax = Math.ceil(yCenter + rad + 1);
  for (let y = yMin; y <= yMax; y++) {
    const dy = y + 0.5 - yCenter;
    const rowOff = y * stride + 1;
    for (let x = xMin; x <= xMax; x++) {
      const dx = x + 0.5 - xCenter;
      const alpha = Math.round(8 * Math.max(0, Math.min(1, rad - Math.sqrt(dx * dx + dy * dy) + 0.5)));
      if (alpha) pixels[rowOff + x] = ramp + alpha - 1;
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

// Build static background + 8-fold symmetric ring lookup table once per isolate per size.
const dials = new Map();
function loadDial(size) {
  if (dials.has(size)) return dials.get(size);
  const zoom = size / 480;
  const stride = size + 1;
  const half = size >> 1;
  const pixels = new Uint8Array(size * stride);

  // Outer 24-hour labels (maximized size)
  for (let hour = 0; hour < 24; hour++) {
    const angle = (hour * Math.PI) / 12;
    const major = hour % 6 === 0;
    const x = CENTER + LABEL_R * Math.sin(angle);
    const y = CENTER - LABEL_R * Math.cos(angle);
    paintRuns(pixels, stride, zoom, x, y + (major ? 8.5 : 6), [[String(hour), major ? 24 : 17, 0.5]],
      major ? RAMP_INK : RAMP_MUTED);
  }

  // Static inner hairline circle + precomputed progress-arc pixels (using 8-fold symmetry)
  const maxRing = Math.ceil(Math.PI * (OUTER_R * OUTER_R - INNER_R * INNER_R) * zoom * zoom * 1.05);
  const ringPos = new Uint32Array(maxRing);
  const ringCode = new Uint16Array(maxRing);
  let ringLen = 0;

  const maxArc = Math.ceil(2 * Math.PI * HAIRLINE_R * 4 * zoom * zoom * 1.2);
  const arcPos = new Uint32Array(maxArc);
  const arcCode = new Uint16Array(maxArc);
  let arcLen = 0;

  const rMinSq = (HAIRLINE_R - 2.5) ** 2;
  const rMaxSq = (OUTER_R + 1.5) ** 2;
  const maxIdx = Math.ceil((OUTER_R + 1.5) * zoom);
  const invZoom = 1 / zoom;
  const toMin = 720 / Math.PI;
  const toScale = Math.PI / 720;

  for (let iy = Math.floor((HAIRLINE_R - 2.5) * zoom * 0.707); iy < maxIdx; iy++) {
    const fy = (iy + 0.5) * invZoom;
    const fy2 = fy * fy;
    if (fy2 > rMaxSq) break;
    const ixMax = Math.min(iy, Math.floor(Math.sqrt(rMaxSq - fy2) * zoom));
    const ixMin = fy2 < rMinSq ? Math.max(0, Math.floor(Math.sqrt(rMinSq - fy2) * zoom)) : 0;
    const yTop = (half - 1 - iy) * stride + 1;
    const yBot = (half + iy) * stride + 1;
    for (let ix = ixMin; ix <= ixMax; ix++) {
      const fx = (ix + 0.5) * invZoom;
      const r2 = fx * fx + fy2;
      if (r2 < rMinSq || r2 > rMaxSq) continue;
      const radius = Math.sqrt(r2);

      if (radius >= INNER_R - 1 && radius <= OUTER_R + 1) {
        const m = Math.atan2(fx, fy) * toMin;
        const mod = m % 60;
        const hourDist = mod < 30 ? mod : 60 - mod;
        const edge = Math.min(radius - INNER_R, OUTER_R - radius, hourDist * radius * toScale - 0.9);
        const alpha = Math.round(8 * Math.max(0, Math.min(1, edge * zoom + 0.5)));
        if (alpha) {
          const shift = (alpha - 1) << 11;
          const m0 = m | 0;
          const m3 = (720 - m) | 0;
          const m4 = (720 + m) | 0;
          const m7 = Math.min(1439, (1440 - m) | 0);
          ringPos[ringLen] = yTop + half + ix; ringCode[ringLen++] = shift | m0;
          ringPos[ringLen] = yBot + half + ix; ringCode[ringLen++] = shift | m3;
          ringPos[ringLen] = yBot + half - 1 - ix; ringCode[ringLen++] = shift | m4;
          ringPos[ringLen] = yTop + half - 1 - ix; ringCode[ringLen++] = shift | m7;
          if (ix !== iy) {
            const xTop = (half - 1 - ix) * stride + 1;
            const xBot = (half + ix) * stride + 1;
            ringPos[ringLen] = xTop + half + iy; ringCode[ringLen++] = shift | ((360 - m) | 0);
            ringPos[ringLen] = xBot + half + iy; ringCode[ringLen++] = shift | ((360 + m) | 0);
            ringPos[ringLen] = xBot + half - 1 - iy; ringCode[ringLen++] = shift | ((1080 - m) | 0);
            ringPos[ringLen] = xTop + half - 1 - iy; ringCode[ringLen++] = shift | ((1080 + m) | 0);
          }
        }
      } else if (Math.abs(radius - HAIRLINE_R) <= 2.2) {
        const m = Math.atan2(fx, fy) * toMin;
        const hEdge = 0.75 - Math.abs(radius - HAIRLINE_R);
        const hAlpha = Math.round(8 * Math.max(0, Math.min(1, hEdge * zoom + 0.5)));
        if (hAlpha) {
          const val = RAMP_HAIRLINE + hAlpha - 1;
          pixels[yTop + half + ix] = val;
          pixels[yBot + half + ix] = val;
          pixels[yBot + half - 1 - ix] = val;
          pixels[yTop + half - 1 - ix] = val;
          if (ix !== iy) {
            const xTop = (half - 1 - ix) * stride + 1;
            const xBot = (half + ix) * stride + 1;
            pixels[xTop + half + iy] = val;
            pixels[xBot + half + iy] = val;
            pixels[xBot + half - 1 - iy] = val;
            pixels[xTop + half - 1 - iy] = val;
          }
        }
        const pEdge = 1.4 - Math.abs(radius - HAIRLINE_R);
        const pAlpha = Math.round(8 * Math.max(0, Math.min(1, pEdge * zoom + 0.5)));
        if (pAlpha) {
          const shift = (pAlpha - 1) << 11;
          arcPos[arcLen] = yTop + half + ix; arcCode[arcLen++] = shift | (m | 0);
          arcPos[arcLen] = yBot + half + ix; arcCode[arcLen++] = shift | ((720 - m) | 0);
          arcPos[arcLen] = yBot + half - 1 - ix; arcCode[arcLen++] = shift | ((720 + m) | 0);
          arcPos[arcLen] = yTop + half - 1 - ix; arcCode[arcLen++] = shift | Math.min(1439, (1440 - m) | 0);
          if (ix !== iy) {
            const xTop = (half - 1 - ix) * stride + 1;
            const xBot = (half + ix) * stride + 1;
            arcPos[arcLen] = xTop + half + iy; arcCode[arcLen++] = shift | ((360 - m) | 0);
            arcPos[arcLen] = xBot + half + iy; arcCode[arcLen++] = shift | ((360 + m) | 0);
            arcPos[arcLen] = xBot + half - 1 - iy; arcCode[arcLen++] = shift | ((1080 - m) | 0);
            arcPos[arcLen] = xTop + half - 1 - iy; arcCode[arcLen++] = shift | ((1080 + m) | 0);
          }
        }
      }
    }
  }

  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, size);
  view.setUint32(4, size);
  header.set([8, 3], 8);
  const ihdr = chunk("IHDR", header);

  const entry = {
    stride, zoom, pixels, ihdr,
    ringPos: ringPos.subarray(0, ringLen),
    ringCode: ringCode.subarray(0, ringLen),
    arcPos: arcPos.subarray(0, arcLen),
    arcCode: arcCode.subarray(0, arcLen),
  };
  dials.set(size, entry);
  return entry;
}

function paintSchedule(size, {hours, queue, day}, elapsed) {
  const {stride, zoom, pixels: base, ringPos, ringCode, arcPos, arcCode} = loadDial(size);
  const pixels = base.slice();
  const minutes = outageMinutes(hours);

  // Build 1440-byte color-ramp lookup for each minute.
  const minuteRamp = new Uint8Array(1440);
  let total = 0;
  for (let m = 0; m < 1440; m++) {
    const off = minutes[m];
    total += off;
    const past = m < elapsed;
    minuteRamp[m] = off
      ? (past ? RAMP_PAST_OFF : RAMP_OFF)
      : (past ? RAMP_PAST_ON : RAMP_ON);
  }

  // Paint donut ring in one flat loop (zero trig, zero branches).
  for (let i = 0; i < ringPos.length; i++) {
    const code = ringCode[i];
    pixels[ringPos[i]] = minuteRamp[code & 2047] + (code >> 11);
  }

  // Subtle inner progress arc + crisp dot for elapsed time on updated schedules.
  if (elapsed > 0) {
    for (let i = 0; i < arcPos.length; i++) {
      const code = arcCode[i];
      if ((code & 2047) < elapsed) {
        pixels[arcPos[i]] = RAMP_INK + (code >> 11);
      }
    }
    const angle = (elapsed * Math.PI) / 720;
    paintDot(pixels, stride, zoom, CENTER + HAIRLINE_R * Math.sin(angle), CENTER - HAIRLINE_R * Math.cos(angle), 4.6, RAMP_INK);
  }

  // Center pill: "14.12 · 2.2" (or "2.2" if undated)
  const pillText = day ? `${day.slice(5).split("-").reverse().join(".")} · ${queue}` : queue;
  const pillW = day ? 128 : 66;
  paintPill(pixels, stride, zoom, CENTER, CENTER - 58, pillW, 30, RAMP_PILL);
  paintRuns(pixels, stride, zoom, CENTER, CENTER - 52, [[pillText, 16, 0.5]], RAMP_PILL_INK);

  // Huge center duration: "11 год 30 хв" or "9 год"
  const h = Math.floor(total / 60);
  const m = total % 60;
  const durRuns = [];
  if (h || !total) durRuns.push([String(h), 52, 1, 0], ["год", 20, 0.5, 4]);
  if (m) durRuns.push([String(m), 52, 1, durRuns.length ? 8 : 0], ["хв", 20, 0.5, 4]);
  paintRuns(pixels, stride, zoom, CENTER, CENTER + 22, durRuns, RAMP_INK);

  // Red subtitle: "БЕЗ СВІТЛА"
  paintRuns(pixels, stride, zoom, CENTER, CENTER + 56, [["БЕЗ СВІТЛА", 14, 1.5]], RAMP_OFF);

  return pixels;
}

export async function scheduleChart(schedule, elapsed = 0, size = 480) {
  if (size !== 480 && size !== 960) throw new RangeError("Unsupported chart size");
  const {ihdr} = loadDial(size);
  const pixels = paintSchedule(size, schedule, elapsed);
  const compressed = deflateSync(pixels, {level: 1});
  return new Blob([PNG_SIG, ihdr, PLTE_CHUNK, chunk("IDAT", compressed), IEND_CHUNK], {type: "image/png"});
}
