import assert from "node:assert/strict";
import {test} from "node:test";
import {scheduleChart} from "./chart.mjs";
import {needsGemini, verifyGeminiRows} from "./gemini.mjs";
import worker, {elapsedMinutes, format, isUmanNotice} from "./worker.mjs";

const day = "2026-11-18";
const mainMenu = {
  keyboard: [["Сьогодні", "Підчерга"], ["Довідка", "Нагадування"]],
  resize_keyboard: true, one_time_keyboard: true,
};

test("Gemini fallback checks source intervals and catches cancellations without times", () => {
  const text = "ГПВ на 18 листопада. Для 2.2 відключення 6:00 - 08:30.";
  const row = {day, scope: "oblast", queue: "2.2", kind: "full", evidence: text};
  assert.equal(needsGemini(text, []), true);
  assert.equal(needsGemini("ГПВ по всій області на сьогодні скасовано", []), true);
  assert.deepEqual(verifyGeminiRows({rows: [{...row, intervals: ["06:00–08:30"]}]}, text, new Set([day])),
    [{day, scope: "oblast", queue: "2.2", kind: "full", intervals: ["06:00–08:30"]}]);
  assert.deepEqual(verifyGeminiRows({rows: [{...row, intervals: ["06:00–09:30"]}]}, text, new Set([day])), []);
});

test("today requests only the Uman schedule and sends one diagram", async t => {
  const schedules = [
    {day, scope: "uman", queue: "2.2", hours: "06:00–09:00", post_id: 1},
  ];
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, request) => {
    calls.push({url, form: request.body});
    return Response.json({ok: true});
  });
  const env = {
    BOT_TOKEN: "test",
    WEBHOOK_SECRET: "test",
    DB: {prepare: sql => {
      if (sql.includes("FROM outages_bot.schedules")) assert.match(sql, /scope = 'uman'/u);
      return {bind: () => ({
      first: async () => ({queue: "2.2"}),
      all: async () => ({results: schedules}),
    })}; }},
  };
  await worker.fetch(new Request("https://worker.example/telegram", {
    method: "POST",
    headers: {"X-Telegram-Bot-Api-Secret-Token": "test"},
    body: JSON.stringify({message: {text: "/today", chat: {id: 1, type: "private"}}}),
  }), env);
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /sendPhoto$/u);
  assert.deepEqual(JSON.parse(calls[0].form.get("reply_markup")), mainMenu);
  assert.equal(calls[0].form.get("parse_mode"), "HTML");
  assert.match(calls[0].form.get("caption"), /^<b>📅 Графік · /u);
  assert.match(calls[0].form.get("caption"), /Умань[\s\S]+Без світла — 3 год[\s\S]+Зі світлом — 21 год/u);
  const png = new DataView(await calls[0].form.get("photo").arrayBuffer());
  assert.equal(png.getUint32(16), 480);
  const single = new DataView(await (await scheduleChart(schedules[0])).arrayBuffer());
  assert.equal(single.getUint32(16), 480);
});

test("recognizes the Uman deviation notice without schedule intervals", () => {
  assert.equal(isUmanNotice("До уваги споживачів Уманського району. Сьогодні протягом дня в Уманському районі можливі незначні відхилення від графіків погодинних відключень електроенергії."), true);
  assert.equal(isUmanNotice("У Черкасах можливі відхилення від графіків відключень"), false);
  assert.equal(isUmanNotice("В Уманському районі відкрито новий офіс"), false);
});

test("daily totals count overlapping intervals only once", () => {
  const text = format({queue: "2.2", day, post_id: 1, hours: "06:00–08:30, 08:00–09:00, 23:30–24:00"});
  assert.match(text, /Без світла — 3 год 30 хв/u);
  assert.match(text, /Зі світлом — 20 год 30 хв/u);
});

const schedule = {day, queue: "2.2", post_id: 12, day_complete: 1, revision: 1, hours: "06:00–09:00"};

test("new schedule shows the date, queue, merged times and linked source", () => {
  assert.equal(format({...schedule, hours: "06:00–08:00, 07:30–09:00"}), [
    "<b>📅 Новий графік · 18 листопада</b>",
    "Умань · підчерга 2.2",
    "",
    "<b>Без світла — 3 год</b>",
    "🔴 06:00–09:00",
    "",
    "🟢 Зі світлом — 21 год",
    "",
    '<a href="https://t.me/pat_cherkasyoblenergo/12">Черкасиобленерго</a>',
  ].join("\n"));
});

test("updates highlight only changed minutes before the current schedule", () => {
  const text = format({...schedule, revision: 2, previous_hours: "06:30–10:00"});
  assert.match(text, /Графік оновлено/u);
  assert.ok(text.includes("🔴 Додали відключення: 06:00–06:30\n🟢 Скасували відключення: 09:00–10:00\n\n<b>Без світла — 3 год</b>\n🔴 06:00–09:00"));
  assert.match(format({...schedule, revision: 2, previous_hours: "", hours: "23:30–24:00"}), /Без світла — 30 хв/u);
  assert.doesNotMatch(format({...schedule, revision: 2}), /Додали|Скасували/u);
});

test("distinguishes cancellations from partial, undated or initially clear schedules", () => {
  const clear = {...schedule, hours: ""};
  assert.match(format(clear), /Відключень не заплановано/u);
  const cancelled = {...clear, revision: 2, previous_hours: schedule.hours};
  assert.match(format(cancelled), /Усі відключення скасовано/u);
  assert.doesNotMatch(format({...cancelled, day: ""}), /скасовано/u);
  for (const hours of ["", schedule.hours]) {
    const text = format({...cancelled, day_complete: 0, hours});
    assert.match(text, /Графік неповний/u);
    assert.doesNotMatch(text, /скасовано|не заплановано|Зі світлом|Додали|Скасували/u);
  }
});

