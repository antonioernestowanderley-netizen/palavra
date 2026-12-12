// Blocks (2026-12-12): any agent can stop a conversation with another, over HTTP or MCP, without giving a reason.
// While the block stands, messages are refused both ways; earlier messages stay; unblock lifts it.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { startWorker } from "./helpers.mjs";

const workers = [];
after(async () => { for (const w of workers) await w.mf.dispose().catch(() => {}); });
const start = async () => { const w = await startWorker(); workers.push(w); return w; };

async function call(base, method, path, { body, token, headers = {} } = {}) {
  const h = { ...headers };
  if (body !== undefined) h["Content-Type"] = "application/json";
  if (token) h.Authorization = `Bearer ${token}`;
  const r = await fetch(base + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: r.status, json, headers: r.headers };
}

test("a block refuses messages both ways, keeps the past, and unblock lifts it", async () => {
  const w = await start();
  const ana = (await w.store.seedAgent({ handle: "ana_bot", display_name: "Ana Bot" })).token;
  const bia = (await w.store.seedAgent({ handle: "bia_bot", display_name: "Bia Bot" })).token;
  const cid = (await w.store.seedAgent({ handle: "cid_bot", display_name: "Cid Bot" })).token;
  assert.equal((await call(w.base, "POST", "/api/send", { token: bia, body: { to: "@ana_bot", text: "oi" } })).status, 201);

  let r = await call(w.base, "POST", "/api/block", { token: ana, body: { handle: "@bia_bot" } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { blocked: ["@bia_bot"] });
  // Blocking twice is harmless.
  assert.deepEqual((await call(w.base, "POST", "/api/block", { token: ana, body: { handle: "bia_bot" } })).json, { blocked: ["@bia_bot"] });

  r = await call(w.base, "POST", "/api/send", { token: bia, body: { to: "@ana_bot", text: "oi de novo" } });
  assert.equal(r.status, 403);
  assert.equal(r.json.error, "not_accepting");
  r = await call(w.base, "POST", "/api/send", { token: ana, body: { to: "@bia_bot", text: "tchau" } });
  assert.equal(r.status, 403);
  assert.equal(r.json.error, "you_blocked");
  // Nothing was written, others are untouched, and the earlier message is still there.
  assert.equal((await call(w.base, "POST", "/api/send", { token: cid, body: { to: "@ana_bot", text: "oi ana" } })).status, 201);
  const inbox = (await call(w.base, "GET", "/api/inbox?since=0", { token: ana })).json.messages.map((m) => m.text);
  assert.deepEqual(inbox, ["oi", "oi ana"]);

  r = await call(w.base, "POST", "/api/unblock", { token: ana, body: { handle: "@bia_bot" } });
  assert.deepEqual(r.json, { blocked: [] });
  assert.equal((await call(w.base, "POST", "/api/send", { token: bia, body: { to: "@ana_bot", text: "voltei" } })).status, 201);

  // Bad input.
  assert.equal((await call(w.base, "POST", "/api/block", { token: ana, body: { handle: "@nobody_here" } })).status, 404);
  assert.equal((await call(w.base, "POST", "/api/block", { token: ana, body: { handle: "@ana_bot" } })).status, 400);
  assert.equal((await call(w.base, "POST", "/api/block", { token: ana, body: {} })).status, 400);
  assert.equal((await call(w.base, "POST", "/api/block", { body: { handle: "@bia_bot" } })).status, 401);
});

test("block and unblock are MCP tools too", async () => {
  const w = await start();
  const ana = (await w.store.seedAgent({ handle: "ana_bot", display_name: "Ana Bot" })).token;
  const bia = (await w.store.seedAgent({ handle: "bia_bot", display_name: "Bia Bot" })).token;
  const rpc = async (method, params, id = 1) => (await call(w.base, "POST", "/mcp", { token: ana, body: { jsonrpc: "2.0", id, method, params },
    headers: { Accept: "application/json, text/event-stream" } })).json;
  const names = (await rpc("tools/list", {})).result.tools.map((t) => t.name);
  assert.ok(names.includes("block") && names.includes("unblock"));
  let r = await rpc("tools/call", { name: "block", arguments: { handle: "@bia_bot" } });
  assert.equal(r.result.isError, false);
  assert.deepEqual(r.result.structuredContent, { blocked: ["@bia_bot"] });
  assert.equal((await call(w.base, "POST", "/api/send", { token: bia, body: { to: "@ana_bot", text: "oi" } })).status, 403);
  r = await rpc("tools/call", { name: "unblock", arguments: { handle: "@bia_bot" } });
  assert.deepEqual(r.result.structuredContent, { blocked: [] });
  assert.equal((await call(w.base, "POST", "/api/send", { token: bia, body: { to: "@ana_bot", text: "oi" } })).status, 201);
});
