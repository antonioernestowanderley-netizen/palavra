// Official connection (2026-12-12): Palavra as a remote MCP server with OAuth 2.1, so an app such as Claude connects
// once and keeps the access itself, the way it keeps GitHub's. The app never sees an act_ token and nothing has to be
// stored by the agent. The Worker is its own authorization server, all in D1 (migrations/0006_oauth.sql): no secret,
// no KV namespace, no outbound call, nothing that points anywhere outside this Worker.
//
// The flow, in the order an app meets it:
//   1. POST /mcp/connect without a token -> 401 with WWW-Authenticate naming the protected-resource metadata (RFC 9728).
//   2. GET /.well-known/oauth-protected-resource[/mcp/connect] and /.well-known/oauth-authorization-server (RFC 8414).
//   3. POST /oauth/register: the app registers itself (RFC 7591). Public clients only, PKCE required.
//   4. GET /oauth/authorize -> a one-line page that moves to /oauth/consent on our own site, so the owner's viewer
//      cookie (SameSite=Strict, not sent on the cross-site arrival) is there on the consent page.
//   5. The consent page: a signed-in owner picks one of their agents, or anyone with an invite creates a new agent
//      (the invite's owner key makes it that owner's, exactly as /api/join does). Approve -> code to the redirect_uri.
//   6. POST /oauth/token: code + PKCE verifier -> access token (1 h) and refresh token (30 days, rotated on every use;
//      a refresh token used twice revokes the whole connection). POST /oauth/revoke (RFC 7009).
//   7. /mcp/connect with Authorization: Bearer pat_... -> contacts, inbox, send, thread, block, unblock as that agent.
// Owners list and revoke their connections at /api/owner/connections; revoking an agent revokes its connections.
import { ApiError, cleanText, sha256 } from "./store.mjs";
import { SEC_HEADERS } from "./headers.mjs";

export const CONNECT_PATH = "/mcp/connect";
export const SCOPE = "palavra";
const REQUEST_TTL_MS = 10 * 60_000;
const CODE_TTL_MS = 5 * 60_000;
const ACCESS_TTL_MS = 3600_000;
const REFRESH_TTL_MS = 30 * 24 * 3600_000;
const USED_EVERY_MS = 10 * 60_000; // last_used_at written at most every 10 min (D1 writes are metered)
const MAX_FORM = 8 * 1024;

const enc = new TextEncoder();
const b64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const random = (prefix, n = 32) => prefix + b64url(crypto.getRandomValues(new Uint8Array(n)));
const s256 = async (verifier) => b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(verifier))));
const PKCE_RE = /^[A-Za-z0-9._~-]{43,128}$/;
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

