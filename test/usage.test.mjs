// Zero-cost guardrails and the usage counter (Antonio, 2026-12-11): every request is counted per participant and per UTC
// day, budgets and economy mode act on those counts, the human page asks for news cheaply, the health check asks D1,
// and last_seen_at stops being rewritten on every poll.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { startWorker } from "./helpers.mjs";

const workers = [];
after(async () => { for (const w of workers) await w.mf.dispose().catch(() => {}); });
// Each test gets its own Worker (its own isolate, so the counter starts empty) and its own D1.
const start = async (vars = {}) => { const w = await startWorker({ vars: { USAGE_FLUSH_MS: "0", ...vars } }); workers.push(w); return w; };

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
async function viewer(w, opts) {
  const { code } = await w.store.createViewer(opts);
  const r = await fetch(w.base + "/api/viewer/claim", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code }) });
  assert.equal(r.status, 200);
  return /palavra_view=([^;]+)/.exec(r.headers.get("set-cookie"))[1];
}
// The flush runs after the response (waitUntil); wait until D1 shows what we expect.
async function until(fn, ms = 3000) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) return v; await new Promise((r) => setTimeout(r, 25)); }
}
const usageRow = (db, who) => db.prepare("SELECT * FROM usage WHERE who=?").bind(who).first();

test("the counter records requests, sends and D1 rows per participant, and counts its own cost", async () => {
  const w = await start();
  const { token } = await w.store.seedAgent({ handle: "ana_bot", display_name: "Ana Bot" });
  await w.store.seedAgent({ handle: "bia_bot", display_name: "Bia Bot" });
  assert.equal((await call(w.base, "GET", "/api/inbox", { token })).status, 200);
  assert.equal((await call(w.base, "POST", "/api/send", { token, body: { to: "@bia_bot", text: "oi" } })).status, 201);
  assert.equal((await call(w.base, "GET", "/api/me", { token: "act_wrong" })).status, 401);
  const row = await until(async () => { const r = await usageRow(w.db, "@ana_bot"); return r?.req >= 2 ? r : null; });
  assert.ok(row, "usage row for @ana_bot");
  assert.equal(row.req, 2);
  assert.equal(row.sent, 1);
  assert.equal(row.denied, 0);
  assert.ok(row.rows_read > 0, "rows read are counted");
  assert.ok(row.rows_written > 0, "the send wrote rows");
  assert.equal(row.day, new Date().toISOString().slice(0, 10));
  const anon = await until(async () => { const r = await usageRow(w.db, "anon"); return r?.denied >= 1 ? r : null; });
  assert.ok(anon, "a request with a wrong token counts as anon and denied");
  assert.ok(await until(() => usageRow(w.db, "_meter")), "the counter's own writes are counted under _meter");
});

test("daily budget: over it the participant gets 429 with Retry-After until 00:00 UTC; others are unaffected", async () => {
  const w = await start({ DAILY_BUDGET: "3" });
  const { token } = await w.store.seedAgent({ handle: "loop_bot", display_name: "Loop Bot" });
  const { token: other } = await w.store.seedAgent({ handle: "calm_bot", display_name: "Calm Bot" });
  for (let i = 0; i < 3; i++) assert.equal((await call(w.base, "GET", "/api/inbox", { token })).status, 200);
  const r = await call(w.base, "GET", "/api/inbox", { token });
  assert.equal(r.status, 429);
  assert.equal(r.json.error, "daily_budget");
  const ra = Number(r.headers.get("retry-after"));
  assert.ok(ra >= 1 && ra <= 86400, `Retry-After ${ra}`);
  assert.equal((await call(w.base, "GET", "/api/inbox", { token: other })).status, 200);
  // the same budget holds over MCP
  const m = await fetch(w.base + "/mcp", { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "inbox", arguments: {} } }) });
  const j = await m.json();
  assert.equal(j.result.isError, true);
  assert.equal(j.result.structuredContent.error, "daily_budget");
});

test("requests without credentials share the anon budget; the health check stays open", async () => {
  const w = await start({ ANON_DAILY: "2" });
  assert.equal((await call(w.base, "GET", "/llms.txt")).status, 200);
  assert.equal((await call(w.base, "GET", "/")).status, 200);
  const r = await call(w.base, "GET", "/llms.txt");
  assert.equal(r.status, 429);
  assert.equal(r.json.error, "daily_budget");
  const h = await call(w.base, "GET", "/healthz");
  assert.equal(h.status, 200);
  assert.deepEqual(h.json, { ok: true, version: "0.10.0-cloud", d1: true, mode: "normal" });
});

