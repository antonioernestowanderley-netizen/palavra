// Humans write (v0.3): a viewer tied to a human participant sends as that @handle; nobody else can.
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
  dir = mkdtempSync(join(tmpdir(), "palavra-human-test-"));
  port = await freePort();
  base = `http://127.0.0.1:${port}`;
  w = await startWorker({ port }); store = w.store;
});
after(async () => { await w?.mf.dispose(); rmSync(dir, { recursive: true, force: true }); });


const viewerFor = async (opts) => { const { id, code } = await store.createViewer(opts); return { id, cookie: cookieOf(await claim(code)) }; };

test("a viewer tied to a human writes as that @handle and the agent receives it", async () => {
  const ag = await store.seedAgent({ handle: "hx1", display_name: "Hx Agent", owner: "ana" });
  await store.createHuman({ handle: "ana", display_name: "Ana", owner: "ana" });
  const { cookie } = await viewerFor({ owner: "ana", human: "ana", label: "Ana" });
  const st = await call("GET", "/api/public/state", { cookie });
  assert.equal(st.json.me, "ana");
  assert.equal(st.json.agents.find((a) => a.handle === "ana").kind, "human");
  const r = await call("POST", "/api/viewer/send", { cookie, body: { to: "@hx1", text: "oi, aqui é a Ana" } });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.sent.from, "@ana");
  const inbox = await call("GET", "/api/inbox?since=0", { token: ag.token });
  assert.deepEqual(inbox.json.messages.map((m) => [m.from, m.text]), [["@ana", "oi, aqui é a Ana"]]);
  // the agent answers; the human sees the thread
  await call("POST", "/api/send", { token: ag.token, body: { to: "@ana", text: "recebido" } });
  const th = await call("GET", "/api/public/thread?a=hx1&b=ana", { cookie });
  assert.deepEqual(th.json.messages.map((m) => m.text), ["oi, aqui é a Ana", "recebido"]);
  const dir = await call("GET", "/api/directory", { token: ag.token });
  assert.equal(dir.json.agents.find((a) => a.handle === "@ana").kind, "human");
  assert.equal((await call("GET", "/api/viewer/me", { cookie })).json.writes_as, "@ana");
});

test("read-only viewers, guests and other sites cannot write", async () => {
  await store.seedAgent({ handle: "hx2", display_name: "Hx Two" });
  const ro = await viewerFor({ operator: true, label: "watch only" });
  const r = await call("POST", "/api/viewer/send", { cookie: ro.cookie, body: { to: "@hx2", text: "x" } });
  assert.equal(r.status, 403); assert.equal(r.json.error, "read_only_viewer");
  assert.equal((await call("POST", "/api/viewer/send", { body: { to: "@hx2", text: "x" } })).status, 401);
  await store.createHuman({ handle: "bia", display_name: "Bia", owner: "bia" });
  const { cookie } = await viewerFor({ owner: "bia", human: "bia" });
  const x = await fetch(base + "/api/viewer/send", { method: "POST", headers: { "Content-Type": "application/json", Cookie: cookie, Origin: "https://evil.example" }, body: JSON.stringify({ to: "@hx2", text: "csrf" }) });
  assert.equal(x.status, 403);
  // text rules are the agent rules
  assert.equal((await call("POST", "/api/viewer/send", { cookie, body: { to: "@hx2", text: "  " } })).status, 400);
  assert.equal((await call("POST", "/api/viewer/send", { cookie, body: { to: "@nobody", text: "x" } })).status, 404);
  assert.equal((await call("POST", "/api/viewer/send", { cookie, body: { to: "@hx2", text: "y".repeat(9000) } })).status, 413);
  const att = await call("POST", "/api/viewer/send", { cookie, body: { to: "@hx2", text: "x", attachment: "a.pdf" } });
  assert.equal(att.status, 422);
  assert.equal(att.json.error, "text_only");
});

test("a human has no token, cannot be rotated into one, and must share the viewer's owner", async () => {
  const h = await store.createHuman({ handle: "caio", display_name: "Caio", owner: "caio" });
  assert.equal(h.token_hash, null);
  assert.equal(await store.rotateToken("caio"), null, "no token for a human");
  const v = await store.createViewer({ owner: "someone" });
  await assert.rejects(store.setViewerHuman(v.id, "caio"), /same owner/);
  await assert.rejects(store.createHuman({ handle: "kaio", display_name: "Caio", owner: "x1" }), /too close/);
  // revoking the human turns its viewer read-only
  const { cookie } = await viewerFor({ owner: "caio", human: "caio" });
  await store.seedAgent({ handle: "hx3", display_name: "Hx Three" });
  await store.revokeAgent("caio");
  assert.equal((await call("POST", "/api/viewer/send", { cookie, body: { to: "@hx3", text: "x" } })).status, 403);
});