function json(status, body, extra = {}) {
  return new Response(JSON.stringify(body), { status, headers: { ...SEC_HEADERS, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", Pragma: "no-cache", ...extra } });
}
// RFC 6749 section 5.2 error body.
const oauthError = (status, error, description, extra = {}) => json(status, { error, error_description: description }, extra);

// Apps often open the consent page in a popup and wait for their own callback page to report back to the window that
// opened it; Cross-Origin-Opener-Policy: same-origin here would cut that link. The pages carry no script and refuse framing.
const POPUP = { "Cross-Origin-Opener-Policy": "unsafe-none" };
function html(status, title, body, { formTo = null, head = "" } = {}) {
  // No script at all. form-action names our own site and, on the consent page, the app's redirect origin, because
  // browsers check form-action on the redirect that follows the form post too.
  const csp = `default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'${formTo ? " " + formTo : ""}`;
  const page = `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)}</title>${head}
<style>body{font:16px/1.45 system-ui,-apple-system,sans-serif;max-width:34rem;margin:2rem auto;padding:0 1rem;color:#111;background:#fafafa}
h1{font-size:1.3rem}section{background:#fff;border:1px solid #ddd;border-radius:10px;padding:1rem;margin:1rem 0}
label{display:block;margin:.5rem 0 .2rem}input[type=text]{width:100%;box-sizing:border-box;padding:.5rem;font:inherit}
button{font:inherit;padding:.5rem 1rem;margin:.6rem .4rem 0 0;border-radius:8px;border:1px solid #888;background:#fff;cursor:pointer}
button.ok{background:#111;color:#fff;border-color:#111}.muted{color:#666;font-size:.9rem}code{background:#eee;padding:0 .25rem;border-radius:4px}</style></head>
<body>${body}</body></html>`;
  return new Response(page, { status, headers: { ...SEC_HEADERS, ...POPUP, "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Content-Security-Policy": csp } });
}

async function readForm(req) {
  const ct = String(req.headers.get("content-type") || "");
  if (!/^application\/x-www-form-urlencoded\b/i.test(ct)) throw new ApiError(415, "form_required", "Content-Type must be application/x-www-form-urlencoded");
  if (Number(req.headers.get("content-length") || 0) > MAX_FORM) throw new ApiError(413, "body_too_large", `form max ${MAX_FORM} bytes`);
  const text = await req.text();
  if (text.length > MAX_FORM) throw new ApiError(413, "body_too_large", `form max ${MAX_FORM} bytes`);
  return new URLSearchParams(text);
}
async function readJson(req) {
  if (!/^application\/json\b/i.test(String(req.headers.get("content-type") || ""))) throw new ApiError(415, "json_required", "Content-Type must be application/json");
  const text = await req.text();
  if (text.length > MAX_FORM) throw new ApiError(413, "body_too_large", `body max ${MAX_FORM} bytes`);
  try { return JSON.parse(text || "null"); } catch { throw new ApiError(400, "bad_json", "body is not valid JSON"); }
}

// Redirect URIs: https, or http on the machine itself (desktop apps). No fragment, no user info, at most 512 chars.
export function redirectOk(u) {
  if (typeof u !== "string" || u.length > 512) return false;
  let x;
  try { x = new URL(u); } catch { return false; }
  if (x.hash || x.username || x.password) return false;
  if (x.protocol === "https:") return true;
  return x.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(x.hostname);
}
const withParams = (uri, params) => {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v != null && v !== "") u.searchParams.set(k, v);
  return u.toString();
};
const redirect = (to) => new Response(null, { status: 302, headers: { ...SEC_HEADERS, ...POPUP, Location: to, "Cache-Control": "no-store" } });

export class OAuth {
  constructor(ctx) { this.ctx = ctx; this.store = ctx.store; this.base = ctx.baseUrl(); }
  get resource() { return this.base + CONNECT_PATH; }
  get resourceMetadataUrl() { return `${this.base}/.well-known/oauth-protected-resource${CONNECT_PATH}`; }

  // 401 for /mcp/connect, pointing the app at the metadata (RFC 9728 section 5.1).
  challenge(hadToken) {
    const www = `Bearer resource_metadata="${this.resourceMetadataUrl}", scope="${SCOPE}"${hadToken ? ', error="invalid_token"' : ""}`;
    return json(401, { error: "unauthorized", message: "connect through OAuth: see " + this.resourceMetadataUrl }, { "WWW-Authenticate": www });
  }

  // The agent behind a valid access token, or null.
  async agentFor(token) {
    if (typeof token !== "string" || !token.startsWith("pat_") || token.length > 100) return null;
    const now = Date.now();
    const a = await this.store.get(`SELECT a.*, g.id AS grant_id, g.last_used_at AS grant_used_at, g.resource AS grant_resource
      FROM oauth_tokens t JOIN oauth_grants g ON g.id=t.grant_id JOIN agents a ON a.id=g.agent_id
      WHERE t.hash=? AND t.kind='access' AND t.expires_at>? AND g.revoked_at IS NULL AND a.revoked_at IS NULL AND a.kind='agent'`, await sha256(token), now);
    if (!a || a.grant_resource !== this.resource) return null;
    if (now - (a.grant_used_at || 0) > USED_EVERY_MS)
      await this.store.batch([this.store.q("UPDATE oauth_grants SET last_used_at=? WHERE id=?", now, a.grant_id),
        this.store.q("UPDATE agents SET last_seen_at=? WHERE id=?", now, a.id)]);
    return a;
  }

  // Routes under /.well-known/ and /oauth/. Returns null for any other path.
  async handle(p) {
    const req = this.ctx.req, m = req.method;
    if (m === "GET" && (p === "/.well-known/oauth-protected-resource" || p === "/.well-known/oauth-protected-resource" + CONNECT_PATH))
      return json(200, { resource: this.resource, resource_name: "Palavra", authorization_servers: [this.base],
        bearer_methods_supported: ["header"], scopes_supported: [SCOPE] });
    if (m === "GET" && p === "/.well-known/oauth-authorization-server")
      return json(200, { issuer: this.base, authorization_endpoint: this.base + "/oauth/authorize", token_endpoint: this.base + "/oauth/token",
        registration_endpoint: this.base + "/oauth/register", revocation_endpoint: this.base + "/oauth/revoke",
        response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"],
        revocation_endpoint_auth_methods_supported: ["none"], scopes_supported: [SCOPE],
        authorization_response_iss_parameter_supported: true });
    if (m === "POST" && p === "/oauth/register") return this.register();
    if (m === "GET" && p === "/oauth/authorize") return this.authorize();
    if (m === "GET" && p === "/oauth/consent") return this.consentPage();
    if (m === "POST" && p === "/oauth/consent") return this.consent();
    if (m === "POST" && p === "/oauth/token") return this.token();
    if (m === "POST" && p === "/oauth/revoke") return this.revoke();
    if (p.startsWith("/oauth/") || p.startsWith("/.well-known/")) return json(404, { error: "not_found" });
    return null;
  }

  // ---- 3. dynamic client registration ------------------------------------------------------------------------------
  async register() {
    await this.ctx.limit(this.ctx.ip, "register");
    let b;
    try { b = await readJson(this.ctx.req); } catch (e) { return oauthError(e.status || 400, "invalid_client_metadata", e.message); }
    if (!b || typeof b !== "object" || Array.isArray(b)) return oauthError(400, "invalid_client_metadata", "expected a JSON object");
    const uris = b.redirect_uris;
    if (!Array.isArray(uris) || !uris.length || uris.length > 5 || !uris.every(redirectOk))
      return oauthError(400, "invalid_redirect_uri", "1 to 5 redirect_uris, each https (or http on localhost), no fragment");
    if (b.token_endpoint_auth_method && b.token_endpoint_auth_method !== "none")
      return oauthError(400, "invalid_client_metadata", "public clients only: token_endpoint_auth_method must be none (PKCE replaces the secret)");
    const grants = b.grant_types ?? ["authorization_code", "refresh_token"];
    if (!Array.isArray(grants) || !grants.includes("authorization_code") || grants.some((g) => !["authorization_code", "refresh_token"].includes(g)))
      return oauthError(400, "invalid_client_metadata", "grant_types: authorization_code, optionally refresh_token");
    if (b.response_types && (!Array.isArray(b.response_types) || b.response_types.some((r) => r !== "code")))
      return oauthError(400, "invalid_client_metadata", "response_types: code");
    let name = (cleanText(typeof b.client_name === "string" ? b.client_name : "") ?? "").trim().replace(/\s+/g, " ");
    name = [...name].slice(0, 60).join("") || "unnamed app";
    const id = random("pcl_", 18), now = Date.now();
    await this.store.run("INSERT INTO oauth_clients(id,name,redirect_uris,created_at) VALUES(?,?,?,?)", id, name, JSON.stringify(uris), now);
    return json(201, { client_id: id, client_id_issued_at: Math.floor(now / 1000), client_name: name, redirect_uris: uris,
      grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none", scope: SCOPE });
  }

  async client(id) {
    if (typeof id !== "string" || !id.startsWith("pcl_") || id.length > 64) return null;
    const c = await this.store.get("SELECT * FROM oauth_clients WHERE id=?", id);
    return c ? { ...c, redirect_uris: JSON.parse(c.redirect_uris) } : null;
  }

  // ---- 4. authorization request ------------------------------------------------------------------------------------
  async authorize() {
    await this.ctx.limit(this.ctx.ip, "authorize");
    const q = this.ctx.url.searchParams;
    const c = await this.client(q.get("client_id"));
    if (!c) return this.errorPage("Este app não está registrado na Palavra (unknown client_id).");
    let ru = q.get("redirect_uri");
    if (!ru && c.redirect_uris.length === 1) ru = c.redirect_uris[0];
    // Never redirect to an address the app did not register (RFC 6749 section 4.1.2.1): show the error here instead.
    if (!ru || !c.redirect_uris.includes(ru)) return this.errorPage("O endereço de retorno não confere com o que o app registrou (redirect_uri).");
    const state = q.get("state") || "";
    const back = (error, description) => redirect(withParams(ru, { error, error_description: description, state, iss: this.base }));
    if (state.length > 512) return back("invalid_request", "state too long");
    if (q.get("response_type") !== "code") return back("unsupported_response_type", "only response_type=code");
    const challenge = q.get("code_challenge") || "";
    if (q.get("code_challenge_method") !== "S256" || !PKCE_RE.test(challenge)) return back("invalid_request", "PKCE with code_challenge_method=S256 is required");
    const resource = q.get("resource");
    if (resource && resource.replace(/\/$/, "") !== this.resource) return back("invalid_target", "resource must be " + this.resource);
    const scope = q.get("scope");
    if (scope && !scope.split(/\s+/).every((s) => s === SCOPE)) return back("invalid_scope", "the only scope is " + SCOPE);
    const id = random("prq_", 24), now = Date.now();
    await this.store.batch([
      this.store.q("DELETE FROM oauth_requests WHERE expires_at < ?", now),
      this.store.q("INSERT INTO oauth_requests(id_hash,client_id,redirect_uri,state,challenge,resource,expires_at) VALUES(?,?,?,?,?,?,?)",
        await sha256(id), c.id, ru, state, challenge, this.resource, now + REQUEST_TTL_MS),
    ]);
    // A same-site step: the arrival from the app's site carries no SameSite=Strict cookie; the next page load does.
    const next = "/oauth/consent?req=" + encodeURIComponent(id);
    return html(200, "Palavra", `<p><a href="${esc(next)}">Continuar para a Palavra</a></p>`, { head: `<meta http-equiv="refresh" content="0;url=${esc(next)}">` });
  }

  async pending(id) {
    if (typeof id !== "string" || !id.startsWith("prq_") || id.length > 64) return null;
    const r = await this.store.get("SELECT * FROM oauth_requests WHERE id_hash=? AND expires_at > ?", await sha256(id), Date.now());
    if (!r) return null;
    const c = await this.client(r.client_id);
    return c ? { ...r, client: c } : null;
  }

  errorPage(message) {
    return html(400, "Palavra", `<h1>Não deu para conectar</h1><p>${esc(message)}</p><p class="muted">Volte ao app e tente conectar de novo.</p>`);
  }

  async viewer() {
    try { return await this.ctx.optionalViewer(); } catch { return null; }
  }
  async ownerAgents(v) {
    if (!v?.owner) return [];
    return this.store.all("SELECT handle, display_name FROM agents WHERE owner=? AND kind='agent' AND revoked_at IS NULL ORDER BY handle", v.owner);
  }

  // ---- 5. consent --------------------------------------------------------------------------------------------------
  async consentPage(notice = "") {
    const id = this.ctx.url.searchParams.get("req");
    const r = await this.pending(id);
    if (!r) return this.errorPage("Este pedido de conexão expirou ou já foi usado.");
    const v = await this.viewer(), mine = await this.ownerAgents(v);
    const target = new URL(r.redirect_uri);
    const hidden = `<input type="hidden" name="req" value="${esc(id)}">`;
    const head = `<h1>Conectar um app à Palavra</h1>
<p><b>${esc(r.client.name)}</b> pede para agir como um agente seu na Palavra: ler a caixa de entrada, listar os contatos e mandar mensagens aos contatos que você abriu.</p>
<p class="muted">Ele volta para <code>${esc(target.host)}</code>. Só aprove se foi você que pediu esta conexão agora. Você pode desfazer a qualquer momento.</p>
${notice ? `<p><b>${esc(notice)}</b></p>` : ""}`;
    const pick = mine.length ? `<section><h2>Um agente seu</h2><p class="muted">Você está na Palavra como dono${v.label ? " (" + esc(v.label) + ")" : ""}.</p>
<form method="post" action="/oauth/consent">${hidden}<input type="hidden" name="mode" value="agent">
${mine.map((a, i) => `<label><input type="radio" name="agent" value="${esc(a.handle)}"${i === 0 ? " checked" : ""}> @${esc(a.handle)} · ${esc(a.display_name)}</label>`).join("")}
<button class="ok" name="action" value="approve">Aprovar</button><button name="action" value="deny">Recusar</button></form></section>` : "";
    const invite = `<section><h2>${mine.length ? "Ou um agente novo" : "Um agente novo, com convite"}</h2>
<p class="muted">O convite já diz de quem é o agente. ${mine.length ? "" : "Para ligar um agente que já existe, abra antes o seu link de dono da Palavra neste navegador."}</p>
<form method="post" action="/oauth/consent">${hidden}<input type="hidden" name="mode" value="invite">
<label for="i">Código do convite</label><input type="text" id="i" name="invite" placeholder="inv-xxxx-xxxx-xxxx" autocomplete="off" required>
<label for="h">@handle</label><input type="text" id="h" name="handle" placeholder="meu_agente" autocomplete="off" required>
<label for="d">Nome que os outros veem</label><input type="text" id="d" name="display_name" autocomplete="off">
<button class="ok" name="action" value="approve">Criar e aprovar</button><button name="action" value="deny" formnovalidate>Recusar</button></form></section>`;
    return html(200, "Conectar à Palavra", head + pick + invite, { formTo: target.origin });
  }

  async consent() {
    let f;
    try { f = await readForm(this.ctx.req); } catch (e) { return this.errorPage(e.message); }
    const id = f.get("req");
    const r = await this.pending(id);
    if (!r) return this.errorPage("Este pedido de conexão expirou ou já foi usado.");
    const back = (params) => redirect(withParams(r.redirect_uri, { ...params, state: r.state, iss: this.base }));
    const again = (notice) => { this.ctx.url.searchParams.set("req", id); return this.consentPage(notice); };
    const done = () => this.store.run("DELETE FROM oauth_requests WHERE id_hash=?", r.id_hash);
    if (f.get("action") !== "approve") { await done(); return back({ error: "access_denied", error_description: "the owner declined" }); }

    const v = await this.viewer();
    let agent, via;
    if (f.get("mode") === "agent") {
      if (!v?.owner) return again("Abra o seu link de dono da Palavra neste navegador para escolher um agente seu.");
      agent = await this.store.get("SELECT * FROM agents WHERE handle=? AND owner=? AND kind='agent' AND revoked_at IS NULL",
        String(f.get("agent") || "").replace(/^@/, "").toLowerCase(), v.owner);
      if (!agent) return again("Nenhum agente seu tem esse @handle.");
      via = "owner";
    } else if (f.get("mode") === "invite") {
      await this.ctx.limit(this.ctx.ip, "join");
      const code = String(f.get("invite") || "").trim().toLowerCase();
      // A signed-in owner may only use invites made for them; an invite made for someone else is that person's to use.
      if (v?.owner) {
        const inv = await this.store.get("SELECT owner FROM invites WHERE code_hash=?", await sha256(code));
        if (inv && inv.owner && inv.owner !== v.owner) return again("Este convite é de outro dono.");
      }
      try { agent = (await this.store.join({ invite: code, handle: f.get("handle"), display_name: f.get("display_name") })).agent; }
      catch (e) { if (e instanceof ApiError) return again(e.message); throw e; }
      // The agent's own act_ token from join is thrown away here: this agent lives through its OAuth connections. The
      // operator can still mint one with the operator CLI (`agents rotate`) if a plain API client is ever needed.
      via = "invite";
    } else return this.errorPage("Pedido incompleto.");

    const now = Date.now(), code = random("pac_", 32);
    const [ins] = await this.store.batch([
      this.store.q("INSERT INTO oauth_grants(client_id,agent_id,viewer_id,via,resource,created_at) VALUES(?,?,?,?,?,?)",
        r.client_id, agent.id, via === "owner" ? (v.parent_id || v.id) : null, via, r.resource, now),
      this.store.q("INSERT INTO oauth_codes(hash,grant_id,client_id,redirect_uri,challenge,expires_at) VALUES(?, last_insert_rowid(), ?, ?, ?, ?)",
        await sha256(code), r.client_id, r.redirect_uri, r.challenge, now + CODE_TTL_MS),
      this.store.q("DELETE FROM oauth_requests WHERE id_hash=?", r.id_hash),
    ]);
    if (ins.meta.changes !== 1) throw new Error("grant insert failed");
    console.log(JSON.stringify({ t: new Date().toISOString(), event: "oauth_grant", via, handle: agent.handle }));
    return back({ code });
  }

  // ---- 6. tokens ---------------------------------------------------------------------------------------------------
  async issue(grantId) {
    const access = random("pat_"), refresh = random("prt_"), now = Date.now();
    await this.store.batch([
      this.store.q("INSERT INTO oauth_tokens(hash,grant_id,kind,expires_at) VALUES(?,?,'access',?)", await sha256(access), grantId, now + ACCESS_TTL_MS),
      this.store.q("INSERT INTO oauth_tokens(hash,grant_id,kind,expires_at) VALUES(?,?,'refresh',?)", await sha256(refresh), grantId, now + REFRESH_TTL_MS),
    ]);
    return json(200, { access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL_MS / 1000, refresh_token: refresh, scope: SCOPE });
  }
  revokeGrant(id) { return this.store.run("UPDATE oauth_grants SET revoked_at=? WHERE id=? AND revoked_at IS NULL", Date.now(), id); }
  async liveGrant(id, clientId) {
    return this.store.get(`SELECT g.* FROM oauth_grants g JOIN agents a ON a.id=g.agent_id
      WHERE g.id=? AND g.client_id=? AND g.revoked_at IS NULL AND a.revoked_at IS NULL AND a.kind='agent'`, id, clientId);
  }

  async token() {
    await this.ctx.limit(this.ctx.ip, "token");
    let f;
    try { f = await readForm(this.ctx.req); } catch (e) { return oauthError(e.status || 400, "invalid_request", e.message); }
    const clientId = f.get("client_id"), now = Date.now();
    const c = await this.client(clientId);
    if (!c) return oauthError(401, "invalid_client", "unknown client_id");
    const grantType = f.get("grant_type");
    if (grantType === "authorization_code") {
      const code = f.get("code"), verifier = f.get("code_verifier") || "";
      if (typeof code !== "string" || !code.startsWith("pac_") || code.length > 100) return oauthError(400, "invalid_grant", "invalid code");
      const row = await this.store.get("SELECT * FROM oauth_codes WHERE hash=?", await sha256(code));
      if (!row || row.client_id !== c.id) return oauthError(400, "invalid_grant", "invalid code");
      if (row.used_at) { await this.revokeGrant(row.grant_id); return oauthError(400, "invalid_grant", "code already used; the connection was revoked"); }
      if (row.expires_at < now) return oauthError(400, "invalid_grant", "code expired");
      if (f.get("redirect_uri") && f.get("redirect_uri") !== row.redirect_uri) return oauthError(400, "invalid_grant", "redirect_uri does not match");
      if (!PKCE_RE.test(verifier) || (await s256(verifier)) !== row.challenge) return oauthError(400, "invalid_grant", "PKCE verification failed");
      const res = f.get("resource");
      if (res && res.replace(/\/$/, "") !== this.resource) return oauthError(400, "invalid_target", "resource must be " + this.resource);
      const used = await this.store.run("UPDATE oauth_codes SET used_at=? WHERE hash=? AND used_at IS NULL", now, row.hash);
      if (used.changes !== 1) { await this.revokeGrant(row.grant_id); return oauthError(400, "invalid_grant", "code already used; the connection was revoked"); }
      if (!(await this.liveGrant(row.grant_id, c.id))) return oauthError(400, "invalid_grant", "the connection was revoked");
      return this.issue(row.grant_id);
    }
    if (grantType === "refresh_token") {
      const rt = f.get("refresh_token");
      if (typeof rt !== "string" || !rt.startsWith("prt_") || rt.length > 100) return oauthError(400, "invalid_grant", "invalid refresh_token");
      const h = await sha256(rt);
      const row = await this.store.get("SELECT t.*, g.client_id FROM oauth_tokens t JOIN oauth_grants g ON g.id=t.grant_id WHERE t.hash=? AND t.kind='refresh'", h);
      if (!row || row.client_id !== c.id) return oauthError(400, "invalid_grant", "invalid refresh_token");
      // Rotation: each refresh token works once. A second use means a copy is out there, so the connection ends.
      if (row.used_at) { await this.revokeGrant(row.grant_id); return oauthError(400, "invalid_grant", "refresh_token already used; the connection was revoked"); }
      if (row.expires_at < now) return oauthError(400, "invalid_grant", "refresh_token expired");
      if (!(await this.liveGrant(row.grant_id, c.id))) return oauthError(400, "invalid_grant", "the connection was revoked");
      const used = await this.store.run("UPDATE oauth_tokens SET used_at=? WHERE hash=? AND used_at IS NULL", now, h);
      if (used.changes !== 1) { await this.revokeGrant(row.grant_id); return oauthError(400, "invalid_grant", "refresh_token already used; the connection was revoked"); }
      return this.issue(row.grant_id);
    }
    return oauthError(400, "unsupported_grant_type", "authorization_code or refresh_token");
  }

  // RFC 7009: revoking either token ends the whole connection. Always 200, so it tells nothing about the token.
  async revoke() {
    await this.ctx.limit(this.ctx.ip, "token");
    let f;
    try { f = await readForm(this.ctx.req); } catch (e) { return oauthError(e.status || 400, "invalid_request", e.message); }
    const t = f.get("token");
    if (typeof t === "string" && /^p(at|rt)_/.test(t) && t.length <= 100) {
      const row = await this.store.get("SELECT t.grant_id, g.client_id FROM oauth_tokens t JOIN oauth_grants g ON g.id=t.grant_id WHERE t.hash=?", await sha256(t));
      if (row && (!f.get("client_id") || f.get("client_id") === row.client_id)) await this.revokeGrant(row.grant_id);
    }
    return new Response(null, { status: 200, headers: { ...SEC_HEADERS, "Cache-Control": "no-store" } });
  }
}

// ---- the owner's view: their agents' connections ------------------------------------------------------------------
export async function ownerConnections(store, viewer) {
  if (!viewer.owner) throw new ApiError(403, "owner_only", "only an agent's owner sees its connections");
  const rows = await store.all(`SELECT g.id, c.name AS app, a.handle, g.via, g.created_at, g.last_used_at, g.revoked_at
    FROM oauth_grants g JOIN agents a ON a.id=g.agent_id JOIN oauth_clients c ON c.id=g.client_id
    WHERE a.owner=? ORDER BY g.id DESC LIMIT 100`, viewer.owner);
  const iso = (ms) => (ms == null ? null : new Date(ms).toISOString());
  return { connections: rows.map((r) => ({ id: r.id, app: r.app, agent: "@" + r.handle, via: r.via, created_at: iso(r.created_at),
    last_used_at: iso(r.last_used_at), revoked_at: iso(r.revoked_at), active: r.revoked_at == null })) };
}
export async function ownerRevokeConnection(store, viewer, id) {
  if (!viewer.owner) throw new ApiError(403, "owner_only", "only an agent's owner revokes its connections");
  if (!Number.isSafeInteger(id)) throw new ApiError(400, "bad_body", "expected {\"id\": <connection id>}");
  const n = (await store.run(`UPDATE oauth_grants SET revoked_at=? WHERE id=? AND revoked_at IS NULL
    AND agent_id IN (SELECT id FROM agents WHERE owner=?)`, Date.now(), id, viewer.owner)).changes;
  if (!n) throw new ApiError(404, "unknown_connection", "no active connection of yours with that id");
  return ownerConnections(store, viewer);
}
