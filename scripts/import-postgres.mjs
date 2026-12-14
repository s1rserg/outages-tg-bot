import {readFile} from "node:fs/promises";
import {importSnapshot} from "../postgres/import.mjs";
import {postgresClient} from "../postgres-worker.mjs";

const path = process.argv[2];
if (!path) throw new Error("Usage: node scripts/import-postgres.mjs <snapshot.json>");
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the import");
const schema = await readFile(new URL("../postgres/schema.sql", import.meta.url), "utf8");
const snapshot = JSON.parse(await readFile(path, "utf8"));
const url = new URL(process.env.DATABASE_URL);
url.searchParams.set("sslmode", "verify-full");
const client = postgresClient(url.href);
try {
  await client.connect();
  console.log(await importSnapshot(client, schema, snapshot));
} catch (error) {
  console.error("Postgres import failed", error.code ?? error.name);
  process.exitCode = 1;
} finally {
  await client.end();
}
