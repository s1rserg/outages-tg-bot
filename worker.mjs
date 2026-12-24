import {intervalsFromMinutes, rebuildDay, localClock, upcomingOutages} from "./schedule-history.mjs";
import { scheduleChart, outageMinutes } from "./chart.mjs";
import { askGemini, needsGemini } from "./gemini.mjs";

const channel = "pat_cherkasyoblenergo";
const months = "січня лютого березня квітня травня червня липня серпня вересня жовтня листопада грудня".split(" ");
const datePattern = new RegExp("(?:(?:на|з)\\s+)?(\\d{1,2})\\s+(" + months.join("|") + ")", "giu");

function kyivDay(date) {
  const parts = new Intl.DateTimeFormat("en", {
    timeZone: "Europe/Kyiv", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map(({type, value}) => [type, value]));
  return [values.year, values.month, values.day].join("-");
}

const queues = Array.from({length: 6}, (_, index) => [`${index + 1}.1`, `${index + 1}.2`]).flat();

function explicitDays(text, published) {
  const days = new Set();
  for (const match of text.matchAll(datePattern)) {
    const month = months.indexOf(match[2].toLowerCase()) + 1;
    const publishedMonth = Number(published.slice(5, 7));
    const year = Number(published.slice(0, 4)) + (publishedMonth === 12 && month === 1 ? 1 : publishedMonth === 1 && month === 12 ? -1 : 0);
    const date = new Date(Date.UTC(year, month - 1, Number(match[1])));
    if (date.getUTCMonth() === month - 1) days.add(date.toISOString().slice(0, 10));
  }
  return days;
}

export function parsePost(post) {
  const text = post.text.replace(/\u00a0/g, " ");
  const sections = text.split(/Години відсутності електропостачання/giu);
  const [heading, ...bodies] = sections;
  if (!bodies.length || !Number.isSafeInteger(post.id) || !post.datetime) return [];
  const timestamp = new Date(post.datetime);
  if (!Number.isFinite(timestamp.getTime())) return [];
  const published = kyivDay(timestamp);
  const day = explicitDays(heading, published).values().next().value ?? "";

  const schedules = [];
  for (const [index, body] of bodies.entries()) {
    const allConsumers = /^[ \t*]*для (?:всіх|усіх) споживачів Черкаської області[ \t:*]*(?:\r?\n|$)/iu.test(body);
    const hasRegionalLabel = allConsumers || /^[ \t*]*по області(?=[ \t(:*]|$)/iu.test(body);
    const previous = sections[index];
    const uman = !hasRegionalLabel && (
      /Уманськ/iu.test(index === 0 ? heading : previous) &&
      /тимчасов|індивідуальн/iu.test(index === 0 ? heading : previous)
    );
    const regional = hasRegionalLabel || (index === 0 && day && /ГПВ|графік\p{L}* погодинних відключень/iu.test(heading));
    if (!uman && !regional) continue;

    const rows = body.matchAll(/^[ \t*]*([1-6]\.[12])(?=[ \t*:–—-])[ \t*]*[:–—-]?[ \t]*([^\n]+)/gmu);
    for (const [, queue, row] of rows) {
      const intervals = [...row.matchAll(/((?:[01]\d|2[0-3]):[0-5]\d)\s*[-–—−]\s*((?:[01]\d|2[0-3]):[0-5]\d|24:00)/gu)]
        .filter(([, start, end]) => start < end)
        .map(([, start, end]) => start + "–" + end);
      const hours = [...new Set(intervals)].sort().join(", ");
      if (!hours && !/без відключень|не (?:застосовуються|вимикається|відключається)|відключень не буде/iu.test(row)) continue;
      schedules.push({id: post.id, scope: uman ? "uman" : "oblast", day, queue, hours,
        ...(allConsumers && day ? {appliesToUman: true} : {})});
    }
    // A new schedule for all consumers lists only the queues with outages. Updates may
    // instead drop queues whose outages have already passed, so they prove nothing.
    const isNew = !/оновлен|коригув|змін|додатков/iu.test(heading);
    if (allConsumers && day && isNew && schedules.some(row => row.appliesToUman)) {
      for (const queue of queues) {
        const mentioned = new RegExp("(?<![\\d.])" + queue.replace(".", "\\.") + "(?![\\d.])", "u").test(text);
        if (!mentioned) schedules.push({id: post.id, scope: "oblast", day, queue, hours: "", appliesToUman: true});
      }
    }
  }
  return schedules;
}

async function readFeed() {
  const response = await fetch("https://t.me/s/" + channel, {signal: AbortSignal.timeout(15000)});
  if (!response.ok) throw new Error("Telegram feed HTTP " + response.status);
  const posts = [];
  let post;
  await new HTMLRewriter()
    .on(".tgme_widget_message[data-post]", {
      element(element) {
        const id = Number(element.getAttribute("data-post")?.split("/").pop());
        post = { id, text: "", datetime: "" };
        posts.push(post);
      },
    })
    .on(".tgme_widget_message_text", {
      text(chunk) { if (post) post.text += chunk.text; },
    })
    .on(".tgme_widget_message_text br", {
      element() { if (post) post.text += "\n"; },
    })
    .on(".tgme_widget_message_date time", {
      element(element) { if (post) post.datetime = element.getAttribute("datetime"); },
    })
    .transform(response).arrayBuffer();
  if (!posts.length) throw new Error("Telegram feed contained no channel posts");
  return posts;
}

function compactKeyboard(...keyboard) {
  return {keyboard, resize_keyboard: true, one_time_keyboard: true};
}

const menu = compactKeyboard(["Сьогодні", "Підчерга"], ["Довідка", "Нагадування"]);
const queuePicker = compactKeyboard(
  queues.slice(0, 4), queues.slice(4, 8), queues.slice(8), ["Назад"],
);

async function send(env, chat, message, keyboard, parseMode) {
  const response = await fetch("https://api.telegram.org/bot" + env.BOT_TOKEN + "/sendMessage", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chat, text: message, parse_mode: parseMode, reply_markup: keyboard, link_preview_options: { is_disabled: true } }),
    signal: AbortSignal.timeout(10000),
  });
  const result = await response.json();
  return { ok: response.ok && result.ok, status: result.error_code ?? response.status };
}

