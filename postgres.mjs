import postgres from "postgres";

export function createPostgresClient(url) {
  return postgres(url, {
    ssl: {rejectUnauthorized: true},
    prepare: false,
    max: 1,
    idle_timeout: 5,
    connect_timeout: 10,
    types: { bigint: postgres.BigInt },
  });
}

function normalizeRow(row) {
  // Telegram chat IDs and source post IDs fit in JavaScript's safe integer range.
  for (const key of ["chat_id", "post_id"]) {
    if (typeof row[key] === "bigint") row[key] = Number(row[key]);
  }
  return row;
}

export function postgresDatabase(client) {
  function prepare(query, values = []) {
    let parameter = 0;
    // The bot's static SQL uses question marks only as placeholders.
    const sql = query.replace(/\?/gu, () => "$" + ++parameter);
    const execute = connection => connection.unsafe(sql, values);
    return {
      bind: (...parameters) => prepare(query, parameters),
      run: () => execute(client),
      first: async () => {
        const [row] = await execute(client);
        return row ? normalizeRow(row) : null;
      },
      all: async () => ({results: (await execute(client)).map(normalizeRow)}),
      execute,
    };
  }
  return {
    prepare,
    batch: statements => client.begin(async transaction => {
      for (const statement of statements) await statement.execute(transaction);
    }),
  };
}

export async function withDatabase(env, run) {
  if (env.DB) return run(env);
  const client = createPostgresClient(env.DATABASE_URL);
  try {
    return await run({...env, DB: postgresDatabase(client)});
  } finally {
    await client.end({timeout: 2});
  }
}
