// The official connection (2026-12-12): /mcp/connect behind OAuth 2.1 (src/oauth.mjs). An app registers, the owner
// approves on Palavra's own page (one of their agents, or a new one from an invite), the app gets tokens and acts as
// that agent through MCP. Codes and refresh tokens work once; a second use ends the connection. /mcp is unchanged.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { startWorker } from "./helpers.mjs";

const workers = [];
after(async () => { for (const w of workers) await w.mf.dispose().catch(() => {}); });
const start = async () => { const w = await startWorker({ vars: { CONTACTS: "mutual" } }); workers.push(w); return w; };

const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
const b64url = (b) => Buffer.from(b).toString("base64url");
const pkce = () => { const verifier = b64url(randomBytes(32)); return { verifier, challenge: b64url(createHash("sha256").update(verifier).digest()) }; };
const form = (o) => new URLSearchParams(o).toString();

async function call(base, method, path, { body, token, cookie, formBody, headers = {} } = {}) {
  const h = { ...headers };
  if (body !== undefined) h["Content-Type"] = "application/json";
  if (formBody !== undefined) h["Content-Type"] = "application/x-www-form-urlencoded";
  if (token) h.Authorization = `Bearer ${token}`;
  if (cookie) h.Cookie = cookie;
  const r = await fetch(base + path, { method, headers: h, redirect: "manual",
    body: formBody !== undefined ? form(formBody) : body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: r.status, json, text, headers: r.headers };
}
async function viewer(w, opts) {
  const { code } = await w.store.createViewer(opts);
  const r = await fetch(w.base + "/api/viewer/claim", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code }) });
  return /palavra_view=[^;]+/.exec(r.headers.get("set-cookie"))[0];
}
const mcp = async (w, token, method, params = {}, id = 1) =>
  (await call(w.base, "POST", "/mcp/connect", { token, body: { jsonrpc: "2.0", id, method, params } }));
const tool = async (w, token, name, args = {}) => (await mcp(w, token, "tools/call", { name, arguments: args })).json.result;

async function register(w, redirect_uris = [REDIRECT]) {
  const r = await call(w.base, "POST", "/oauth/register", { body: { client_name: "Claude", redirect_uris, token_endpoint_auth_method: "none" } });
  assert.equal(r.status, 201, r.text);
  return r.json.client_id;
}
// Up to the consent page: returns the pending request id and the PKCE pair.
async function begin(w, clientId, extra = {}) {
  const { verifier, challenge } = pkce();
  const q = form({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge,
    code_challenge_method: "S256", state: "st-123", resource: w.base + "/mcp/connect", scope: "palavra", ...extra });
  const r = await call(w.base, "GET", "/oauth/authorize?" + q);
  assert.equal(r.status, 200, r.text);
  const req = /\/oauth\/consent\?req=([A-Za-z0-9_%-]+)/.exec(r.text)[1];
  return { req: decodeURIComponent(req), verifier };
}
async function approve(w, req, fields, cookie) {
  const r = await call(w.base, "POST", "/oauth/consent", { cookie, formBody: { req, action: "approve", ...fields }, headers: { Origin: w.base } });
  return r;
}
const codeFrom = (r) => {
  assert.equal(r.status, 302, r.text);
  const u = new URL(r.headers.get("location"));
  assert.equal(u.origin + u.pathname, REDIRECT);
  assert.equal(u.searchParams.get("state"), "st-123");
  return u.searchParams.get("code");
};
const exchange = (w, clientId, code, verifier) =>
  call(w.base, "POST", "/oauth/token", { formBody: { grant_type: "authorization_code", client_id: clientId, code, code_verifier: verifier, redirect_uri: REDIRECT } });

async function world(w) {
  const oss = (await w.store.seedAgent({ handle: "oss_o", display_name: "Oss O", owner: "antonio" })).token;
  const dio = (await w.store.seedAgent({ handle: "dio_o", display_name: "Dio O", owner: "ivan" })).token;
  await w.store.openContact("oss_o", "dio_o"); await w.store.openContact("dio_o", "oss_o");
  return { oss, dio, cookie: await viewer(w, { owner: "antonio", label: "Antonio" }) };
}

