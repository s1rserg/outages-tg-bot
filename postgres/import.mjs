const tables = [
  // Load schedules and notices before subscribers so their triggers do not enqueue old notifications.
  "schedules", "notices", "subscribers", "deliveries", "notice_deliveries", "outage_reminder_deliveries",
  "schedule_sources", "reminder_sent", "gemini_post_cache",
];

export async function importSnapshot(client, schemaSql, snapshot) {
  if (!snapshot || !tables.every(table => Array.isArray(snapshot[table]))) throw new Error("Invalid D1 snapshot");
  await client.query("BEGIN");
  try {
    await client.query("SELECT pg_advisory_xact_lock(913572516)");
    const {rows: [{exists}]} = await client.query("SELECT to_regnamespace('outages_bot') IS NOT NULL AS exists");
    if (!exists) await client.query(schemaSql);
    const counts = {};
    for (const name of tables) {
      const table = `outages_bot.${name}`;
      const expected = `SELECT * FROM jsonb_populate_recordset(NULL::${table}, $1::jsonb)`;
      const data = [JSON.stringify(snapshot[name])];
      if (!exists) await client.query(`INSERT INTO ${table} ${expected}`, data);
      const {rows: [{matches}]} = await client.query(`
        WITH expected AS (${expected})
        SELECT NOT EXISTS ((SELECT * FROM ${table} EXCEPT ALL SELECT * FROM expected)
          UNION ALL (SELECT * FROM expected EXCEPT ALL SELECT * FROM ${table})) AS matches
      `, data);
      if (!matches) throw new Error(`Supabase data differs from the D1 snapshot in ${name}`);
      counts[name] = snapshot[name].length;
    }
    await client.query("COMMIT");
    return counts;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }
}
