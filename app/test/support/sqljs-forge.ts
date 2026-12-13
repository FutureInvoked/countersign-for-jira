/**
 * Test stand-in for @forge/sql backed by sql.js (SQLite in WASM), with the same surface
 * ForgeSqlRepo uses: prepare(q).bindParams(...).execute() → { rows } where rows is an array for
 * SELECT and { affectedRows, insertId } otherwise. Errors carry SQLite's messages
 * ("UNIQUE constraint failed ...") which isDuplicateKey() recognises like MySQL's "Duplicate entry".
 */
import initSqlJs, { type Database } from "sql.js";
import { MIGRATIONS, type KvsLike, type SqlLike } from "../../src/adapters/forge-sql-repo";

let SQL: Awaited<ReturnType<typeof initSqlJs>> | null = null;

export async function makeSqlJs(): Promise<SqlLike & { db: Database; statements: string[] }> {
  SQL ??= await initSqlJs();
  const db = new SQL.Database();
  const statements: string[] = [];
  return {
    db,
    statements,
    prepare<T>(query: string) {
      let params: unknown[] = [];
      const stmt = {
        bindParams(...args: unknown[]) {
          params = args;
          return stmt;
        },
        async execute() {
          statements.push(query);
          if (/^\s*select/i.test(query)) {
            const s = db.prepare(query);
            s.bind(params as never);
            const rows: T[] = [];
            while (s.step()) rows.push(s.getAsObject() as T);
            s.free();
            return { rows };
          }
          db.run(query, params as never);
          return { rows: { affectedRows: db.getRowsModified(), insertId: 0 } };
        },
      };
      return stmt;
    },
  };
}

export async function migrate(sql: SqlLike) {
  for (const [, ddl] of MIGRATIONS) await sql.prepare(ddl).bindParams().execute();
}

export function makeKvs(): KvsLike & { store: Map<string, unknown> } {
  const store = new Map<string, unknown>();
  return {
    store,
    async get<T>(key: string) {
      return structuredClone(store.get(key)) as T | undefined;
    },
    async set(key: string, value: unknown) {
      store.set(key, structuredClone(value));
    },
  };
}