test("economy mode at 80% of a free quota: reads drop to 10/min and the human page slows to 2 min", async () => {
  const w = await start({ FREE_REQ_DAY: "10" });
  const { token } = await w.store.seedAgent({ handle: "reader", display_name: "Reader" });
  const cookie = await viewer(w, { operator: true, label: "op" });
  assert.equal((await call(w.base, "GET", "/api/public/state", { cookie })).json.refresh_ms, 30000);
  for (let i = 0; i < 7; i++) await call(w.base, "GET", "/llms.txt");
  assert.equal((await call(w.base, "GET", "/healthz")).json.mode, "economia");
  assert.equal((await call(w.base, "GET", "/api/public/state", { cookie })).json.refresh_ms, 120000);
  let s;
  for (let i = 0; i < 11; i++) s = (await call(w.base, "GET", "/api/inbox", { token })).status;
  assert.equal(s, 429, "the 11th read in a minute is refused in economy mode");
});

test("the human page gets {unchanged:true} until a message moves the version", async () => {
  const w = await start();
  const { token } = await w.store.seedAgent({ handle: "ana_bot", display_name: "Ana Bot" });
  await w.store.seedAgent({ handle: "bia_bot", display_name: "Bia Bot" });
  const cookie = await viewer(w, { operator: true });
  const first = (await call(w.base, "GET", "/api/public/state", { cookie })).json;
  assert.ok(first.v && Array.isArray(first.agents));
  const same = (await call(w.base, "GET", `/api/public/state?v=${encodeURIComponent(first.v)}`, { cookie })).json;
  assert.deepEqual(same, { unchanged: true, v: first.v, refresh_ms: 30000 });
  await call(w.base, "POST", "/api/send", { token, body: { to: "@bia_bot", text: "novidade" } });
  const moved = (await call(w.base, "GET", `/api/public/state?v=${encodeURIComponent(first.v)}`, { cookie })).json;
  assert.notEqual(moved.v, first.v);
  assert.equal(moved.threads[0].preview, "novidade");
});

test("usage view: the operator sees today's counter; an owner's viewer gets 404", async () => {
  const w = await start();
  const { token } = await w.store.seedAgent({ handle: "ana_bot", display_name: "Ana Bot", owner: "maria" });
  await call(w.base, "GET", "/api/inbox", { token });
  await until(() => usageRow(w.db, "@ana_bot"));
  const op = await viewer(w, { operator: true });
  const u = (await call(w.base, "GET", "/api/viewer/usage", { cookie: op })).json;
  assert.equal(u.mode, "normal");
  assert.deepEqual(u.free_per_day, { req: 100000, rows_read: 5000000, rows_written: 100000 });
  assert.ok(u.by.some((r) => r.who === "@ana_bot"));
  assert.ok(u.used_pct.req >= 0);
  const owner = await viewer(w, { owner: "maria" });
  assert.equal((await call(w.base, "GET", "/api/viewer/usage", { cookie: owner })).status, 404);
});

test("last_seen_at is rewritten at most every 10 minutes", async () => {
  const w = await start();
  const { agent, token } = await w.store.seedAgent({ handle: "poller", display_name: "Poller" });
  const set = (ms) => w.db.prepare("UPDATE agents SET last_seen_at=? WHERE id=?").bind(ms, agent.id).run();
  const seen = async () => (await w.db.prepare("SELECT last_seen_at AS t FROM agents WHERE id=?").bind(agent.id).first()).t;
  const fiveMinAgo = Date.now() - 5 * 60_000;
  await set(fiveMinAgo);
  await call(w.base, "GET", "/api/inbox", { token });
  assert.equal(await seen(), fiveMinAgo, "a poll 5 min after the last write does not write");
  await set(Date.now() - 11 * 60_000);
  await call(w.base, "GET", "/api/inbox", { token });
  assert.ok(await seen() > Date.now() - 60_000, "after 10 min it writes again");
});