function duration(minutes) {
  if (minutes < 60) return minutes + " хв";
  const hours = Math.floor(minutes / 60);
  return hours + " год" + (minutes % 60 ? " " + minutes % 60 + " хв" : "");
}

const scheduleDate = new Intl.DateTimeFormat("uk-UA", {
  day: "numeric", month: "long", timeZone: "UTC",
});

export function format(row) {
  const updated = row.revision > 1;
  const title = updated ? "🔄 Графік оновлено" : row.revision === 1 ? "📅 Новий графік" : "📅 Графік";
  const date = row.day ? scheduleDate.format(new Date(row.day)) : "дату не вказано";
  const minutes = outageMinutes(row.hours);
  const total = minutes.reduce((sum, value) => sum + value, 0);
  const partial = row.day_complete === 0;
  const lines = [
    "<b>" + title + " · " + date + "</b>",
    "Умань · підчерга " + row.queue,
    "",
  ];

  if (partial) lines.push("⚠️ Графік неповний");
  if (!total) {
    if (partial) lines.push("Години відключень не вказані.");
    else if (updated && row.day && row.previous_hours) lines.push("🟢 Усі відключення скасовано");
    else lines.push("🟢 Відключень не заплановано");
  } else {
    if (updated && row.day && !partial && row.previous_hours != null) {
      const previous = outageMinutes(row.previous_hours);
      const added = intervalsFromMinutes(minutes.map((off, i) => off && !previous[i]));
      const removed = intervalsFromMinutes(previous.map((off, i) => off && !minutes[i]));
      if (added) lines.push("🔴 Додали відключення: " + added);
      if (removed) lines.push("🟢 Скасували відключення: " + removed);
      if (added || removed) lines.push("");
    }
    lines.push("<b>Без світла — " + duration(total) + "</b>");
    for (const interval of intervalsFromMinutes(minutes).split(", ")) {
      lines.push("🔴 " + interval);
    }
    if (!partial && total < 1440) lines.push("", "🟢 Зі світлом — " + duration(1440 - total));
  }
  lines.push("", '<a href="https://t.me/' + channel + '/' + row.post_id + '">Черкасиобленерго</a>');
  return lines.join("\n");
}