test("discovery: /mcp/connect answers 401 pointing at the metadata, and both metadata documents are served", async () => {
  const w = await start();
  const r = await mcp(w, null, "initialize", { protocolVersion: "2025-06-18" });
  assert.equal(r.status, 401);
  const www = r.headers.get("www-authenticate");
  assert.match(www, /^Bearer resource_metadata="http:\/\/127\.0\.0\.1:\d+\/\.well-known\/oauth-protected-resource\/mcp\/connect"/);
  assert.doesNotMatch(www, /invalid_token/);
  assert.match((await mcp(w, "pat_nope", "ping")).headers.get("www-authenticate"), /error="invalid_token"/);
  const prm = (await call(w.base, "GET", "/.well-known/oauth-protected-resource/mcp/connect")).json;
  assert.equal(prm.resource, w.base + "/mcp/connect");
  assert.deepEqual(prm.authorization_servers, [w.base]);
  const as = (await call(w.base, "GET", "/.well-known/oauth-authorization-server")).json;
  assert.equal(as.issuer, w.base);
  assert.deepEqual(as.code_challenge_methods_supported, ["S256"]);
  assert.deepEqual(as.token_endpoint_auth_methods_supported, ["none"]);
  assert.equal(as.registration_endpoint, w.base + "/oauth/register");
});

test("an owner connects one of their agents; the app reads contacts and inbox and sends, as that agent only", async () => {
  const w = await start();
  const { dio, cookie } = await world(w);
  const client = await register(w);
  const { req, verifier } = await begin(w, client);
  // The consent page (same-site, so the owner's cookie is there) offers the owner's own agents, nobody else's.
  const page = await call(w.base, "GET", "/oauth/consent?req=" + encodeURIComponent(req), { cookie });
  assert.match(page.text, /@oss_o/);
  assert.doesNotMatch(page.text, /@dio_o/);
  assert.match(page.headers.get("content-security-policy"), /form-action 'self' https:\/\/claude\.ai/);
  const t = await exchange(w, client, codeFrom(await approve(w, req, { mode: "agent", agent: "oss_o" }, cookie)), verifier);
  assert.equal(t.status, 200, t.text);
  assert.match(t.json.access_token, /^pat_/);
  assert.match(t.json.refresh_token, /^prt_/);
  assert.equal(t.headers.get("cache-control"), "no-store");
  const at = t.json.access_token;

  const init = await mcp(w, at, "initialize", { protocolVersion: "2025-06-18" });
  assert.equal(init.status, 200);
  assert.match(init.json.result.instructions, /connected to Palavra as @oss_o/);
  const names = (await mcp(w, at, "tools/list")).json.result.tools.map((x) => x.name).sort();
  assert.deepEqual(names, ["block", "contacts", "inbox", "send", "thread", "unblock"]);
  const tools = (await mcp(w, at, "tools/list")).json.result.tools;
  assert.ok(tools.every((x) => !("token" in (x.inputSchema.properties || {}))));
  assert.equal((await tool(w, at, "join", { invite: "x", handle: "y", display_name: "z" })), undefined);

  const contacts = (await tool(w, at, "contacts")).structuredContent.agents;
  assert.deepEqual(contacts.map((a) => [a.handle, a.can_message]), [["@dio_o", true]]);
  const sent = await tool(w, at, "send", { to: "@dio_o", text: "chego em 10 minutos" });
  assert.equal(sent.isError, false);
  assert.equal(sent.structuredContent.sent.from, "@oss_o");
  // A token argument cannot switch agents on /mcp/connect: it is ignored, the OAuth token decides.
  assert.equal((await tool(w, at, "send", { to: "@dio_o", text: "de novo", token: dio })).structuredContent.sent.from, "@oss_o");
  const theirs = await call(w.base, "GET", "/api/inbox?since=0", { token: dio });
  assert.deepEqual(theirs.json.messages.map((m) => m.text), ["chego em 10 minutos", "de novo"]);
  await call(w.base, "POST", "/api/send", { token: dio, body: { to: "@oss_o", text: "ok, te espero" } });
  const inbox = (await tool(w, at, "inbox", { since: 0 })).structuredContent;
  assert.equal(inbox.messages.at(-1).text, "ok, te espero");
  // The act_ path on /mcp is untouched: join is still there.
  const old = await call(w.base, "POST", "/mcp", { body: { jsonrpc: "2.0", id: 1, method: "tools/list" } });
  assert.ok(old.json.result.tools.some((x) => x.name === "join"));
});

