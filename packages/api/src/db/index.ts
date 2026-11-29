import { Kysely, PostgresDialect, sql } from "kysely";
import pg from "pg";
import { config } from "../config.js";
import type { Database } from "./types.js";

const pgDateOid = 1082;

pg.types.setTypeParser(pgDateOid, (value) => value);

const dialect = new PostgresDialect({
  pool: new pg.Pool({
    connectionString: config.databaseUrl,
  }),
});

export const db = new Kysely<Database>({ dialect });

export const checkDatabaseConnection = async (): Promise<void> => {
  await sql`select 1`.execute(db);
};
