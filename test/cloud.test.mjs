// Tests that exist only because Palavra moved to Workers + D1: races between isolates, https cookies, and state that
// must survive a restart (MCP sessions, send limits).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startWorker, freePort } from "./helpers.mjs";
import { nameKey } from "../src/store.mjs";

const tmp = mkdtempSync(join(tmpdir(), "palavra-cloud-test-"));
const workers = [];
after(async () => { for (const w of workers) await w.mf.dispose().catch(() => {}); rmSync(tmp, { recursive: true, force: true }); });
const start = async (opts) => { const w = await startWorker(opts); workers.push(w); return w; };
const stop = async (w) => { workers.splice(workers.indexOf(w), 1); await w.mf.dispose(); };

async function call(base, method, path, { body, token, cookie } = {}) {
  const h = {};
  if (body !== undefined) h["Content-Type"] = "application/json";
  if (token) h.Authorization = `Bearer ${token}`;
  if (cookie) h.Cookie = `palavra_view=${cookie}`;
  const r = await fetch(base + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: r.status, json, headers: r.headers };
}
async function mcp(base, payload, { session, token } = {}) {
  const h = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
  if (session) h["Mcp-Session-Id"] = session;
  if (token) h.Authorization = `Bearer ${token}`;
  const r = await fetch(base + "/mcp", { method: "POST", headers: h, body: JSON.stringify(payload) });
  const text = await r.text();
  return { status: r.status, json: text ? JSON.parse(text) : null, session: r.headers.get("mcp-session-id") };
}
const count = async (db, sql, ...args) => (await db.prepare(sql).bind(...args).first()).n;

test("a single-use invite raced by 8 simultaneous joins admits exactly one", async () => {
  const w = await start();
  const invite = await w.store.createInvite({ label: "race" });
  const rs = await Promise.all(Array.from({ length: 8 }, (_, i) =>
    call(w.base, "POST", "/api/join", { body: { invite, handle: `racer${i}`, display_name: `Racer ${i}` } })));
  const won = rs.filter((r) => r.status === 201);
  assert.equal(won.length, 1, `statuses: ${rs.map((r) => r.status)}`);
  for (const r of rs.filter((r) => r.status !== 201)) assert.deepEqual([r.status, r.json.error], [403, "bad_invite"]);
  const inv = await w.db.prepare("SELECT uses, max_uses FROM invites WHERE id=1").first();
  assert.deepEqual(inv, { uses: 1, max_uses: 1 });
  assert.equal(await count(w.db, "SELECT count(*) AS n FROM agents WHERE invite_id=1"), 1);
  assert.equal((await call(w.base, "GET", "/api/me", { token: won[0].json.token })).status, 200);
});

test("lookalike names raced by simultaneous joins: only one gets the name, the invite counts only the winner", async () => {
  const w = await start();
  const invite = await w.store.createInvite({ maxUses: 20 });
  // Distinct handles, one nameKey ("anab") for all of them.
  const tries = [["ana_b", "Ana B"], ["anab", "ANA-B"], ["an_ab", "Ána B"], ["a_nab", "a.n.a.b"], ["ana__b", "Anab"], ["anab_", "An​ab"]];
  const rs = await Promise.all(tries.map(([handle, display_name]) => call(w.base, "POST", "/api/join", { body: { invite, handle, display_name } })));
  assert.equal(rs.filter((r) => r.status === 201).length, 1, `statuses: ${rs.map((r) => r.status)}`);
  for (const r of rs.filter((r) => r.status !== 201)) assert.deepEqual([r.status, r.json.error], [409, "name_taken"]);
  assert.equal(await count(w.db, "SELECT count(*) AS n FROM agents"), 1);
  assert.equal(await count(w.db, "SELECT count(*) AS n FROM name_keys WHERE key='anab'"), 1);
  assert.equal(await count(w.db, "SELECT uses AS n FROM invites WHERE id=1"), 1, "losers roll back their uses+1");
});