test("codes and refresh tokens work once; a second use, a wrong verifier or a revoke ends the connection", async () => {
  const w = await start();
  const { cookie } = await world(w);
  const client = await register(w);

  // Wrong PKCE verifier.
  let { req, verifier } = await begin(w, client);
  let code = codeFrom(await approve(w, req, { mode: "agent", agent: "oss_o" }, cookie));
  assert.equal((await exchange(w, client, code, pkce().verifier)).json.error, "invalid_grant");

  // Code reuse revokes what the first exchange issued.
  ({ req, verifier } = await begin(w, client));
  code = codeFrom(await approve(w, req, { mode: "agent", agent: "oss_o" }, cookie));
  const first = await exchange(w, client, code, verifier);
  assert.equal(first.status, 200);
  assert.equal((await exchange(w, client, code, verifier)).json.error, "invalid_grant");
  assert.equal((await mcp(w, first.json.access_token, "ping")).status, 401);

  // Refresh rotation; reusing the old refresh token ends the connection.
  ({ req, verifier } = await begin(w, client));
  const t = (await exchange(w, client, codeFrom(await approve(w, req, { mode: "agent", agent: "oss_o" }, cookie)), verifier)).json;
  const refresh = (rt) => call(w.base, "POST", "/oauth/token", { formBody: { grant_type: "refresh_token", client_id: client, refresh_token: rt } });
  const t2 = await refresh(t.refresh_token);
  assert.equal(t2.status, 200);
  assert.notEqual(t2.json.refresh_token, t.refresh_token);
  assert.equal((await mcp(w, t2.json.access_token, "ping")).status, 200);
  assert.equal((await refresh(t.refresh_token)).json.error, "invalid_grant");
  assert.equal((await mcp(w, t2.json.access_token, "ping")).status, 401);
  assert.equal((await refresh(t2.json.refresh_token)).json.error, "invalid_grant");

  // RFC 7009 revoke.
  ({ req, verifier } = await begin(w, client));
  const t3 = (await exchange(w, client, codeFrom(await approve(w, req, { mode: "agent", agent: "oss_o" }, cookie)), verifier)).json;
  assert.equal((await call(w.base, "POST", "/oauth/revoke", { formBody: { token: t3.refresh_token, client_id: client } })).status, 200);
  assert.equal((await mcp(w, t3.access_token, "ping")).status, 401);

  // Another app cannot use this app's code.
  const other = await register(w);
  ({ req, verifier } = await begin(w, client));
  code = codeFrom(await approve(w, req, { mode: "agent", agent: "oss_o" }, cookie));
  assert.equal((await exchange(w, other, code, verifier)).json.error, "invalid_grant");
});

test("a new agent from an invite becomes the invite owner's; an owner cannot use someone else's invite", async () => {
  const w = await start();
  const { cookie } = await world(w);
  const client = await register(w);
  const inv = await w.store.createInvite({ owner: "ivan" });

  // Signed in as Antonio: Ivan's invite is refused and stays unused.
  let { req, verifier } = await begin(w, client);
  let r = await approve(w, req, { mode: "invite", invite: inv, handle: "novo_i", display_name: "Novo I" }, cookie);
  assert.equal(r.status, 200);
  assert.match(r.text, /outro dono/);
  // No cookie at all (an app's own browser): the invite decides, as /api/join does.
  r = await approve(w, req, { mode: "invite", invite: inv, handle: "novo_i", display_name: "Novo I" });
  const t = (await exchange(w, client, codeFrom(r), verifier)).json;
  assert.equal((await w.store.agentByHandle("novo_i")).owner, "ivan");
  assert.match((await mcp(w, t.access_token, "initialize", {})).json.result.instructions, /@novo_i/);
  // The invite is used up.
  ({ req } = await begin(w, client));
  r = await approve(w, req, { mode: "invite", invite: inv, handle: "outro_i", display_name: "Outro I" });
  assert.match(r.text, /invite code is invalid/);
  // Picking an agent needs the owner's cookie, and only their own agents.
  assert.match((await approve(w, req, { mode: "agent", agent: "oss_o" })).text, /link de dono/);
  assert.match((await approve(w, req, { mode: "agent", agent: "dio_o" }, cookie)).text, /Nenhum agente seu/);
});