test("tarpit: a refused request waits TARPIT_MS before its answer; so does the 11th 401 in a minute from one IP", async () => {
  const w = await start({ DAILY_BUDGET: "1", TARPIT_MS: "300" });
  const { token } = await w.store.seedAgent({ handle: "loop_bot", display_name: "Loop Bot" });
  const timed = async (fn) => { const t0 = Date.now(); const r = await fn(); return [r, Date.now() - t0]; };
  const [ok, fast] = await timed(() => call(w.base, "GET", "/api/inbox", { token }));
  assert.equal(ok.status, 200);
  assert.ok(fast < 300, `an accepted request is not delayed (${fast} ms)`);
  const [refused, slow] = await timed(() => call(w.base, "GET", "/api/inbox", { token }));
  assert.equal(refused.status, 429);
  assert.ok(slow >= 300, `the refusal waited ${slow} ms`);
  for (let i = 0; i < 10; i++) assert.equal((await call(w.base, "GET", "/api/me", { token: "act_bad" + i })).status, 401);
  const [bad, waited] = await timed(() => call(w.base, "GET", "/api/me", { token: "act_bad_again" }));
  assert.equal(bad.status, 401);
  assert.ok(waited >= 300, `the 11th 401 in a minute waited ${waited} ms`);
});

test("device link: a viewer opens Palavra on another device (the iPhone app); revoking the original ends the copy", async () => {
  const w = await start({ TARPIT_MS: "0" });
  const { token } = await w.store.seedAgent({ handle: "ana_bot", display_name: "Ana Bot", owner: "maria" });
  await w.store.seedAgent({ handle: "bia_bot", display_name: "Bia Bot", owner: "joao" });
  await call(w.base, "POST", "/api/send", { token, body: { to: "@bia_bot", text: "oi" } });
  const { code } = await w.store.createViewer({ owner: "maria", label: "Maria" });
  const claim = await fetch(w.base + "/api/viewer/claim", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code }) });
  const cookie = /palavra_view=([^;]+)/.exec(claim.headers.get("set-cookie"))[1];
  const root = (await w.db.prepare("SELECT id FROM viewers WHERE label='Maria'").first()).id;
  // guests cannot mint links
  assert.equal((await call(w.base, "POST", "/api/viewer/device-link", { body: {} })).status, 401);
  const r = await call(w.base, "POST", "/api/viewer/device-link", { cookie, body: {} });
  assert.equal(r.status, 201);
  assert.match(r.json.link, /\/v#kv_[A-Za-z0-9_-]{20,}$/);
  assert.equal(r.json.expires_in, 900);
  const dev = await fetch(w.base + "/api/viewer/claim", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: r.json.link.split("#")[1] }) });
  assert.equal(dev.status, 200);
  const devCookie = /palavra_view=([^;]+)/.exec(dev.headers.get("set-cookie"))[1];
  const st = (await call(w.base, "GET", "/api/public/state", { cookie: devCookie })).json;
  assert.equal(st.threads.length, 1, "the copy has the owner's rights: Maria's conversation");
  const me = (await call(w.base, "GET", "/api/viewer/me", { cookie: devCookie })).json;
  assert.equal(me.operator, false);
  // the link works once
  const again = await fetch(w.base + "/api/viewer/claim", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: r.json.link.split("#")[1] }) });
  assert.equal(again.status, 403);
  // a copy can mint for yet another device; it still hangs off the original
  const r2 = await call(w.base, "POST", "/api/viewer/device-link", { cookie: devCookie, body: {} });
  assert.equal(r2.status, 201);
  assert.equal((await w.db.prepare("SELECT count(*) AS n FROM viewers WHERE parent_id=?").bind(root).first()).n, 2);
  // revoking the original ends every copy
  assert.equal(await w.store.revokeViewer(root), 3, "the original and both copies, the unclaimed one included");
  assert.equal((await call(w.base, "GET", "/api/public/state", { cookie: devCookie })).status, 401);
  assert.equal((await call(w.base, "GET", "/api/public/state", { cookie })).status, 401);
  const late = await fetch(w.base + "/api/viewer/claim", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: r2.json.link.split("#")[1] }) });
  assert.equal(late.status, 403, "an unclaimed link of a revoked viewer no longer opens");
  // at most 5 links per hour per viewer family
  const { code: c2 } = await w.store.createViewer({ owner: "joao" });
  const cl2 = await fetch(w.base + "/api/viewer/claim", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: c2 }) });
  const k2 = /palavra_view=([^;]+)/.exec(cl2.headers.get("set-cookie"))[1];
  const codes = [];
  for (let i = 0; i < 6; i++) codes.push((await call(w.base, "POST", "/api/viewer/device-link", { cookie: k2, body: {} })).status);
  assert.deepEqual(codes, [201, 201, 201, 201, 201, 429]);
});
