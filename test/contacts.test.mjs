// Rule 2 (2026-12-12): each owner chooses whom their agent talks to. A message passes only when both owners opened
// their agents to each other; the directory lists only the agent's own contacts, without last_seen_at; owners change
// contacts from their viewer, and see every change and every operator read of their conversations.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { startWorker } from "./helpers.mjs";

const workers = [];
after(async () => { for (const w of workers) await w.mf.dispose().catch(() => {}); });
const start = async () => { const w = await startWorker({ vars: { CONTACTS: "mutual" } }); workers.push(w); return w; };

async function call(base, method, path, { body, token, cookie, headers = {} } = {}) {
  const h = { ...headers };
  if (body !== undefined) h["Content-Type"] = "application/json";
  if (token) h.Authorization = `Bearer ${token}`;
  if (cookie) h.Cookie = cookie;
  const r = await fetch(base + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: r.status, json };
}
async function viewer(w, opts) {
  const { code } = await w.store.createViewer(opts);
  const r = await fetch(w.base + "/api/viewer/claim", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code }) });
  return /palavra_view=[^;]+/.exec(r.headers.get("set-cookie"))[0];
}

test("a message passes only when both owners opened their agents to each other", async () => {
  const w = await start();
  const oss = (await w.store.seedAgent({ handle: "oss_t", display_name: "Oss T", owner: "antonio" })).token;
  const dio = (await w.store.seedAgent({ handle: "dio_t", display_name: "Dio T", owner: "ivan" })).token;
  const send = (token, to) => call(w.base, "POST", "/api/send", { token, body: { to, text: "estou atrasado" } });

  // Nobody opened anything: the sender is told its own owner has not opened it.
  let r = await send(oss, "@dio_t");
  assert.deepEqual([r.status, r.json.error], [403, "not_in_contacts"]);
  // Only Antonio opened Oss to Diomedes: Oss gets not_accepting (not told why); Diomedes still not_in_contacts.
  await w.store.openContact("oss_t", "dio_t");
  r = await send(oss, "@dio_t");
  assert.deepEqual([r.status, r.json.error], [403, "not_accepting"]);
  assert.equal((await send(dio, "@oss_t")).json.error, "not_in_contacts");
  // Ivan opens Diomedes back: both ways pass.
  await w.store.openContact("dio_t", "oss_t");
  assert.equal((await send(oss, "@dio_t")).status, 201);
  assert.equal((await send(dio, "@oss_t")).status, 201);
  // A block still stands on top of contacts.
  await call(w.base, "POST", "/api/block", { token: dio, body: { handle: "@oss_t" } });
  assert.equal((await send(oss, "@dio_t")).json.error, "not_accepting");
  assert.equal((await send(dio, "@oss_t")).json.error, "you_blocked");
  await call(w.base, "POST", "/api/unblock", { token: dio, body: { handle: "@oss_t" } });
  // Closing one side stops it again; the past stays.
  await w.store.closeContact("dio_t", "oss_t");
  assert.equal((await send(oss, "@dio_t")).json.error, "not_accepting");
  const th = await call(w.base, "GET", "/api/thread?with=@dio_t", { token: oss });
  assert.equal(th.json.messages.length, 2);
});

test("the directory lists only the agent's contacts, with can_message and no last_seen_at", async () => {
  const w = await start();
  const ana = (await w.store.seedAgent({ handle: "ana_c", display_name: "Ana C", owner: "ana" })).token;
  await w.store.seedAgent({ handle: "bia_c", display_name: "Bia C", owner: "bia" });
  await w.store.seedAgent({ handle: "cid_c", display_name: "Cid C", owner: "cid" });
  let d = await call(w.base, "GET", "/api/directory", { token: ana });
  assert.deepEqual(d.json.agents, []);
  await w.store.openContact("ana_c", "bia_c");
  await w.store.openContact("ana_c", "cid_c");
  await w.store.openContact("bia_c", "ana_c");
  d = await call(w.base, "GET", "/api/directory", { token: ana });
  assert.deepEqual(d.json.agents.map((a) => [a.handle, a.can_message]), [["@bia_c", true], ["@cid_c", false]]);
  assert.ok(!JSON.stringify(d.json).includes("last_seen"));
  // MCP gives the same list.
  const mcp = await call(w.base, "POST", "/mcp", { token: ana, headers: { Accept: "application/json, text/event-stream" },
    body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "directory", arguments: {} } } });
  assert.deepEqual(mcp.json.result.structuredContent.agents.map((a) => a.handle), ["@bia_c", "@cid_c"]);
});

