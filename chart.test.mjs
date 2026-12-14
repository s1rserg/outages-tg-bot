import assert from "node:assert/strict";
import {test} from "node:test";
import {crc32, inflateSync} from "node:zlib";
import {scheduleChart} from "./chart.mjs";
import worker from "./worker.mjs";

async function decode(image, size) {
  const png = Buffer.from(await image.arrayBuffer());
  assert.equal(png.readUInt32BE(16), size);
  assert.equal(png.readUInt32BE(20), (size * 384) / 480);
  const chunks = {};
  for (let i = 8; i < png.length;) {
    const end = i + png.readUInt32BE(i) + 8;
    assert.equal(crc32(png.subarray(i + 4, end)), png.readUInt32BE(end));
    chunks[png.toString("ascii", i + 4, i + 8)] = png.subarray(i + 8, end);
    i = end + 4;
  }
  return {plte: chunks.PLTE, pixels: inflateSync(chunks.IDAT)};
}

for (const size of [480, 960]) {
  test(`renders valid ${size}px block schedule PNG across full, partial, empty and undated schedules`, async () => {
    const zoom = size / 480;
    const stride = size + 1;
    for (const row of [
      {hours: "00:00–23:59", queue: "1.1", day: "2026-01-01"},
      {hours: "02:12–12:17, 19:48–22:20", queue: "6.2", day: ""},
      {hours: "", queue: "4.1", day: "2026-10-10"},
    ]) {
      for (const elapsed of [0, 437, 1439]) {
        const {pixels} = await decode(await scheduleChart(row, elapsed, size), size);
        assert.equal(pixels.length, stride * 384 * zoom);
      }
    }
    // Verify power-on vs power-off and half-hour split colors.
    const {pixels} = await decode(
      await scheduleChart({hours: "06:00–09:00, 14:30–16:00", queue: "2.2", day: "2026-12-14"}, 0, size),
      size,
    );
    const sample = (hour, minuteInHour) => {
      const r = Math.floor(hour / 6), c = hour % 6;
      const x = (84 + c * 64 + Math.floor((minuteInHour * 59) / 60)) * zoom;
      const y = (58 + r * 80 + 12) * zoom;
      return pixels[y * stride + 1 + x];
    };
    assert.equal(sample(0, 15), 1); // power on (mint green)
    assert.equal(sample(6, 15), 2); // power off (red)
    assert.equal(sample(14, 10), 1); // first half of 14:00 is power on
    assert.equal(sample(14, 45), 2); // second half of 14:00 is power off
  });
}

test("reuses Telegram photos, refreshes rejected IDs and isolates schedules and sizes", async t => {
  const row = {scope: "uman", day: "2026-12-13", queue: "2.2", hours: "02:00–04:00", post_id: 1};
  const calls = [];
  const env = {
    BOT_TOKEN: "chart-cache-test", WEBHOOK_SECRET: "test",
    DB: {prepare: () => ({bind: () => ({
      first: async () => ({queue: row.queue}),
      all: async () => ({results: [row]}),
    })})},
  };
  async function today(chat) {
    await worker.fetch(new Request("https://worker.example/telegram", {
      method: "POST", headers: {"X-Telegram-Bot-Api-Secret-Token": "test"},
      body: JSON.stringify({message: {text: "Сьогодні", chat: {id: chat, type: "private"}}}),
    }), env);
  }
  t.mock.method(globalThis, "fetch", async (url, {body}) => {
    calls.push(body);
    if (calls.length === 3) return Response.json({ok: false, error_code: 400}, {status: 400});
    return Response.json({ok: true, result: {photo: [{file_id: "small"}, {file_id: "photo-" + calls.length}]}});
  });
  await today(1);
  assert.ok(calls[0].get("photo") instanceof Blob);
  row.post_id = 2;
  await today(2);
  assert.equal(calls[1].get("photo"), "photo-1");
  assert.equal(calls[1].get("chat_id"), "2");
  assert.match(calls[1].get("caption"), /\/2"/);
  await today(3);
  assert.equal(calls[2].get("photo"), "photo-1");
  assert.ok(calls[3].get("photo") instanceof Blob);
  await today(4);
  assert.equal(calls[4].get("photo"), "photo-4");
  row.hours = "02:00–05:00";
  await today(5);
  await decode(calls[5].get("photo"), 480);
  env.CHART_SIZE = "960";
  await today(6);
  await decode(calls[6].get("photo"), 960);
  assert.equal(calls.length, 7);
});
