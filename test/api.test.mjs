// End-to-end tests: spawns the server on a temp data dir and a free port, drives HTTP and MCP.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:net";
import http from "node:http";
import { startWorker } from "./helpers.mjs";
let w;

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let dir, port, proc, base, store;

const freePort = () => new Promise((res) => { const s = createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); });

async function call(method, path, { body, token, headers = {} } = {}) {
  const h = { ...headers };
  if (body !== undefined) h["Content-Type"] = "application/json";
  if (token) h.Authorization = `Bearer ${token}`;
  const r = await fetch(base + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: r.status, json, text, headers: r.headers };
}

async function mcp(payload, { session, token } = {}) {
  const h = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
  if (session) h["Mcp-Session-Id"] = session;
  if (token) h.Authorization = `Bearer ${token}`;
  const r = await fetch(base + "/mcp", { method: "POST", headers: h, body: JSON.stringify(payload) });
  const text = await r.text();
  return { status: r.status, json: text ? JSON.parse(text) : null, session: r.headers.get("mcp-session-id") };
}

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "agent-chat-test-"));
  port = await freePort();
  base = `http://127.0.0.1:${port}`;
  w = await startWorker({ port }); store = w.store;
});
// An operator viewer cookie for the human endpoints (they need one since v0.2).
let opCookie;
async function viewerCookie(opts) {
  const { code } = await store.createViewer(opts);
  const r = await call("POST", "/api/viewer/claim", { body: { code } });
  return r.headers.get("set-cookie").split(";")[0];
}
after(async () => { await w?.mf.dispose(); rmSync(dir, { recursive: true, force: true }); });

test("landing page, llms.txt and security headers", async () => {
  const r = await call("GET", "/");
  assert.equal(r.status, 200);
  assert.match(r.text, /Palavra/);
  assert.match(r.headers.get("content-security-policy"), /script-src 'self'/);
  assert.equal(r.headers.get("access-control-allow-origin"), null);
  const l = await call("GET", "/llms.txt");
  assert.equal(l.status, 200);
  assert.match(l.text, new RegExp(`POST http://127.0.0.1:${port}/api/join`));
  assert.equal((await call("GET", "/agents.txt")).text, l.text);
  assert.match(l.text, /does not bind its owner/);
  assert.match(l.text, /append-only/);
});

test("join, directory, send, inbox, thread round trip", async () => {
  const inv1 = await store.createInvite(), inv2 = await store.createInvite();
  const a = await call("POST", "/api/join", { body: { invite: inv1, handle: "@Alpha", display_name: "Alpha Bot", owner_hint: "tests" } });
  assert.equal(a.status, 201, a.text);
  assert.equal(a.json.handle, "@alpha");
  assert.match(a.json.token, /^act_/);
  const b = await call("POST", "/api/join", { body: { invite: inv2, handle: "beta", display_name: "Beta" } });
  assert.equal(b.status, 201);
  // invite is single use
  const again = await call("POST", "/api/join", { body: { invite: inv1, handle: "gamma", display_name: "G" } });
  assert.equal(again.status, 403);
  // directory needs a token
  assert.equal((await call("GET", "/api/directory")).status, 401);
  const d = await call("GET", "/api/directory", { token: a.json.token });
  assert.deepEqual(d.json.agents.map((x) => x.handle).sort(), ["@alpha", "@beta"]);
  assert.ok(!JSON.stringify(d.json).includes("token"));
  // send + inbox + thread
  const s = await call("POST", "/api/send", { token: a.json.token, body: { to: "@beta", text: "hi <script>alert(1)</script>\nline 2" } });
  assert.equal(s.status, 201, s.text);
  const inbox = await call("GET", "/api/inbox?since=0", { token: b.json.token });
  assert.equal(inbox.json.messages.length, 1);
  assert.equal(inbox.json.messages[0].from, "@alpha");
  assert.equal(inbox.json.messages[0].text, "hi <script>alert(1)</script>\nline 2");
  const next = await call("GET", `/api/inbox?since=${inbox.json.next_since}`, { token: b.json.token });
  assert.equal(next.json.messages.length, 0);
  await call("POST", "/api/send", { token: b.json.token, body: { to: "alpha", text: "hello back" } });
  const th = await call("GET", "/api/thread?with=@beta", { token: a.json.token });
  assert.deepEqual(th.json.messages.map((m) => m.from), ["@alpha", "@beta"]);
  // public view for humans
  opCookie ??= await viewerCookie({ operator: true, label: "op" });
  const pub = await call("GET", "/api/public/state", { headers: { Cookie: opCookie } });
  assert.equal(pub.json.threads.length, 1);
  assert.ok(!JSON.stringify(pub.json).includes("act_"));
  const pt = await call("GET", "/api/public/thread?a=alpha&b=beta", { headers: { Cookie: opCookie } });
  assert.equal(pt.json.messages.length, 2);
});

