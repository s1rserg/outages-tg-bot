import {readFileSync} from "node:fs";
import {DatabaseSync} from "node:sqlite";
import {createPostgresClient} from "../postgres.mjs";

const tables = {
  subscribers: ["chat_id", "queue", "reminders"],
  schedules: ["scope", "day", "queue", "post_id", "hours", "revision", "day_complete"],
  deliveries: ["scope", "day", "queue", "revision", "chat_id"],
  gemini_post_cache: ["source_hash", "rows_json", "cached_at"],
  notices: ["post_id", "text", "day", "revision"],
  notice_deliveries: ["post_id", "revision", "chat_id"],
  schedule_sources: ["post_id", "scope", "day", "queue", "hours", "published", "is_update"],
  reminder_sent: ["chat_id", "day", "queue", "start"],
};

const snapshot = process.argv[2];
if (!snapshot || !process.env.DATABASE_URL) {
  throw new Error("Usage: set DATABASE_URL and pass a complete Wrangler D1 SQL export");
}
const sqlite = new DatabaseSync(":memory:", {enableForeignKeyConstraints: false});
sqlite.exec(readFileSync(snapshot, "utf8"));
// Some live D1 databases recorded an older 0005 migration without these changes.
// Repair only the local snapshot, leaving the source database untouched.
const migration = readFileSync(new URL("../migrations/0005.sql", import.meta.url), "utf8");
for (const statement of migration.split(";").map(sql => sql.trim()).filter(Boolean)) {
  const alter = /^ALTER TABLE (\w+) ADD COLUMN (\w+) /u.exec(statement);
  if (alter) {
    const [, table, column] = alter;
    const columns = sqlite.prepare("PRAGMA table_info(" + table + ")").all();
    if (!columns.length) throw new Error("Missing D1 table " + table);
    if (!columns.some(item => item.name === column)) sqlite.exec(statement);
  } else {
    sqlite.exec(statement.replace(/^CREATE TABLE /u, "CREATE TABLE IF NOT EXISTS "));
  }
}
const schema = readFileSync(new URL("../postgres/schema.sql", import.meta.url), "utf8");
const triggers = readFileSync(new URL("../postgres/triggers.sql", import.meta.url), "utf8");
const client = createPostgresClient(process.env.DATABASE_URL);
try {
  const counts = await client.begin(async transaction => {
    // CREATE TABLE fails on an already initialized target, leaving it untouched.
    await transaction.unsafe("SET LOCAL search_path TO public");
    await transaction.unsafe(schema).simple();
    const counts = {};
    for (const [table, columns] of Object.entries(tables)) {
      const statement = sqlite.prepare("SELECT " + columns.map(column => 'source."' + column + '"').join(", ") +
        " FROM " + table + " AS source");
      statement.setReadBigInts(true);
      let batch = [];
      let count = 0;
      for (const row of statement.iterate()) {
        batch.push(row);
        count++;
        if (batch.length === 500) {
          await transaction`INSERT INTO ${transaction(table)} ${transaction(batch, columns)}`;
          batch = [];
        }
      }
      if (batch.length) await transaction`INSERT INTO ${transaction(table)} ${transaction(batch, columns)}`;
      const [{count: imported}] = await transaction`SELECT count(*) FROM ${transaction(table)}`;
      if (Number(imported) !== count) throw new Error("Row count mismatch for " + table);
      counts[table] = count;
    }
    // Install fan-out triggers after importing delivery state so old messages aren't queued again.
    await transaction.unsafe(triggers).simple();
    return counts;
  });
  console.log("Imported row counts", counts);
} finally {
  sqlite.close();
  await client.end({timeout: 2});
}