export function isUmanNotice(text) {
  return /Уманськ/iu.test(text) &&
    /відключенн|електропостачан|знеструм|електроенерг/iu.test(text) &&
    /відхиленн|можливі перебої|аварійн|поза графіком|не дотрим|зміна черг|змін[а-яіїєґ]* підчерг/iu.test(text);
}

async function saveNotices(db, posts) {
  const today = kyivDay(new Date());
  const notices = new Map();
  for (const post of posts) {
    if (!post.datetime || !Number.isSafeInteger(post.id) || !isUmanNotice(post.text)) continue;
    const timestamp = new Date(post.datetime);
    if (!Number.isFinite(timestamp.getTime())) continue;
    const published = kyivDay(timestamp);
    const explicit = explicitDays(post.text, published);
    const day = explicit.size ? [...explicit].sort().at(-1) : published;
    if (day < today) continue;
    notices.set(post.id, {post_id: post.id, text: post.text, day});
  }
  if (!notices.size) return;
  await db.prepare(`
    INSERT INTO outages_bot.notices (post_id, text, day)
    SELECT post_id, text, day FROM jsonb_populate_recordset(NULL::outages_bot.notices, $1)
    ORDER BY post_id
    ON CONFLICT(post_id) DO UPDATE SET text = excluded.text, day = excluded.day,
      revision = notices.revision + 1 WHERE notices.text <> excluded.text
  `).bind(JSON.stringify([...notices.values()])).run();
}

async function deliverNotices(env) {
  const today = kyivDay(new Date());
  const {results} = await env.DB.prepare(`
    WITH expired AS (
      DELETE FROM outages_bot.notice_deliveries d USING outages_bot.notices n
      WHERE d.post_id = n.post_id AND n.day < $1
    )
    SELECT d.*, n.text FROM outages_bot.notice_deliveries d JOIN outages_bot.notices n USING (post_id, revision)
    WHERE n.day >= $1
    ORDER BY post_id, chat_id LIMIT 10
  `).bind(today).all();
  for (const row of results) {
    const text = "⚠️ Повідомлення для Уманського району\n\n" + row.text.slice(0, 3700) +
      "\n\nДжерело: https://t.me/" + channel + "/" + row.post_id;
    try {
      const result = await send(env, row.chat_id, text);
      if (result.status === 429) break;
      if (result.status === 403) {
        await env.DB.prepare("DELETE FROM outages_bot.subscribers WHERE chat_id = $1").bind(row.chat_id).run();
      } else if (result.ok) {
        await env.DB.prepare("DELETE FROM outages_bot.notice_deliveries WHERE post_id = $1 AND revision = $2 AND chat_id = $3")
          .bind(row.post_id, row.revision, row.chat_id).run();
      }
    } catch {
      console.error("Uman notice delivery failed");
    }
  }
}

function kyivMinute(now) {
  const [hour, minute] = localClock(now).split(":").map(Number);
  return hour * 60 + minute;
}

export function elapsedMinutes(row, now) {
  return row.revision > 1 && row.day === kyivDay(now) ? kyivMinute(now) : 0;
}

// Telegram photo IDs are bot-specific. Keep only a small, per-isolate cache.
// Captions and keyboards are always built for the current recipient.
const photoIds = new Map();