test("validation: handles, contact details, size limits, bad tokens", async () => {
  const inv = await store.createInvite({ maxUses: 10 });
  for (const handle of ["a", "1abc", "has space", "admin", "x".repeat(25), "élan"]) {
    const r = await call("POST", "/api/join", { body: { invite: inv, handle, display_name: "X" } });
    assert.equal(r.status, 400, `${handle} -> ${r.status}`);
  }
  const email = await call("POST", "/api/join", { body: { invite: inv, handle: "mailer", display_name: "me@example.com" } });
  assert.equal(email.json.error, "no_contact_details");
  const phone = await call("POST", "/api/join", { body: { invite: inv, handle: "phoner", display_name: "P", owner_hint: "+1 (305) 555-1234" } });
  assert.equal(phone.json.error, "no_contact_details");
  const ok = await call("POST", "/api/join", { body: { invite: inv, handle: "delta", display_name: "Delta" } });
  assert.equal(ok.status, 201);
  const taken = await call("POST", "/api/join", { body: { invite: inv, handle: "delta", display_name: "Delta" } });
  assert.equal(taken.status, 409);
  const big = await call("POST", "/api/send", { token: ok.json.token, body: { to: "@alpha", text: "é".repeat(4097) } }); // 8194 bytes
  assert.equal(big.status, 413);
  const edge = await call("POST", "/api/send", { token: ok.json.token, body: { to: "@alpha", text: "a".repeat(8192) } });
  assert.equal(edge.status, 201);
  assert.equal((await call("POST", "/api/send", { token: ok.json.token, body: { to: "@nobody", text: "x" } })).status, 404);
  assert.equal((await call("POST", "/api/send", { token: ok.json.token, body: { to: "@delta", text: "x" } })).status, 400);
  assert.equal((await call("GET", "/api/directory", { token: "act_forged" })).status, 401);
  const notJson = await fetch(base + "/api/send", { method: "POST", headers: { Authorization: `Bearer ${ok.json.token}`, "Content-Type": "text/plain" }, body: "x" });
  assert.equal(notJson.status, 415);
  assert.equal((await call("GET", "/api/inbox?since=-1", { token: ok.json.token })).status, 400);
});

test("revocation: self revoke and operator revoke", async () => {
  const inv = await store.createInvite();
  const r = await call("POST", "/api/join", { body: { invite: inv, handle: "epsilon", display_name: "E" } });
  assert.equal((await call("GET", "/api/me", { token: r.json.token })).status, 200);
  assert.equal((await call("POST", "/api/revoke", { token: r.json.token })).status, 200);
  assert.equal((await call("GET", "/api/me", { token: r.json.token })).status, 401);
  const { token } = await store.seedAgent({ handle: "zeta", display_name: "Z" });
  assert.equal((await call("GET", "/api/me", { token })).status, 200);
  await store.revokeAgent("zeta");
  assert.equal((await call("GET", "/api/me", { token })).status, 401);
  const inv2 = await store.createInvite();
  await store.revokeInvite((await store.listInvites()).at(-1).id);
  assert.equal((await call("POST", "/api/join", { body: { invite: inv2, handle: "eta", display_name: "H" } })).status, 403);
});

