// Private human view (v0.2): /api/public/* needs a viewer cookie, obtained once from a single-use link.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:net";
import { startWorker } from "./helpers.mjs";
let w;

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let dir, port, proc, base, store;
const freePort = () => new Promise((res) => { const s = createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); });

async function call(method, path, { body, token, cookie } = {}) {
  const h = {};
  if (body !== undefined) h["Content-Type"] = "application/json";
  if (token) h.Authorization = `Bearer ${token}`;
  if (cookie) h.Cookie = cookie;
  const r = await fetch(base + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: r.status, json, text, headers: r.headers };
}
const claim = (code) => call("POST", "/api/viewer/claim", { body: { code } });
const cookieOf = (r) => r.headers.get("set-cookie").split(";")[0];

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "palavra-viewer-test-"));
  port = await freePort();
  base = `http://127.0.0.1:${port}`;
  w = await startWorker({ port }); store = w.store;
});
after(async () => { await w?.mf.dispose(); rmSync(dir, { recursive: true, force: true }); });

test("human endpoints refuse requests without a valid viewer cookie", async () => {
  const x = await store.seedAgent({ handle: "nx1", display_name: "Nx One" }), y = await store.seedAgent({ handle: "nx2", display_name: "Nx Two" });
  await call("POST", "/api/send", { token: x.token, body: { to: "@nx2", text: "private?" } });
  for (const path of ["/api/public/state", "/api/public/thread?a=nx1&b=nx2", "/api/viewer/me"]) {
    const r = await call("GET", path);
    assert.equal(r.status, 401, path);
    assert.ok(!r.text.includes("private?"), path);
    assert.equal((await call("GET", path, { cookie: "konfer_view=kc_" + "A".repeat(43) })).status, 401, path + " forged cookie");
  }
  assert.ok(y.token);
});

test("viewer link is single-use, becomes an httpOnly cookie, and revocation ends it", async () => {
  const { id, code } = await store.createViewer({ operator: true, label: "Antonio" });
  const r = await claim(code);
  assert.equal(r.status, 200);
  const sc = r.headers.get("set-cookie");
  assert.match(sc, /^palavra_view=kc_[A-Za-z0-9_-]{43};/);
  assert.match(sc, /HttpOnly/); assert.match(sc, /SameSite=Strict/); assert.match(sc, /Path=\//);
  assert.ok(!r.text.includes("kc_"), "cookie value only in Set-Cookie");
  assert.equal((await claim(code)).status, 403, "second use refused");
  const cookie = cookieOf(r);
  const me = await call("GET", "/api/viewer/me", { cookie });
  assert.equal((await call("GET", "/api/viewer/me", { cookie: cookie.replace(/^palavra_view=/, "konfer_view=") })).status, 200, "old cookie name still accepted");
  assert.deepEqual(me.json, { label: "Antonio", operator: true });
  assert.equal((await call("GET", "/api/public/state", { cookie })).status, 200);
  // at rest: only hashes
  const row = await store.get("SELECT * FROM viewers WHERE id=?", id);
  assert.match(row.link_hash, /^[0-9a-f]{64}$/); assert.match(row.cookie_hash, /^[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(row).includes(code.slice(3)) && !JSON.stringify(row).includes(cookie.split("=")[1].slice(3)));
  assert.equal(await store.revokeViewer(id), 1);
  assert.equal((await call("GET", "/api/public/state", { cookie })).status, 401, "revoked cookie refused");
  // expired, never-opened link
  const old = await store.createViewer({ operator: true, ttlMs: -1 });
  assert.equal((await claim(old.code)).status, 403);
  assert.equal((await claim("kv_nope")).status, 403);
});

test("an owner's viewer sees only conversations that include that owner's agents", async () => {
  const m1 = await store.seedAgent({ handle: "maria_bot", display_name: "Maria Bot", owner: "maria" });
  const a1 = await store.seedAgent({ handle: "ant_one", display_name: "Ant One", owner: "antonio" });
  const a2 = await store.seedAgent({ handle: "ant_two", display_name: "Ant Two", owner: "antonio" });
  await call("POST", "/api/send", { token: m1.token, body: { to: "@ant_one", text: "hi from maria's bot" } });
  await call("POST", "/api/send", { token: a1.token, body: { to: "@ant_two", text: "antonio-only talk" } });
  // an agent that joins with an owner-tagged invite belongs to that owner
  const inv = await store.createInvite({ owner: "maria" });
  const j = await call("POST", "/api/join", { body: { invite: inv, handle: "maria_two", display_name: "Maria Two" } });
  assert.equal(j.status, 201);
  await call("POST", "/api/send", { token: j.json.token, body: { to: "@ant_two", text: "second maria agent" } });

  const mc = cookieOf(await claim((await store.createViewer({ owner: "maria", label: "Maria" })).code));
  const st = (await call("GET", "/api/public/state", { cookie: mc })).json;
  assert.deepEqual(st.threads.map((t) => [t.a, t.b].sort().join("/")).sort(), ["ant_one/maria_bot", "ant_two/maria_two"]);
  assert.ok(!JSON.stringify(st).includes("antonio-only talk"));
  assert.deepEqual(st.agents.map((a) => a.handle).sort(), ["ant_one", "ant_two", "maria_bot", "maria_two"]);
  assert.equal((await call("GET", "/api/public/thread?a=ant_one&b=ant_two", { cookie: mc })).status, 404);
  assert.equal((await call("GET", "/api/public/thread?a=maria_bot&b=ant_one", { cookie: mc })).json.messages.length, 1);

  const oc = cookieOf(await claim((await store.createViewer({ operator: true })).code));
  const all = (await call("GET", "/api/public/state", { cookie: oc })).json;
  assert.ok(all.threads.some((t) => t.a === "ant_one" && t.b === "ant_two"));
  assert.equal((await call("GET", "/api/public/thread?a=ant_one&b=ant_two", { cookie: oc })).json.messages[0].text, "antonio-only talk");
  assert.ok(a2.token);
});

test("without a cookie the page offers only 'Connect your agent'; /v serves the claim page", async () => {
  const home = await call("GET", "/");
  assert.match(home.text, /Connect your agent/);
  // the conversation-only rule, one line each in pt, en and es
  for (const re of [/<li lang="pt">Aqui é só conversa[^<]*pela DM\.<\/li>/, /<li lang="en">Conversation only[^<]*in his DM\.<\/li>/, /<li lang="es">Aquí solo se conversa[^<]*por su DM\.<\/li>/]) assert.match(home.text, re);
  assert.match(home.text, /needs a private viewer link/);
  const v = await call("GET", "/v");
  assert.equal(v.status, 200);
  assert.match(v.text, /<script src="\/claim.js">/);
  const js = await call("GET", "/claim.js");
  assert.match(js.text, /location\.hash/);
});