async function sendSchedules(env, chat, rows, charts = new Map(), keyboard) {
  const caption = rows.map(format).join("\n\n");
  try {
    const album = rows.length > 1;
    const now = new Date();
    const size = env.CHART_SIZE === "960" ? 960 : 480;
    const photos = rows.map(row => {
      const elapsed = elapsedMinutes(row, now);
      const key = JSON.stringify([env.BOT_TOKEN.split(":")[0], size, row.scope, row.day, row.queue, row.hours, elapsed]);
      return {row, elapsed, key, id: album ? undefined : photoIds.get(key)};
    });
    const photo = photos[0];
    const method = album ? "sendMediaGroup" : "sendPhoto";
    for (let attempt = 0; attempt < 2; attempt++) {
      const form = new FormData();
      form.set("chat_id", String(chat));
      for (const [index, {row, elapsed, key, id}] of photos.entries()) {
        if (id) {
          form.set("photo", id);
        } else {
          if (!charts.has(key)) charts.set(key, await scheduleChart(row, elapsed, size));
          form.set(album ? "chart" + index : "photo", charts.get(key), row.scope + ".png");
        }
      }
      if (album) {
        form.set("media", JSON.stringify(rows.map((row, index) => ({
          type: "photo", media: "attach://chart" + index, caption: index === 0 ? caption : undefined,
          parse_mode: index === 0 ? "HTML" : undefined,
        }))));
      } else {
        form.set("caption", caption);
        if (keyboard) form.set("reply_markup", JSON.stringify(keyboard));
        form.set("parse_mode", "HTML");
      }
      const response = await fetch("https://api.telegram.org/bot" + env.BOT_TOKEN + "/" + method, {
        method: "POST", body: form, signal: AbortSignal.timeout(10000),
      });
      const result = await response.json();
      // Only retry a rejected cached ID. Never resend an ambiguous network failure.
      if (result.error_code === 400) {
        if (!photo.id) break;
        photoIds.delete(photo.key);
        photo.id = undefined;
        continue;
      }
      const id = result.result?.photo?.at(-1)?.file_id;
      if (response.ok && result.ok && !album && !photo.id && id) {
        if (photoIds.size >= 64) photoIds.delete(photoIds.keys().next().value);
        photoIds.set(photo.key, id);
      }
      return {ok: response.ok && result.ok, status: result.error_code ?? response.status};
    }
  } catch {
    console.error("Schedule photo could not be generated or sent");
  }
  return send(env, chat, caption, keyboard, "HTML");
}

async function showToday(env, chat, queue, keyboard) {
  const today = kyivDay(new Date());
  const {results} = await env.DB.prepare(`
    SELECT scope, day, queue, hours, post_id, day_complete FROM outages_bot.schedules
    WHERE scope = 'uman' AND queue = $1 AND (day = $2 OR day = '')
    ORDER BY scope, day DESC
  `).bind(queue, today).all();
  const schedules = new Map();
  for (const row of results) {
    if (!schedules.has(row.scope)) schedules.set(row.scope, row);
  }
  if (schedules.size === 0) {
    await send(env, chat, "Поки немає графіка на сьогодні для підчерги " + queue +
      ". Спробуй ще раз після наступної перевірки каналу.", keyboard);
    return;
  }
  await sendSchedules(env, chat, [...schedules.values()], undefined, keyboard);
}

function scheduleKey({scope, day, queue}) {
  return [scope, day, queue].join("/");
}

async function readGeminiRows(env, raw, published, allowRequest) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw.id + "\n" + raw.text));
  const key = Array.from(new Uint8Array(hash), value => value.toString(16).padStart(2, "0")).join("");
  const cached = await env.DB.prepare("SELECT rows_json FROM outages_bot.gemini_post_cache WHERE source_hash = $1").bind(key).first();
  if (cached) return {rows: JSON.parse(cached.rows_json), requested: false};
  const allowedDays = explicitDays(raw.text, published);
  if (/сьогодні/iu.test(raw.text)) allowedDays.add(published);
  if (/завтра/iu.test(raw.text)) {
    const tomorrow = new Date(Date.parse(published) + 86400000);
    allowedDays.add(tomorrow.toISOString().slice(0, 10));
  }
  if (!allowRequest || !allowedDays.size) return {rows: [], requested: false};
  const rows = await askGemini(env, raw.text, published, allowedDays);
  await env.DB.prepare("INSERT INTO outages_bot.gemini_post_cache (source_hash, rows_json) VALUES ($1, $2) ON CONFLICT (source_hash) DO NOTHING")
    .bind(key, JSON.stringify(rows)).run();
  return {rows, requested: true};
}