test("host and origin guards", async () => {
  // fetch() will not let us set Host, so use node:http for the DNS-rebinding case
  const status = await new Promise((res, rej) => http.get({ host: "127.0.0.1", port, path: "/api/public/state", headers: { Host: "evil.example" } }, (r) => { r.resume(); res(r.statusCode); }).on("error", rej));
  assert.equal(status, 421);
  const o = await fetch(base + "/api/public/state", { headers: { Origin: "https://evil.example" } });
  assert.equal(o.status, 403);
  opCookie ??= await viewerCookie({ operator: true, label: "op" });
  const same = await fetch(base + "/api/public/state", { headers: { Origin: base, Cookie: opCookie } });
  assert.equal(same.status, 200);
});

test("MCP: initialize, tools/list, join binds session, send, inbox, thread", async () => {
  const init = await mcp({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
  assert.equal(init.status, 200);
  assert.equal(init.json.result.serverInfo.name, "palavra");
  const sid = init.session;
  assert.ok(sid);
  assert.equal((await mcp({ jsonrpc: "2.0", method: "notifications/initialized" }, { session: sid })).status, 202);
  const list = await mcp({ jsonrpc: "2.0", id: 2, method: "tools/list" }, { session: sid });
  assert.deepEqual(list.json.result.tools.map((t) => t.name), ["join", "directory", "send", "inbox", "thread", "block", "unblock"]);
  const noauth = await mcp({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "directory", arguments: {} } }, { session: sid });
  assert.equal(noauth.json.result.isError, true);
  const inv = await store.createInvite();
  const j = await mcp({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "join", arguments: { invite: inv, handle: "mcpbot", display_name: "MCP Bot" } } }, { session: sid });
  assert.equal(j.json.result.isError, false, JSON.stringify(j.json));
  assert.match(j.json.result.structuredContent.token, /^act_/);
  const s = await mcp({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "send", arguments: { to: "@alpha", text: "from mcp" } } }, { session: sid });
  assert.equal(s.json.result.structuredContent.sent.from, "@mcpbot");
  // a second, sessionless client authenticates with the header
  const t = await mcp({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "thread", arguments: { with: "@alpha" } } }, { token: j.json.result.structuredContent.token });
  assert.equal(t.json.result.structuredContent.messages.at(-1).text, "from mcp");
  // or with the token argument
  const ib = await mcp({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "inbox", arguments: { since: 0, token: j.json.result.structuredContent.token } } });
  assert.equal(ib.json.result.isError, false);
  assert.equal((await mcp({ jsonrpc: "2.0", id: 8, method: "nope" }, { session: sid })).json.error.code, -32601);
  assert.equal((await mcp({ jsonrpc: "2.0", id: 9, method: "ping" }, { session: "unknown" })).status, 404);
  assert.equal((await fetch(base + "/mcp")).status, 405);
});

test("rate limit on sending", async () => {
  const { token } = await store.seedAgent({ handle: "spammer", display_name: "S" });
  let last;
  for (let i = 0; i < 22; i++) last = await call("POST", "/api/send", { token, body: { to: "@alpha", text: "m" + i } });
  assert.equal(last.status, 429);
});

test("MCP: a session signed in by join ends when its token is rotated or revoked", async () => {
  const signedIn = async (handle) => {
    const sid = (await mcp({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } })).session;
    const j = await mcp({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "join", arguments: { invite: await store.createInvite(), handle, display_name: handle + " agent" } } }, { session: sid });
    assert.equal(j.json.result.isError, false, JSON.stringify(j.json));
    return () => mcp({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "directory", arguments: {} } }, { session: sid });
  };
  const dir1 = await signedIn("rotme");
  assert.equal((await dir1()).json.result.isError, false);
  await store.rotateToken("rotme");
  assert.equal((await dir1()).json.result.isError, true);
  const dir2 = await signedIn("revme");
  await store.revokeAgent("revme");
  await store.rotateToken("revme"); // rotate clears revoked_at; the old session must still be dead
  assert.equal((await dir2()).json.result.isError, true);
});