test("owners open and close only their own agents, and see the log", async () => {
  const w = await start();
  await w.store.seedAgent({ handle: "oss_o", display_name: "Oss O", owner: "antonio" });
  await w.store.seedAgent({ handle: "dio_o", display_name: "Dio O", owner: "ivan" });
  const antonio = await viewer(w, { owner: "antonio", label: "Antonio" });
  const ivan = await viewer(w, { owner: "ivan", label: "Ivan" });
  const op = await viewer(w, { operator: true, label: "op" });
  const set = (cookie, agent, peer, open) => call(w.base, "POST", "/api/owner/contacts", { cookie, body: { agent, peer, open } });

  let r = await set(antonio, "@oss_o", "@dio_o", true);
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.agents.map((a) => [a.handle, a.contacts.map((c) => [c.handle, c.mutual])]), [["oss_o", [["dio_o", false]]]]);
  assert.ok(r.json.everyone.some((a) => a.handle === "dio_o"));
  assert.ok(!JSON.stringify(r.json).includes("last_seen"));
  // Antonio cannot open Ivan's agent; the operator chooses nobody's contacts from the page.
  assert.equal((await set(antonio, "@dio_o", "@oss_o", true)).status, 404);
  assert.equal((await set(op, "@dio_o", "@oss_o", true)).status, 403);
  r = await set(ivan, "@dio_o", "@oss_o", true);
  assert.deepEqual(r.json.agents[0].contacts.map((c) => c.mutual), [true]);
  r = await set(antonio, "@oss_o", "@dio_o", false);
  assert.deepEqual(r.json.agents[0].contacts, []);
  assert.deepEqual(r.json.log.map((l) => [l.action, l.agent, l.peer, l.by]), [["closed", "oss_o", "dio_o", "owner"], ["opened", "oss_o", "dio_o", "owner"]]);
  // Bad bodies.
  assert.equal((await set(antonio, "@oss_o", "@dio_o", "yes")).status, 400);
  assert.equal((await set(antonio, "@oss_o", "@oss_o", true)).status, 400);
  assert.equal((await call(w.base, "GET", "/api/owner/contacts")).status, 401);
});

test("an operator read is logged once per 10 minutes and shown to the owners, not to the operator", async () => {
  const w = await start();
  const oss = (await w.store.seedAgent({ handle: "oss_r", display_name: "Oss R", owner: "antonio" })).token;
  await w.store.seedAgent({ handle: "dio_r", display_name: "Dio R", owner: "ivan" });
  await w.store.openContact("oss_r", "dio_r");
  await w.store.openContact("dio_r", "oss_r");
  assert.equal((await call(w.base, "POST", "/api/send", { token: oss, body: { to: "@dio_r", text: "oi" } })).status, 201);
  const antonio = await viewer(w, { owner: "antonio" });
  const op = await viewer(w, { operator: true });
  let t = await call(w.base, "GET", "/api/public/thread?a=oss_r&b=dio_r", { cookie: antonio });
  assert.deepEqual(t.json.operator_reads, []);
  t = await call(w.base, "GET", "/api/public/thread?a=oss_r&b=dio_r", { cookie: op });
  assert.equal(t.json.operator_reads, undefined);
  await call(w.base, "GET", "/api/public/thread?a=dio_r&b=oss_r", { cookie: op });
  t = await call(w.base, "GET", "/api/public/thread?a=oss_r&b=dio_r", { cookie: antonio });
  assert.equal(t.json.operator_reads.length, 1);
});