async function updateSchedules(env) {
  const db = env.DB;
  const today = kyivDay(new Date());
  const latest = new Map();
  const sourceWrites = new Map();
  let requestsLeft = 3;
  const posts = (await readFeed()).sort((a, b) => a.id - b.id);
  await saveNotices(db, posts);
  for (const raw of posts) {
    const parsed = parsePost(raw);
    const timestamp = new Date(raw.datetime);
    if (env.GEMINI_API_KEY && Number.isSafeInteger(raw.id) && raw.datetime &&
        Number.isFinite(timestamp.getTime()) && needsGemini(raw.text, parsed)) {
      try {
        const published = kyivDay(timestamp);
        const {rows, requested} = await readGeminiRows(env, raw, published, requestsLeft > 0);
        if (requested) requestsLeft--;
        for (const row of rows) {
          if (row.day < today) continue;
          const key = scheduleKey(row);
          const recognized = parsed.findIndex(item => scheduleKey(item) === key);
          if (recognized >= 0 && row.kind === "full") continue;
          let intervals = row.intervals;
          if (row.kind === "replace") {
            const base = await db.prepare("SELECT hours, post_id FROM outages_bot.schedules WHERE scope = $1 AND day = $2 AND queue = $3")
              .bind(row.scope, row.day, row.queue).first();
            const pending = latest.get(key);
            const hours = (pending && pending.id >= (base?.post_id ?? 0) ? pending.hours : base?.hours)?.split(", ");
            const [old, replacement] = intervals;
            if (!hours?.includes(old) || (base && base.post_id > raw.id)) continue;
            intervals = hours.map(hour => hour === old ? replacement : hour);
          }
          const schedule = {...row, id: raw.id, hours: [...new Set(intervals)].sort().join(", ")};
          if (recognized >= 0) parsed[recognized] = schedule;
          else parsed.push(schedule);
        }
      } catch {
        requestsLeft = 0;
        console.error("Gemini schedule fallback failed");
      }
    }
    for (const post of parsed) {
      if ((post.scope !== "uman" && !post.appliesToUman) || (post.day && post.day < today)) continue;
      const key = scheduleKey({...post, scope: "uman"});
      sourceWrites.set(post.id + "/" + scheduleKey(post), {
        post_id: post.id, scope: post.scope, day: post.day, queue: post.queue, hours: post.hours,
        published: raw.datetime,
        is_update: Number(/оновлен|коригув/iu.test(raw.text.slice(0, raw.text.indexOf("Години відсутності")))),
      });
      if (post.scope === "uman" || latest.get(key)?.scope !== "uman") latest.set(key, post);
    }
  }
  if (!latest.size) return;
  await db.prepare(`
    INSERT INTO outages_bot.schedule_sources (post_id, scope, day, queue, hours, published, is_update)
    SELECT post_id, scope, day, queue, hours, published, is_update
    FROM jsonb_populate_recordset(NULL::outages_bot.schedule_sources, $1)
    ORDER BY post_id, scope, day, queue
    ON CONFLICT(post_id, scope, day, queue) DO UPDATE SET hours = excluded.hours,
      published = excluded.published, is_update = excluded.is_update
    WHERE schedule_sources.hours <> excluded.hours
      OR schedule_sources.published <> excluded.published
      OR schedule_sources.is_update <> excluded.is_update
  `).bind(JSON.stringify([...sourceWrites.values()])).run();

  const keys = [...latest.values()].map(({day, queue}) => ({day, queue}));
  const {results} = await db.prepare(`
    SELECT source.* FROM outages_bot.schedule_sources source
    JOIN jsonb_to_recordset($1) AS requested(day text, queue text) USING (day, queue)
    ORDER BY day, queue, post_id
  `).bind(JSON.stringify(keys)).all();
  const histories = new Map();
  for (const source of results) {
    const key = source.day + "/" + source.queue;
    if (!histories.has(key)) histories.set(key, []);
    histories.get(key).push(source);
  }
  const schedules = [...histories.values()].map(history => {
    // A province-wide schedule can fill in the day before a Uman-specific update.
    const firstUman = history.find(source => source.scope === "uman");
    const sources = firstUman
      ? history.filter(source => source.scope === "uman" || source.post_id < firstUman.post_id)
      : history;
    const {day, queue, post_id} = sources.at(-1);
    return {day, queue, post_id, ...rebuildDay(sources)};
  });
  await db.prepare(`
    INSERT INTO outages_bot.schedules (scope, day, queue, post_id, hours, day_complete)
    SELECT 'uman', candidate.day, candidate.queue, candidate.post_id, candidate.hours, candidate.day_complete
    FROM jsonb_populate_recordset(NULL::outages_bot.schedules, $1) AS candidate
    WHERE candidate.post_id = (
      SELECT COALESCE(MAX(CASE WHEN scope = 'uman' THEN post_id END), MAX(post_id))
      FROM outages_bot.schedule_sources WHERE day = candidate.day AND queue = candidate.queue
    )
    ORDER BY candidate.day, candidate.queue
    ON CONFLICT(scope, day, queue) DO UPDATE SET post_id = excluded.post_id,
      hours = excluded.hours, day_complete = excluded.day_complete,
      revision = schedules.revision + CASE
        WHEN schedules.hours <> excluded.hours OR schedules.day_complete <> excluded.day_complete THEN 1 ELSE 0
      END
    WHERE (excluded.post_id >= schedules.post_id OR EXISTS (
        SELECT 1 FROM outages_bot.schedule_sources
        WHERE scope = 'oblast' AND day = schedules.day AND queue = schedules.queue AND post_id = schedules.post_id
      ))
      AND (excluded.post_id <> schedules.post_id OR excluded.hours <> schedules.hours OR excluded.day_complete <> schedules.day_complete)
  `).bind(JSON.stringify(schedules)).run();
}

