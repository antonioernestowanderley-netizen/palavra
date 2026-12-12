// Starts the Worker in Miniflare (workerd, local D1) on a free port, applies migrations/, and hands the tests the same
// Store class the Worker uses, bound to the same D1 — the cloud stand-in for `new Store(file)` in the Node tests.
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { readFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:net";
import { Store } from "../src/store.mjs";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const freePort = () => new Promise((res) => { const s = createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); });

// Split SQL into statements: `--` comments and `;` count only outside '...' literals, so exported message text
// (which may hold "--", ";" or newlines) loads intact.
export function statements(sql) {
  const out = [];
  let cur = "", inStr = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (inStr) { cur += ch; if (ch === "'") { if (sql[i + 1] === "'") cur += sql[++i]; else inStr = false; } continue; }
    if (ch === "'") { inStr = true; cur += ch; continue; }
    if (ch === "-" && sql[i + 1] === "-") { while (i < sql.length && sql[i] !== "\n") i++; cur += "\n"; continue; }
    if (ch === ";") { if (cur.trim()) out.push(cur.trim()); cur = ""; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

// persist: a directory for D1 files, so a second startWorker on it sees the same database (a fresh isolate, same data).
// front: options of a Worker placed in front of palavra; it gets the port (e.g. a proxy with a service binding to "palavra").
export async function startWorker({ port, vars = {}, persist, front } = {}) {
  port ??= await freePort();
  const mf = new Miniflare(convertV4MiniflareOptions({
    workers: [...(front ? [front] : []), {
      name: "palavra",
      // The Worker's whole module graph, listed (Miniflare 5 does not follow imports on its own).
      modules: ["src/worker.mjs", "src/store.mjs", "src/usage.mjs", "src/headers.mjs", "src/oauth.mjs", "src/static.gen.mjs"].map((f) => ({ type: "ESModule", path: join(ROOT, f) })),
      modulesRoot: ROOT,
      compatibilityDate: "2026-12-01",
      d1Databases: { DB: "palavra-test" },
      // CONTACTS "off": the tests written before rule 2 (2026-12-12) assume anyone can message anyone; test/contacts.test.mjs
      // runs with the production default, "mutual".
      bindings: { PALAVRA_HOSTS: `127.0.0.1:${port},localhost:${port}`, JOINS_PER_HOUR: "1000", TARPIT_MS: "0", CONTACTS: "off", ...vars },
    }],
    host: "127.0.0.1",
    port,
    ...(persist ? { resourcePersistencePath: persist } : {}),
  }));
  const url = await mf.ready;
  const db = await mf.getD1Database("DB", "palavra");
  // Like `wrangler d1 migrations apply`: each file once per database (a restarted Worker on a persisted D1 must not
  // run ALTER TABLE twice).
  await db.prepare("CREATE TABLE IF NOT EXISTS d1_migrations(name TEXT PRIMARY KEY)").run();
  for (const f of readdirSync(join(ROOT, "migrations")).filter((f) => f.endsWith(".sql")).sort()) {
    if (await db.prepare("SELECT 1 FROM d1_migrations WHERE name=?").bind(f).first()) continue;
    await db.batch([...statements(readFileSync(join(ROOT, "migrations", f), "utf8")).map((s) => db.prepare(s)),
      db.prepare("INSERT INTO d1_migrations(name) VALUES(?)").bind(f)]);
  }
  return { mf, db, store: new Store(db, { contacts: vars.CONTACTS ?? "off" }), port, base: `http://127.0.0.1:${port}`, url };
}
