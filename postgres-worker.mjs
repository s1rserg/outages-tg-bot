import pg from "pg";
import bot from "./worker.mjs";

const types = {
  getTypeParser(oid, format) {
    if (oid !== pg.types.builtins.INT8) return pg.types.getTypeParser(oid, format);
    return value => {
      const number = Number(value);
      if (!Number.isSafeInteger(number)) throw new Error("Database ID exceeds JavaScript integer precision");
      return number;
    };
  },
};

export function postgresClient(connectionString) {
  if (!connectionString) throw new Error("Postgres connection is not configured");
  return new pg.Client({connectionString, types, connectionTimeoutMillis: 8000, query_timeout: 12000});
}

async function withDatabase(env, run) {
  let client;
  let connected;
  const query = async (sql, params) => {
    if (!connected) {
      client = postgresClient(env.HYPERDRIVE?.connectionString);
      connected = client.connect();
    }
    await connected;
    return {results: (await client.query(sql, params)).rows};
  };
  const statement = (sql, params) => ({
    bind: (...values) => statement(sql, values),
    all: () => query(sql, params),
    async first() { return (await query(sql, params)).results[0] ?? null; },
    run: () => query(sql, params),
  });
  try {
    return await run({...env, DB: {prepare: statement}});
  } finally {
    if (client) await client.end();
  }
}

export default {
  fetch(request, env) {
    return withDatabase(env, databaseEnv => bot.fetch(request, databaseEnv));
  },
  scheduled(event, env) {
    return withDatabase(env, databaseEnv => bot.scheduled(event, databaseEnv));
  },
};