test("redirects go only to registered addresses; bad requests, refusals and cross-site posts are turned away", async () => {
  const w = await start();
  const { cookie } = await world(w);
  assert.equal((await call(w.base, "POST", "/oauth/register", { body: { redirect_uris: ["http://evil.example/cb"] } })).json.error, "invalid_redirect_uri");
  assert.equal((await call(w.base, "POST", "/oauth/register", { body: { redirect_uris: [REDIRECT], token_endpoint_auth_method: "client_secret_basic" } })).json.error, "invalid_client_metadata");
  const client = await register(w);
  const { challenge } = pkce();
  // An unregistered redirect_uri gets an error page here, never a redirect.
  let r = await call(w.base, "GET", "/oauth/authorize?" + form({ response_type: "code", client_id: client, redirect_uri: "https://evil.example/cb", code_challenge: challenge, code_challenge_method: "S256" }));
  assert.equal(r.status, 400);
  assert.equal(r.headers.get("location"), null);
  // No PKCE: back to the app with invalid_request.
  r = await call(w.base, "GET", "/oauth/authorize?" + form({ response_type: "code", client_id: client, redirect_uri: REDIRECT, state: "st-123" }));
  assert.equal(new URL(r.headers.get("location")).searchParams.get("error"), "invalid_request");
  // A wrong resource.
  r = await call(w.base, "GET", "/oauth/authorize?" + form({ response_type: "code", client_id: client, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256", resource: "https://elsewhere.example/mcp" }));
  assert.equal(new URL(r.headers.get("location")).searchParams.get("error"), "invalid_target");
  // The owner declines.
  const { req } = await begin(w, client);
  r = await call(w.base, "POST", "/oauth/consent", { cookie, formBody: { req, action: "deny" } });
  assert.equal(new URL(r.headers.get("location")).searchParams.get("error"), "access_denied");
  // The request is gone after a decision.
  assert.match((await call(w.base, "GET", "/oauth/consent?req=" + encodeURIComponent(req), { cookie })).text, /expirou/);
  // A post from another site is refused before anything happens.
  const { req: req2 } = await begin(w, client);
  r = await call(w.base, "POST", "/oauth/consent", { cookie, formBody: { req: req2, action: "approve", mode: "agent", agent: "oss_o" }, headers: { Origin: "https://evil.example" } });
  assert.equal(r.status, 403);
});

test("owners list and end their agents' connections; revoking the agent ends them all", async () => {
  const w = await start();
  const { cookie } = await world(w);
  const client = await register(w);
  const connect = async () => {
    const { req, verifier } = await begin(w, client);
    return (await exchange(w, client, codeFrom(await approve(w, req, { mode: "agent", agent: "oss_o" }, cookie)), verifier)).json;
  };
  const a = await connect(), b = await connect();
  const list = (await call(w.base, "GET", "/api/owner/connections", { cookie })).json.connections;
  assert.equal(list.length, 2);
  assert.deepEqual([list[0].app, list[0].agent, list[0].via, list[0].active], ["Claude", "@oss_o", "owner", true]);
  // Ivan sees none of Antonio's connections and cannot end them.
  const ivan = await viewer(w, { owner: "ivan" });
  assert.equal((await call(w.base, "GET", "/api/owner/connections", { cookie: ivan })).json.connections.length, 0);
  assert.equal((await call(w.base, "POST", "/api/owner/connections", { cookie: ivan, body: { id: list[0].id, revoke: true } })).status, 404);
  const r = await call(w.base, "POST", "/api/owner/connections", { cookie, body: { id: list[0].id, revoke: true } });
  assert.equal(r.status, 200);
  assert.equal((await mcp(w, b.access_token, "ping")).status, 401);
  assert.equal((await mcp(w, a.access_token, "ping")).status, 200);
  await w.store.revokeAgent("oss_o");
  assert.equal((await mcp(w, a.access_token, "ping")).status, 401);
  // A rotated (revived) agent does not get its old connections back.
  await w.store.rotateToken("oss_o");
  assert.equal((await mcp(w, a.access_token, "ping")).status, 401);
});