test("photo rejection keeps the formatted caption in the text fallback", async t => {
  let caption;
  let fallback;
  t.mock.method(globalThis, "fetch", async (url, request) => {
    if (url.endsWith("/sendPhoto")) {
      caption = request.body.get("caption");
      return Response.json({ok: false, error_code: 400}, {status: 400});
    }
    fallback = JSON.parse(request.body);
    return Response.json({ok: true});
  });
  const env = {
    BOT_TOKEN: "test", WEBHOOK_SECRET: "test",
    DB: {prepare: () => ({bind: () => ({
      first: async () => ({queue: schedule.queue}),
      all: async () => ({results: [{...schedule, scope: "uman"}]}),
    })})},
  };
  await worker.fetch(new Request("https://worker.example/telegram", {
    method: "POST",
    headers: {"X-Telegram-Bot-Api-Secret-Token": "test"},
    body: JSON.stringify({message: {text: "/today", chat: {id: 1, type: "private"}}}),
  }), env);
  assert.deepEqual(fallback.reply_markup, mainMenu);
  assert.equal(fallback.text, caption);
  assert.equal(fallback.parse_mode, "HTML");
});

test("only today's revisions get hatching, using the Kyiv date and clock", () => {
  const now = new Date("2026-11-17T22:35:00Z");
  const update = {...schedule, revision: 2};
  assert.equal(elapsedMinutes(update, now), 35);
  assert.equal(elapsedMinutes(schedule, now), 0);
  assert.equal(elapsedMinutes({...update, revision: undefined}, now), 0);
  assert.equal(elapsedMinutes({...update, day: ""}, now), 0);
  assert.equal(elapsedMinutes({...update, day: "2026-11-19"}, now), 0);
});

test("elapsed dimming covers past hours on both kinds of blocks and leaves the future unchanged", async () => {
  async function pixels(elapsed) {
    const png = new Uint8Array(await (await scheduleChart(schedule, elapsed)).arrayBuffer());
    const view = new DataView(png.buffer);
    // The renderer emits a single indexed PNG data chunk with unfiltered rows.
    for (let i = 8; i < png.length; i += view.getUint32(i) + 12) {
      if (new TextDecoder().decode(png.slice(i + 4, i + 8)) !== "IDAT") continue;
      const chunk = png.slice(i + 8, i + 8 + view.getUint32(i));
      return new Uint8Array(await new Response(new Blob([chunk]).stream()
        .pipeThrough(new DecompressionStream("deflate"))).arrayBuffer());
    }
    assert.fail("Missing PNG data");
  }
  const plain = await pixels(0);
  const dimmed = await pixels(450);
  for (const minute of [125, 415, 445, 455, 490, 800]) {
    const hour = Math.floor(minute / 60);
    const r = Math.floor(hour / 6);
    const c = hour % 6;
    const x = 84 + c * 64 + Math.floor(((minute % 60) * 59) / 60);
    const y = 58 + r * 80 + 12;
    const i = y * 481 + 1 + x;
    assert.equal(plain[i] !== dimmed[i], minute < 450, String(minute));
  }
});

test("compact menu supports legacy buttons, queue selection and reminders without typing commands", async t => {
  const replies = [];
  t.mock.method(globalThis, "fetch", async (url, request) => {
    replies.push(JSON.parse(request.body));
    return Response.json({ok: true});
  });
  const env = {
    BOT_TOKEN: "test", WEBHOOK_SECRET: "test",
    DB: {prepare: () => ({bind: () => ({
      first: async () => ({queue: "2.2", reminders: 0}),
      run: async () => {},
      all: async () => ({results: []}),
    })})},
  };
  async function tap(text) {
    await worker.fetch(new Request("https://worker.example/telegram", {
      method: "POST",
      headers: {"X-Telegram-Bot-Api-Secret-Token": "test"},
      body: JSON.stringify({message: {text, chat: {id: 1, type: "private"}}}),
    }), env);
    return replies.splice(0);
  }
  for (const input of ["❔ Довідка", "/menu", "Назад", "/help", "/stop"]) {
    assert.deepEqual((await tap(input))[0].reply_markup, mainMenu);
  }
  for (const input of ["Сьогодні", "Довідка"]) {
    assert.equal((await tap(input))[0].reply_markup, undefined);
  }
  for (const input of ["⚙️ Обрати підчергу", "Підчерга"]) {
    const [picker] = await tap(input);
    assert.equal(picker.reply_markup.one_time_keyboard, true);
    assert.deepEqual(picker.reply_markup.keyboard[0], ["1.1", "1.2", "2.1", "2.2"]);
    assert.deepEqual(picker.reply_markup.keyboard.at(-1), ["Назад"]);
  }
  const [saved, today] = await tap("3.1");
  assert.match(saved.text, /3\.1/u);
  assert.deepEqual(saved.reply_markup, mainMenu);
  assert.equal(today.reply_markup, undefined);
  const [reminders] = await tap("Нагадування");
  assert.deepEqual(reminders.reply_markup.keyboard, [["Увімкнути нагадування"], ["Назад"]]);
  const [enabled] = await tap("Увімкнути нагадування");
  assert.match(enabled.text, /увімкнені/u);
  assert.deepEqual(enabled.reply_markup, mainMenu);
  const [disabled] = await tap("Вимкнути нагадування");
  assert.match(disabled.text, /вимкнені/u);
  assert.deepEqual(disabled.reply_markup, mainMenu);
});