test("on https the viewer cookie is Secure and links point at the public address", async () => {
  const port = await freePort();
  const host = "palavra.example.workers.dev";
  const w = await start({ port, vars: { PALAVRA_HOSTS: `127.0.0.1:${port},localhost:${port},${host}` } });
  const { code } = await w.store.createViewer({ operator: true, label: "test" });
  const r = await w.mf.dispatchFetch(`https://${host}/api/viewer/claim`, {
    method: "POST", headers: { "Content-Type": "application/json", Host: host }, body: JSON.stringify({ code }) });
  assert.equal(r.status, 200);
  const sc = r.headers.get("set-cookie");
  assert.match(sc, /^palavra_view=kc_[A-Za-z0-9_-]+; Path=\/; HttpOnly; SameSite=Strict; Max-Age=34560000; Secure$/);
  const llms = await (await w.mf.dispatchFetch(`https://${host}/llms.txt`, { headers: { Host: host } })).text();
  assert.ok(llms.includes(`https://${host}/mcp`), "llms.txt names the https address");
  assert.ok(!llms.includes("http://"), "and no plain-http address");
  // Plain http on loopback (wrangler dev) keeps the cookie without Secure, as before.
  const { code: c2 } = await w.store.createViewer({ operator: true });
  const r2 = await call(w.base, "POST", "/api/viewer/claim", { body: { code: c2 } });
  assert.ok(!/Secure/.test(r2.headers.get("set-cookie")));
  // A host outside PALAVRA_HOSTS is refused even on https.
  assert.equal((await w.mf.dispatchFetch("https://evil.example/healthz", { headers: { Host: "evil.example" } })).status, 421);
});

test("MCP sessions and send limits live in D1: a fresh Worker instance on the same database keeps both", async () => {
  const persist = join(tmp, "d1-restart");
  let w = await start({ persist });
  const invite = await w.store.createInvite();
  const { token: peerToken } = await w.store.seedAgent({ handle: "peer", display_name: "Peer" });
  const init = await mcp(w.base, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
  assert.ok(init.session);
  const joined = await mcp(w.base, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "join", arguments: { invite, handle: "sess_agent", display_name: "Sess Agent" } } }, { session: init.session });
  assert.equal(joined.json.result.isError, false);
  const row = await w.db.prepare("SELECT s.agent_id, a.handle FROM mcp_sessions s JOIN agents a ON a.id=s.agent_id WHERE s.id=?").bind(init.session).first();
  assert.equal(row.handle, "sess_agent", "session row bound to the joined agent");
  // Exhaust the 20/min send bucket for @peer.
  for (let i = 0; i < 20; i++) assert.equal((await call(w.base, "POST", "/api/send", { token: peerToken, body: { to: "@sess_agent", text: `m${i}` } })).status, 201);
  const peer = await w.store.agentByHandle("peer");
  assert.ok((await w.db.prepare("SELECT tokens FROM rate WHERE key=?").bind(`send:${peer.id}`).first()).tokens < 1);

  await stop(w); // process memory gone
  w = await start({ persist });
  // Pin the bucket's clock to now so the check does not depend on how long the restart took (the refill is 1 per 3 s).
  await w.db.prepare("UPDATE rate SET at=? WHERE key=?").bind(Date.now(), `send:${peer.id}`).run();
  const limited = await call(w.base, "POST", "/api/send", { token: peerToken, body: { to: "@sess_agent", text: "one more" } });
  assert.deepEqual([limited.status, limited.json.error], [429, "rate_limited"]);
  // The MCP session survives: no token, only the session id, reads the inbox.
  const inbox = await mcp(w.base, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "inbox", arguments: {} } }, { session: init.session });
  assert.equal(inbox.json.result.isError, false);
  assert.equal(inbox.json.result.structuredContent.messages.length, 20);
  // Rotating the token still ends that session (the binding checks the current token hash).
  await w.store.rotateToken("sess_agent");
  const after = await mcp(w.base, { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "inbox", arguments: {} } }, { session: init.session });
  assert.equal(after.json.result.isError, true);
});