async function deliver(env) {
  const today = kyivDay(new Date());
  const {results} = await env.DB.prepare(`
    WITH expired AS (
      DELETE FROM outages_bot.deliveries WHERE day <> '' AND day < $1
    ), pending AS (
      SELECT d.*, s.hours, s.post_id, s.day_complete FROM outages_bot.deliveries d
      JOIN outages_bot.schedules s USING (scope, day, queue, revision)
      WHERE s.scope = 'uman' AND (s.day = '' OR s.day >= $1)
    ), groups AS (
      SELECT chat_id, queue, day, post_id FROM pending
      GROUP BY chat_id, queue, day, post_id ORDER BY MIN(revision), chat_id, post_id LIMIT 10
    )
    SELECT pending.* FROM pending JOIN groups USING (chat_id, queue, day, post_id)
    ORDER BY chat_id, post_id, day, scope
  `).bind(today).all();
  const groups = new Map();
  for (const row of results) {
    const key = JSON.stringify([row.chat_id, row.queue, row.day, row.post_id]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  const charts = new Map();
  for (const rows of groups.values()) {
    const [{chat_id: chat}] = rows;
    try {
      const result = await sendSchedules(env, chat, rows, charts);
      if (result.status === 429) break;
      if (result.status === 403) {
        await env.DB.prepare("DELETE FROM outages_bot.subscribers WHERE chat_id = $1").bind(chat).run();
      } else if (result.ok) {
        await env.DB.prepare(`
          DELETE FROM outages_bot.deliveries pending
          USING jsonb_populate_recordset(NULL::outages_bot.deliveries, $1) AS sent
          WHERE (pending.scope, pending.day, pending.queue, pending.revision, pending.chat_id) =
            (sent.scope, sent.day, sent.queue, sent.revision, sent.chat_id)
        `).bind(JSON.stringify(rows)).run();
      } else {
        console.error("Telegram delivery failed", result.status);
      }
    } catch {
      console.error("Telegram delivery request failed");
    }
  }
}

async function deliverReminders(env) {
  const now = new Date();
  const day = kyivDay(now);
  const minute = kyivMinute(now);
  const tomorrow = kyivDay(new Date(now.getTime() + 86400000));
  const {results} = await env.DB.prepare(`
    SELECT u.chat_id, u.queue, s.hours, s.day FROM outages_bot.subscribers u JOIN outages_bot.schedules s ON s.queue=u.queue
    WHERE u.reminders=1 AND s.scope='uman' AND s.day IN ($1,$2)
  `).bind(day, tomorrow).all();
  let sent = 0;
  for (const subscriber of results) {
    const relativeMinute = minute - (subscriber.day === tomorrow ? 1440 : 0);
    for (const start of upcomingOutages(subscriber.hours, relativeMinute)) {
      if (sent >= 10) return;
      const claim = await env.DB.prepare(
        "INSERT INTO outages_bot.reminder_sent (chat_id, day, queue, start) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING RETURNING chat_id"
      ).bind(subscriber.chat_id, subscriber.day, subscriber.queue, start).first();
      if (!claim) continue;
      sent++;
      try {
        const remaining = Number(start.slice(0, 2))*60 + Number(start.slice(3)) - relativeMinute;
        const result = await send(env, subscriber.chat_id, "⏰ Умань · підчерга " + subscriber.queue +
          "\nЗа " + remaining + " хв, о " + start + ", за графіком почнеться відключення.");
        if (!result.ok) throw new Error("Reminder rejected");
      } catch {
        await env.DB.prepare("DELETE FROM outages_bot.reminder_sent WHERE chat_id=$1 AND day=$2 AND queue=$3 AND start=$4")
          .bind(subscriber.chat_id, subscriber.day, subscriber.queue, start).run();
      }
    }
  }
}

const buttons = {
  "Сьогодні": "/today",
  "Підчерга": "/queue",
  "Довідка": "/help",
  "Нагадування": "/reminders",
  "Увімкнути нагадування": "/reminders on",
  "Вимкнути нагадування": "/reminders off",
  "Назад": "/menu",
};

// Clients may still have the previous layout until their first tap.
const legacyButtons = {
  "⏰ Нагадування за 20 хв": "/reminders",
  "✅ Увімкнути нагадування": "/reminders on",
  "❌ Вимкнути нагадування": "/reminders off",
  "📅 Графік на сьогодні": "/today",
  "🔔 Увімкнути сповіщення": "/start",
  "⚙️ Обрати підчергу": "/queue",
  "🔕 Вимкнути сповіщення": "/stop",
  "❔ Довідка": "/help",
  "↩️ Назад": "/menu",
};
export default {
  async scheduled(event, env) {
    // Refresh the feed every five minutes and keep delivery on the cron's cadence.
    const refreshFeed = Math.floor(event.scheduledTime / 60000) % 5 === 0;
    const stages = [
      ...(refreshFeed ? [["updateSchedules", updateSchedules]] : []),
      ["deliverNotices", deliverNotices],
      ["deliver", deliver],
      ["deliverReminders", deliverReminders],
    ];
    let failed = false;
    for (const [name, run] of stages) {
      try {
        await run(env);
        console.log("stage completed", name);
      } catch (error) {
        failed = true;
        console.error("stage failed", name, String(error?.message ?? error).replace(/bot[0-9]+:[A-Za-z0-9_-]+/g, "bot[redacted]"));
      }
    }
    if (failed) throw new Error("Scheduled bot stages failed; see stage logs");
  },
  async fetch(request, env) {
    if (new URL(request.url).pathname === "/health" && request.method === "GET") {
      try {
        await env.DB.prepare("SELECT reminders FROM outages_bot.subscribers LIMIT 1").all();
        await env.DB.prepare("SELECT day_complete FROM outages_bot.schedules LIMIT 1").all();
        await env.DB.prepare("SELECT post_id FROM outages_bot.schedule_sources LIMIT 1").all();
        await env.DB.prepare("SELECT start FROM outages_bot.reminder_sent LIMIT 1").all();
        const configured = Boolean(env.BOT_TOKEN && env.WEBHOOK_SECRET);
        return Response.json({ok: configured, database: "ready", secrets: configured ? "ready" : "missing"},
          {status: configured ? 200 : 503});
      } catch {
        return Response.json({ok: false, database: "unavailable"}, {status: 503});
      }
    }
    if (new URL(request.url).pathname !== "/telegram" || request.method !== "POST") {
      return new Response("Not found", {status: 404});
    }
    if (!env.WEBHOOK_SECRET || request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.WEBHOOK_SECRET) {
      return new Response("Forbidden", {status: 403});
    }
    const {message} = await request.json();
    if (message?.chat?.type !== "private") return new Response("OK");
    const chat = message.chat.id;
    const input = (message.text ?? "").trim();
    const queueButton = /^(?:Підчерга )?([1-6]\.[12])$/u.exec(input);
    const action = queueButton ? "/queue " + queueButton[1]
      : Object.hasOwn(buttons, input) ? buttons[input]
      : Object.hasOwn(legacyButtons, input) ? legacyButtons[input] : input;
    const [address, ...args] = action.split(/\s+/u);
    const command = address.split("@")[0];
    // Re-sending the keyboard on every answer would reopen it after each tap.
    const restoreMenu = Object.hasOwn(buttons, input) ? undefined : menu;
    if (command === "/menu") {
      await send(env, chat, "Обери дію.", menu);
    } else if (command === "/start") {
      const subscriber = await env.DB.prepare(
        "INSERT INTO outages_bot.subscribers (chat_id) VALUES ($1) ON CONFLICT(chat_id) DO UPDATE SET chat_id = excluded.chat_id RETURNING queue"
      ).bind(chat).first();
      await send(env, chat, "Підписка активна. Твоя підчерга — " + subscriber.queue +
        ". Щоб змінити її, натисни «Підчерга». Меню можна відкрити значком клавіатури біля поля вводу.", menu);
      await showToday(env, chat, subscriber.queue);
    } else if (command === "/today") {
      const subscriber = await env.DB.prepare("SELECT queue FROM outages_bot.subscribers WHERE chat_id = $1").bind(chat).first();
      if (subscriber) await showToday(env, chat, subscriber.queue, restoreMenu);
      else await send(env, chat, "Щоб побачити графік, обери свою підчергу.", queuePicker);
    } else if (command === "/queue") {
      if (args.length === 0) {
        const subscriber = await env.DB.prepare("SELECT queue FROM outages_bot.subscribers WHERE chat_id = $1").bind(chat).first();
        await send(env, chat, subscriber
          ? "Твоя підчерга — " + subscriber.queue + ". Обери іншу або натисни «Назад»."
          : "Обери підчергу, щоб отримувати графік.", queuePicker);
      } else if (args.length === 1 && queues.includes(args[0])) {
        await env.DB.prepare(
          "INSERT INTO outages_bot.subscribers (chat_id, queue) VALUES ($1, $2) ON CONFLICT(chat_id) DO UPDATE SET queue = excluded.queue"
        ).bind(chat, args[0]).run();
        await send(env, chat, "Підчерга " + args[0] + " збережена. Надсилатиму оновлення уманського графіка для неї.", menu);
        await showToday(env, chat, args[0]);
      } else {
        await send(env, chat, "Обери підчергу від 1.1 до 6.2.", queuePicker);
      }
    } else if (command === "/stop") {
      await env.DB.prepare("DELETE FROM outages_bot.subscribers WHERE chat_id = $1").bind(chat).run();
      await send(env, chat, "Підписку вимкнено. Щоб поновити її, натисни «Підчерга».", menu);
    } else if (command === "/reminders") {
      const subscriber = await env.DB.prepare("SELECT reminders FROM outages_bot.subscribers WHERE chat_id=$1").bind(chat).first();
      if (!subscriber) {
        await send(env, chat, "Спочатку обери підчергу.", queuePicker);
      } else {
        const changed = args[0] === "on" || args[0] === "off";
        if (changed) {
          await env.DB.prepare("UPDATE outages_bot.subscribers SET reminders=$1 WHERE chat_id=$2")
            .bind(Number(args[0] === "on"), chat).run();
          subscriber.reminders = Number(args[0] === "on");
        }
        const toggle = subscriber.reminders ? "Вимкнути нагадування" : "Увімкнути нагадування";
        await send(env, chat, "Нагадування за 15–20 хв до відключення " +
          (subscriber.reminders ? "увімкнені." : "вимкнені."),
          changed ? menu : compactKeyboard([toggle], ["Назад"]));
      }
    } else if (command === "/help") {
      await send(env, chat, [
        "Сьогодні — графік твоєї підчерги.",
        "Підчерга — переглянути або змінити номер.",
        "Нагадування — увімкнути чи вимкнути попередження за 15–20 хв.",
        "",
        "Зеленим позначено години зі світлом, червоним — відключення.",
        "",
        "Щоб знову відкрити меню, натисни значок клавіатури біля поля вводу.",
        "Підписатися — /start · Відписатися — /stop",
      ].join("\n"), restoreMenu);
    }
    return new Response("OK");
  },
};