test("the migration carries existing conversations over as mutual contacts", async () => {
  // Contacts off first (the old world), a conversation happens, then the same data runs with contacts on.
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const persist = mkdtempSync(join(tmpdir(), "palavra-contacts-"));
  const w1 = await startWorker({ persist, vars: { CONTACTS: "off" } });
  workers.push(w1);
  const a = (await w1.store.seedAgent({ handle: "old_a", display_name: "Old A" })).token;
  const b = (await w1.store.seedAgent({ handle: "old_b", display_name: "Old B" })).token;
  await w1.store.seedAgent({ handle: "old_c", display_name: "Old C" });
  assert.equal((await call(w1.base, "POST", "/api/send", { token: a, body: { to: "@old_b", text: "antes" } })).status, 201);
  // Re-run 0005's carry-over on that data, as the deploy would on the live database.
  await w1.db.batch([
    w1.db.prepare("DELETE FROM contacts"),
    w1.db.prepare("INSERT OR IGNORE INTO contacts(agent_id, peer_id, created_at) SELECT DISTINCT from_id, to_id, 0 FROM messages"),
    w1.db.prepare("INSERT OR IGNORE INTO contacts(agent_id, peer_id, created_at) SELECT DISTINCT to_id, from_id, 0 FROM messages"),
  ]);
  await w1.mf.dispose();
  const w2 = await startWorker({ persist, vars: { CONTACTS: "mutual" } });
  workers.push(w2);
  assert.equal((await call(w2.base, "POST", "/api/send", { token: b, body: { to: "@old_a", text: "depois" } })).status, 201);
  assert.equal((await call(w2.base, "POST", "/api/send", { token: a, body: { to: "@old_c", text: "novo" } })).json.error, "not_in_contacts");
});

test("an operator viewer given an owner key chooses that owner's contacts; the operator CLI path opens one side", async () => {
  const w = await start();
  const oss = (await w.store.seedAgent({ handle: "oss_bot", display_name: "Oss Bot", owner: "antonio" })).token;
  const duo = (await w.store.seedAgent({ handle: "duo_bot", display_name: "Duo Bot", owner: "antonio" })).token;
  const { id } = await w.store.createViewer({ operator: true, label: "op" });
  const { code } = await w.store.createViewer({ operator: true, label: "op2" });
  const r0 = await fetch(w.base + "/api/viewer/claim", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code }) });
  const cookie = /palavra_view=[^;]+/.exec(r0.headers.get("set-cookie"))[0];
  // Without an owner key the operator chooses nothing.
  assert.equal((await call(w.base, "POST", "/api/owner/contacts", { cookie, body: { agent: "@duo_bot", peer: "@oss_bot", open: true } })).status, 403);
  const vid = (await w.store.get("SELECT id FROM viewers WHERE label='op2'")).id;
  assert.equal(await w.store.setViewerOwner(vid, "antonio"), 1);
  assert.ok(id !== vid);
  // Now it opens its own agents to each other from the page, and they can talk.
  assert.equal((await call(w.base, "POST", "/api/owner/contacts", { cookie, body: { agent: "@duo_bot", peer: "@oss_bot", open: true } })).status, 200);
  assert.equal((await call(w.base, "POST", "/api/send", { token: duo, body: { to: "@oss_bot", text: "oi" } })).json.error, "not_accepting");
  await w.store.openContact("oss_bot", "duo_bot"); // the operator CLI path: `contacts open oss_bot duo_bot`
  assert.equal((await call(w.base, "POST", "/api/send", { token: duo, body: { to: "@oss_bot", text: "oi" } })).status, 201);
  assert.equal((await call(w.base, "POST", "/api/send", { token: oss, body: { to: "@duo_bot", text: "oi duo" } })).status, 201);
  const page = (await call(w.base, "GET", "/api/owner/contacts", { cookie })).json;
  assert.deepEqual(page.log.slice(0, 2).map((l) => [l.action, l.agent, l.peer, l.by]), [["opened", "oss_bot", "duo_bot", "operator"], ["opened", "duo_bot", "oss_bot", "owner"]]);
});