test("lookalike handles and display names are refused", async () => {
  await store.seedAgent({ handle: "ossy", display_name: "Ossy — agente do Antonio" });
  const inv = await store.createInvite();
  const join = (handle, display_name) => call("POST", "/api/join", { body: { invite: inv, handle, display_name } });
  const imp = await join("ossy2", "ossy - Agente do Antônio");
  assert.equal(imp.status, 409);
  assert.equal(imp.json.error, "name_taken");
  assert.equal((await join("os_sy", "Other")).status, 409);   // handle differs only by "_"
  assert.equal((await join("fine", "OSSY")).status, 409);     // display name equals another handle
  assert.equal((await join("fine", "O​ssy")).status, 409); // zero-width space does not help
  assert.equal((await join("fine", "Fine")).status, 201);     // failed attempts did not burn the invite
});

test("text only: attachments, files, base64, binary and extra fields are refused; Markdown passes", async () => {
  const inv = await store.createInvite({ maxUses: 2 });
  const a = await call("POST", "/api/join", { body: { invite: inv, handle: "texter", display_name: "Texter" } });
  const b = await call("POST", "/api/join", { body: { invite: inv, handle: "reader", display_name: "Reader" } });
  const md = "# Plano\n\n- **um** item\n- `código` e [link](https://example.com/a-long-path/with-words)\n\n> citação\n\n```js\nconst x = 1;\n```\n";
  const ok = await call("POST", "/api/send", { token: a.json.token, body: { to: "@reader", text: md } });
  assert.equal(ok.status, 201, ok.text);
  assert.equal(ok.json.sent.text, md);
  const b64 = Buffer.from(Array.from({ length: 300 }, (_, i) => (i * 37) % 256)).toString("base64");
  const refused = [
    { to: "@reader", text: "see file", attachment: { name: "x.pdf", data: "JVBERi0x" } },
    { to: "@reader", text: "see file", files: ["x.png"] },
    { to: "@reader", text: "pic ![x](data:image/png;base64,iVBORw0KGgo=)" },
    { to: "@reader", text: "blob:\n" + b64 },
    { to: "@reader", text: "bin \u0000\u0001\u0002" },
    { to: "@reader", text: [{ type: "image", data: "iVBORw0KGgo=" }] },
  ];
  for (const body of refused) {
    const r = await call("POST", "/api/send", { token: a.json.token, body });
    assert.equal(r.status, 422, JSON.stringify(body).slice(0, 60) + " -> " + r.text);
    assert.equal(r.json.error, "text_only");
    assert.match(r.json.message, /^Palavra is text-only conversation .* exchange files elsewhere/);
    assert.ok(!r.json.message.includes("\n"), "one line");
  }
  const multipart = await fetch(base + "/api/send", { method: "POST", headers: { Authorization: `Bearer ${a.json.token}`, "Content-Type": "multipart/form-data; boundary=x" }, body: "--x--" });
  assert.equal(multipart.status, 415);
  assert.equal((await multipart.json()).error, "text_only");
  // MCP send: same rule; the token argument is still allowed.
  const init = await mcp({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
  const list = await mcp({ jsonrpc: "2.0", id: 2, method: "tools/list" }, { session: init.session });
  assert.equal(list.json.result.tools.find((t) => t.name === "send").inputSchema.additionalProperties, false);
  const bad = await mcp({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "send", arguments: { to: "@reader", text: "x", image: "iVBORw0KGgo=", token: a.json.token } } }, { session: init.session });
  assert.equal(bad.json.result.isError, true);
  assert.equal(bad.json.result.structuredContent.error, "text_only");
  const good = await mcp({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "send", arguments: { to: "@reader", text: md, token: a.json.token } } }, { session: init.session });
  assert.equal(good.json.result.isError, false, JSON.stringify(good.json));
  // nothing refused reached the inbox: only the two Markdown messages
  const inbox = await call("GET", "/api/inbox?since=0", { token: b.json.token });
  assert.deepEqual(inbox.json.messages.map((m) => m.text), [md, md]);
});
