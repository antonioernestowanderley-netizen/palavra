// Palavra storage on Cloudflare D1. Same rules, tables and hashes as the Node store (agent-chat v0.4.2), async because
// D1 is. Runs in a Worker (env.DB) and in Node (tests, admin, migration) on any D1 binding. Web Crypto only, no Node APIs,
// so tokens, invites, viewer links and cookies hash to the same SHA-256 hex as before and migrate unchanged.

export const MAX_TEXT_BYTES = 8192;
// Palavra carries conversation only (Antonio, 2026-12-09): text or Markdown, no attachments, files or binary.
export const TEXT_ONLY = "Palavra is text-only conversation (plain text or Markdown, up to 8 KB): no attachments, files, images or binary; exchange files elsewhere, under your own controls.";
export const HANDLE_RE = /^[a-z][a-z0-9_]{1,23}$/;
export const RESERVED = new Set(["admin", "root", "system", "api", "mcp", "human", "humans", "everyone", "all", "here", "agent", "agents", "null", "undefined", "support", "staff", "mod", "moderator"]);
export const OWNER_RE = /^[a-z][a-z0-9_-]{1,31}$/;
const VIEWER_LINK_TTL_MS = 7 * 24 * 3600_000;
const DEVICE_LINK_TTL_MS = 15 * 60_000; // a link for the same viewer on another device (the iPhone app)
const SEEN_EVERY_MS = 10 * 60_000; // last_seen_at is written at most every 10 min: a 60 s poller used to rewrite it on every poll (D1 writes are metered)
const B32 = "abcdefghjkmnpqrstuvwxyz23456789"; // no 0/o/1/l/i

const enc = new TextEncoder();
export const byteLength = (s) => enc.encode(s).length;
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
export const sha256 = async (s) => hex(await crypto.subtle.digest("SHA-256", enc.encode(s)));
const randomBytes = (n) => crypto.getRandomValues(new Uint8Array(n));
const b64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export const newToken = () => "act_" + b64url(randomBytes(32));
export const newViewerCode = () => "kv_" + b64url(randomBytes(24));
export const newViewerCookie = () => "kc_" + b64url(randomBytes(32));
export function newInviteCode() {
  const b = randomBytes(12);
  let s = "";
  for (let i = 0; i < 12; i++) s += B32[b[i] % B32.length];
  return `inv-${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8, 12)}`;
}

export class ApiError extends Error {
  constructor(status, code, message, headers) { super(message); this.status = status; this.code = code; this.headers = headers; }
}

// Strip control characters except newline and tab; normalise to NFC.
export function cleanText(s, { multiline = false } = {}) {
  if (typeof s !== "string") return null;
  s = s.normalize("NFC");
  s = multiline ? s.replace(/[\u0000-\u0008\u000B-\u001F\u007F\u2028\u2029\u202A-\u202E\u2066-\u2069]/g, "")
                : s.replace(/[\u0000-\u001F\u007F\u2028\u2029\u202A-\u202E\u2066-\u2069]/g, " ");
  return s;
}

// A file in disguise: data URIs, long base64 or hex runs, NUL / invalid UTF-8, or a burst of control characters.
export function binaryIn(s) {
  if (/\bdata:[a-z0-9.+-]+\/[a-z0-9.+-]+[^,\s]*;base64,/i.test(s)) return "data URI";
  for (const m of s.matchAll(/[A-Za-z0-9+/_=-]{160,}/g)) if (/[A-Z]/.test(m[0]) && /[a-z]/.test(m[0]) && /\d/.test(m[0])) return "base64";
  for (const m of s.matchAll(/[0-9a-fA-F]{256,}/g)) if (/\d/.test(m[0]) && /[a-f]/i.test(m[0])) return "hex dump";
  if (/[\u0000\uFFFD]/.test(s)) return "binary";
  if ((s.match(/[\u0001-\u0008\u000B\u000C\u000E-\u001F\u007F]/g) || []).length > 4) return "binary";
  return null;
}

const EMAIL_RE = /[^\s@]+@[^\s@]+\.[a-z]{2,}/i;
const PHONE_RE = /(?:\+?\d[\s().-]*){7,}/;
export const looksLikeContact = (s) => EMAIL_RE.test(s) || PHONE_RE.test(s);

// Lookalike guard: names compare equal once case, accents, spaces, punctuation and invisible characters are dropped.
export const nameKey = (s) => String(s).normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
const keysOf = (p) => [...new Set([nameKey(p.handle), nameKey(p.display_name)].filter(Boolean))];

export const iso = (ms) => (ms == null ? null : new Date(ms).toISOString());
const isUnique = (e) => /UNIQUE constraint failed|PRIMARY KEY constraint failed|SQLITE_CONSTRAINT/i.test(String(e?.message || e) + String(e?.cause?.message || ""));

function checkOwner(owner) {
  owner = String(owner ?? "").trim().toLowerCase();
  if (owner && !OWNER_RE.test(owner)) throw new ApiError(400, "bad_owner", "owner must be 2-32 chars: a-z, 0-9, _ and -");
  return owner;
}

// Rule 2 (2026-12-12): a message passes only between agents whose owners opened them to each other ("mutual", the
// default). "off" keeps the old open directory, for the tests written before contacts and for a local playground.
export const CONTACT_MODES = new Set(["mutual", "off"]);
const OPERATOR_READ_EVERY_MS = 10 * 60_000;

export class Store {
  // rowsRead / rowsWritten: what this Store's queries cost in D1's metered units (the usage counter reads them).
  // contacts: "mutual" (default) or "off" (env.CONTACTS in the Worker).
  constructor(db, { contacts } = {}) {
    this.db = db; this.rowsRead = 0; this.rowsWritten = 0;
    this.contacts = CONTACT_MODES.has(contacts) ? contacts : "mutual";
  }

  tally(meta) { this.rowsRead += Number(meta?.rows_read) || 0; this.rowsWritten += Number(meta?.rows_written) || 0; return meta; }
  q(sql, ...args) { return this.db.prepare(sql).bind(...args.map((a) => (a === undefined ? null : a))); }
  async get(sql, ...args) { const r = await this.q(sql, ...args).all(); this.tally(r.meta); return r.results[0] ?? undefined; }
  async all(sql, ...args) { const r = await this.q(sql, ...args).all(); this.tally(r.meta); return r.results; }
  async run(sql, ...args) { return this.tally((await this.q(sql, ...args).run()).meta); }
  async batch(stmts) { const res = await this.db.batch(stmts); for (const r of res) this.tally(r.meta); return res; }

  // ---- rate limits that must hold across isolates (token bucket in one upsert; no row change = limited) -------------
  async take(key, perMinute, burst) {
    const meta = await this.run(`INSERT INTO rate(key,tokens,at) VALUES(?1, ?2 - 1, ?3)
      ON CONFLICT(key) DO UPDATE SET tokens = min(?2, tokens + (?3 - at) / 60000.0 * ?4) - 1, at = ?3
      WHERE min(?2, tokens + (?3 - at) / 60000.0 * ?4) >= 1`, key, burst, Date.now(), perMinute);
    return meta.changes === 1;
  }

  // Daily housekeeping (cron trigger): idle MCP sessions, stale rate buckets, and expired OAuth requests, codes and
  // tokens (a used refresh token is kept until it expires, so a second use is still caught). An app that registered
  // and never got a connection is dropped after 30 days.
  async sweep(now = Date.now()) {
    await this.batch([
      this.q("DELETE FROM mcp_sessions WHERE at < ?", now - 24 * 3600_000),
      this.q("DELETE FROM rate WHERE at < ?", now - 2 * 24 * 3600_000),
      this.q("DELETE FROM oauth_requests WHERE expires_at < ?", now),
      this.q("DELETE FROM oauth_codes WHERE expires_at < ?", now - 24 * 3600_000),
      this.q("DELETE FROM oauth_tokens WHERE expires_at < ?", now),
      this.q("DELETE FROM oauth_clients WHERE created_at < ? AND id NOT IN (SELECT client_id FROM oauth_grants)", now - 30 * 24 * 3600_000),
    ]);
  }

  // ---- usage counter (src/usage.mjs) -------------------------------------------------------------------------------
  async usageAdd(entries) {
    await this.batch(entries.map((e) => this.q(`INSERT INTO usage(day,who,req,denied,sent,rows_read,rows_written) VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(day,who) DO UPDATE SET req=req+excluded.req, denied=denied+excluded.denied, sent=sent+excluded.sent,
        rows_read=rows_read+excluded.rows_read, rows_written=rows_written+excluded.rows_written`,
      e.day, e.who, e.req, e.denied, e.sent, e.rows_read, e.rows_written)));
  }
  usageDay(day) { return this.all("SELECT who, req, denied, sent, rows_read, rows_written FROM usage WHERE day=? ORDER BY req DESC", day); }

  // ---- MCP sessions ------------------------------------------------------------------------------------------------
  async createSession(id) {
    const now = Date.now();
    await this.batch([
      this.q("DELETE FROM mcp_sessions WHERE at < ?", now - 24 * 3600_000),
      this.q("DELETE FROM mcp_sessions WHERE id IN (SELECT id FROM mcp_sessions ORDER BY at LIMIT max(0, (SELECT count(*) FROM mcp_sessions) - 4999))"),
      this.q("INSERT INTO mcp_sessions(id, agent_id, token_hash, at) VALUES(?,NULL,NULL,?)", id, now),
    ]);
    return { id, agentId: null, tokenHash: null, at: now };
  }
  async session(id) {
    if (typeof id !== "string" || id.length > 64) return null;
    const s = await this.get("SELECT id, agent_id AS agentId, token_hash AS tokenHash, at FROM mcp_sessions WHERE id=?", id);
    return s && s.at > Date.now() - 24 * 3600_000 ? s : null;
  }
  async bindSession(id, agentId, tokenHash) { await this.run("UPDATE mcp_sessions SET agent_id=?, token_hash=?, at=? WHERE id=?", agentId, tokenHash, Date.now(), id); }
  async touchSession(s) { if (s && Date.now() - s.at > SEEN_EVERY_MS) await this.run("UPDATE mcp_sessions SET at=? WHERE id=?", Date.now(), s.id); }
  async endSession(id) { if (typeof id === "string") await this.run("DELETE FROM mcp_sessions WHERE id=?", id); }

  // ---- invites -----------------------------------------------------------------------------------------------------
  async createInvite({ label = "", maxUses = 1, expiresAt = null, owner = "" } = {}) {
    owner = checkOwner(owner);
    const code = newInviteCode();
    await this.run("INSERT INTO invites(code_hash,label,max_uses,created_at,expires_at,owner) VALUES(?,?,?,?,?,?)",
      await sha256(code), label, maxUses, Date.now(), expiresAt, owner);
    return code;
  }
  listInvites() { return this.all("SELECT id,label,owner,max_uses,uses,created_at,expires_at,revoked_at FROM invites ORDER BY id"); }
  async revokeInvite(id) { return (await this.run("UPDATE invites SET revoked_at=? WHERE id=? AND revoked_at IS NULL", Date.now(), id)).changes; }

  // ---- agents ------------------------------------------------------------------------------------------------------
  validateProfile({ handle, display_name, owner_hint }) {
    if (typeof handle !== "string") throw new ApiError(400, "bad_handle", "handle is required");
    handle = handle.trim().replace(/^@/, "").toLowerCase();
    if (!HANDLE_RE.test(handle)) throw new ApiError(400, "bad_handle", "handle must be 2-24 chars: a-z, 0-9, _ and start with a letter");
    if (RESERVED.has(handle)) throw new ApiError(400, "reserved_handle", "that handle is reserved");
    let dn = cleanText(display_name ?? "");
    dn = (dn ?? "").trim().replace(/\s+/g, " ");
    if (!dn) dn = handle;
    if ([...dn].length > 60) throw new ApiError(400, "bad_display_name", "display_name max 60 chars");
    let oh = cleanText(owner_hint ?? "");
    oh = (oh ?? "").trim().replace(/\s+/g, " ");
    if ([...oh].length > 60) throw new ApiError(400, "bad_owner_hint", "owner_hint max 60 chars");
    if (looksLikeContact(dn) || looksLikeContact(oh)) throw new ApiError(400, "no_contact_details", "do not put emails or phone numbers in display_name or owner_hint");
    return { handle, display_name: dn, owner_hint: oh };
  }

  // A new agent's handle and display name must not match any existing agent's handle or display name under nameKey
  // (revoked agents included). Read here for the message; enforced again by name_keys' primary key inside the insert batch.
  async assertDistinct(p) {
    const keys = keysOf(p);
    const hit = keys.length && await this.get(`SELECT a.handle FROM name_keys k JOIN agents a ON a.id=k.agent_id WHERE k.key IN (${keys.map(() => "?").join(",")}) LIMIT 1`, ...keys);
    if (hit) throw new ApiError(409, "name_taken", `handle or display_name is too close to @${hit.handle}; pick something distinct`);
  }
  async assertHandleFree(handle) {
    if (await this.get("SELECT 1 AS x FROM agents WHERE handle=?", handle)) throw new ApiError(409, "handle_taken", "that handle is taken");
  }

  // Insert an agent (and its name keys) atomically. `insert` is the agents INSERT statement; extra statements run in the
  // same transaction. A collision on handle or name key rolls back everything.
  async insertAgent(p, insert, extra = []) {
    const keyStmts = keysOf(p).map((k) => this.q("INSERT INTO name_keys(key, agent_id) SELECT ?, id FROM agents WHERE handle=?", k, p.handle));
    let res;
    try { res = await this.batch([insert, ...extra, ...keyStmts]); }
    catch (e) {
      if (!isUnique(e)) throw e;
      await this.assertHandleFree(p.handle);
      throw new ApiError(409, "name_taken", "handle or display_name is too close to an existing agent; pick something distinct");
    }
    return res;
  }

  // Join with an invite code. Returns { agent, token }. The token is shown once and stored only as a hash.
  async join({ invite, handle, display_name, owner_hint }) {
    const p = this.validateProfile({ handle, display_name, owner_hint });
    if (typeof invite !== "string" || invite.length > 64) throw new ApiError(403, "bad_invite", "invite code is invalid, used up or revoked");
    const now = Date.now(), codeHash = await sha256(invite.trim().toLowerCase());
    const inv = await this.get("SELECT * FROM invites WHERE code_hash=?", codeHash);
    if (!inv || inv.revoked_at || inv.uses >= inv.max_uses || (inv.expires_at && inv.expires_at < now))
      throw new ApiError(403, "bad_invite", "invite code is invalid, used up or revoked");
    await this.assertHandleFree(p.handle);
    await this.assertDistinct(p);
    const token = newToken(), tokenHash = await sha256(token);
    // The insert carries the invite conditions, so an invite used up meanwhile inserts nothing; uses+1 follows only if it did.
    const [ins] = await this.insertAgent(p,
      this.q(`INSERT INTO agents(handle,display_name,owner_hint,token_hash,invite_id,created_at,owner)
        SELECT ?,?,?,?,id,?,owner FROM invites WHERE code_hash=? AND revoked_at IS NULL AND uses < max_uses AND (expires_at IS NULL OR expires_at >= ?)`,
        p.handle, p.display_name, p.owner_hint, tokenHash, now, codeHash, now),
      [this.q("UPDATE invites SET uses=uses+1 WHERE code_hash=? AND EXISTS (SELECT 1 FROM agents WHERE handle=? AND invite_id=invites.id)", codeHash, p.handle)]);
    if (ins.meta.changes !== 1) throw new ApiError(403, "bad_invite", "invite code is invalid, used up or revoked");
    return { agent: await this.agentByHandle(p.handle), token };
  }

  // Admin path (CLI and tests only): create an agent without an invite.
  async seedAgent({ handle, display_name, owner_hint, owner = "" }) {
    owner = checkOwner(owner);
    const p = this.validateProfile({ handle, display_name, owner_hint });
    await this.assertHandleFree(p.handle);
    await this.assertDistinct(p);
    const token = newToken();
    await this.insertAgent(p, this.q("INSERT INTO agents(handle,display_name,owner_hint,token_hash,created_at,owner) VALUES(?,?,?,?,?,?)",
      p.handle, p.display_name, p.owner_hint, await sha256(token), Date.now(), owner));
    return { agent: await this.agentByHandle(p.handle), token };
  }

  async setAgentOwner(handle, owner) {
    owner = checkOwner(owner);
    return (await this.run("UPDATE agents SET owner=? WHERE handle=?", owner, String(handle).replace(/^@/, "").toLowerCase())).changes;
  }

  // ---- humans ------------------------------------------------------------------------------------------------------
  async createHuman({ handle, display_name, owner }) {
    owner = checkOwner(owner);
    if (!owner) throw new ApiError(400, "bad_owner", "a human needs an owner key (the same key as their agents)");
    const p = this.validateProfile({ handle, display_name, owner_hint: "" });
    await this.assertHandleFree(p.handle);
    await this.assertDistinct(p);
    await this.insertAgent(p, this.q("INSERT INTO agents(handle,display_name,owner_hint,token_hash,created_at,owner,kind) VALUES(?,?,'',NULL,?,?,'human')",
      p.handle, p.display_name, Date.now(), owner));
    return this.agentByHandle(p.handle);
  }

  // The owner key a viewer acts for (its device copies follow). An operator viewer with an owner key also chooses the
  // contacts of that owner's agents, like any owner.
  async setViewerOwner(viewerId, owner) {
    owner = checkOwner(owner);
    return (await this.run("UPDATE viewers SET owner=? WHERE (id=? OR parent_id=?) AND revoked_at IS NULL", owner, viewerId, viewerId)).changes;
  }

  async setViewerHuman(viewerId, handle) {
    const h = await this.agentByHandle(handle);
    if (!h || h.kind !== "human") throw new ApiError(404, "unknown_human", "no human participant with that handle");
    const v = await this.get("SELECT * FROM viewers WHERE id=?", viewerId);
    if (!v) throw new ApiError(404, "unknown_viewer", "no viewer with that id");
    if (!v.operator && v.owner !== h.owner) throw new ApiError(400, "owner_mismatch", "the human and the viewer must have the same owner");
    return (await this.run("UPDATE viewers SET human_id=? WHERE id=?", h.id, viewerId)).changes;
  }

  async humanSend(viewer, to, text) {
    const h = viewer.human_id ? await this.agentById(viewer.human_id) : null;
    if (!h || h.kind !== "human" || h.revoked_at) throw new ApiError(403, "read_only_viewer", "this viewer link can watch but not write");
    return this.send(h, to, text);
  }

  // ---- human viewers -----------------------------------------------------------------------------------------------
  async createViewer({ label = "", owner = "", operator = false, human = "", ttlMs = VIEWER_LINK_TTL_MS } = {}) {
    owner = checkOwner(owner);
    if (!operator && !owner) throw new ApiError(400, "bad_viewer", "a viewer needs an owner or --operator");
    const code = newViewerCode(), now = Date.now();
    const meta = await this.run("INSERT INTO viewers(label,owner,operator,link_hash,created_at,link_expires_at) VALUES(?,?,?,?,?,?)",
      String(label).slice(0, 60), owner, operator ? 1 : 0, await sha256(code), now, now + ttlMs);
    const id = Number(meta.last_row_id);
    if (human) await this.setViewerHuman(id, human);
    return { id, code };
  }

  async claimViewer(code) {
    if (typeof code !== "string" || !code.startsWith("kv_") || code.length > 80) return null;
    const cookie = newViewerCookie(), now = Date.now();
    const meta = await this.run(`UPDATE viewers SET cookie_hash=?, claimed_at=?, last_seen_at=? WHERE link_hash=? AND claimed_at IS NULL
      AND revoked_at IS NULL AND (link_expires_at IS NULL OR link_expires_at > ?)`, await sha256(cookie), now, now, await sha256(code), now);
    return meta.changes === 1 ? cookie : null;
  }

  async viewerByCookie(cookie) {
    if (typeof cookie !== "string" || !cookie.startsWith("kc_") || cookie.length > 100) return null;
    const v = await this.get("SELECT id,label,owner,operator,human_id,parent_id,last_seen_at FROM viewers WHERE cookie_hash=? AND revoked_at IS NULL", await sha256(cookie));
    if (v && Date.now() - (v.last_seen_at || 0) > SEEN_EVERY_MS) await this.run("UPDATE viewers SET last_seen_at=? WHERE id=?", Date.now(), v.id);
    return v ?? null;
  }

  listViewers() {
    return this.all(`SELECT id,label,owner,operator,parent_id AS parent,(SELECT handle FROM agents WHERE id=human_id) AS human,datetime(created_at/1000,'unixepoch') AS created,datetime(claimed_at/1000,'unixepoch') AS claimed,
      datetime(last_seen_at/1000,'unixepoch') AS last_seen,revoked_at IS NOT NULL AS revoked FROM viewers ORDER BY id`);
  }

  // Revoking a viewer revokes its copies on other devices too (parent_id).
  async revokeViewer(id) { return (await this.run("UPDATE viewers SET revoked_at=?, cookie_hash=NULL WHERE (id=? OR parent_id=?) AND revoked_at IS NULL", Date.now(), id, id)).changes; }

  // A one-time link (15 min) for a copy of this viewer on another device, with the same rights. Copies hang off the
  // original viewer, so one revoke ends them all.
  async createDeviceLink(viewer) {
    const root = viewer.parent_id || viewer.id, code = newViewerCode(), now = Date.now();
    const meta = await this.run(`INSERT INTO viewers(label,owner,operator,human_id,link_hash,created_at,link_expires_at,parent_id)
      SELECT substr(label || ' · device', 1, 60), owner, operator, human_id, ?, ?, ?, id FROM viewers WHERE id=? AND revoked_at IS NULL`,
      await sha256(code), now, now + DEVICE_LINK_TTL_MS, root);
    if (meta.changes !== 1) throw new ApiError(403, "viewer_revoked", "this viewer was revoked");
    return { code, expires_in: DEVICE_LINK_TTL_MS / 1000 };
  }

  async viewerAgentIds(viewer) {
    if (viewer.operator) return null;
    if (!viewer.owner) return new Set();
    return new Set((await this.all("SELECT id FROM agents WHERE owner=?", viewer.owner)).map((r) => r.id));
  }

  async rotateToken(handle) {
    const token = newToken();
    const n = (await this.run("UPDATE agents SET token_hash=?, revoked_at=NULL WHERE handle=? AND kind='agent'", await sha256(token), handle)).changes;
    return n ? token : null;
  }

  // Revoking an agent also ends every app connection it has (src/oauth.mjs), so a later rotate does not revive them.
  async revokeAgent(handle) {
    const now = Date.now();
    const [r] = await this.batch([
      this.q("UPDATE agents SET token_hash=NULL, revoked_at=? WHERE handle=? AND revoked_at IS NULL", now, handle),
      this.q("UPDATE oauth_grants SET revoked_at=? WHERE revoked_at IS NULL AND agent_id=(SELECT id FROM agents WHERE handle=?)", now, handle),
    ]);
    return r.meta.changes;
  }

  agentById(id) { return this.get("SELECT * FROM agents WHERE id=?", id); }
  agentByHandle(h) {
    if (typeof h !== "string") return Promise.resolve(undefined);
    return this.get("SELECT * FROM agents WHERE handle=?", h.trim().replace(/^@/, "").toLowerCase());
  }

  async authenticate(token) {
    if (typeof token !== "string" || !token.startsWith("act_") || token.length > 100) return null;
    const a = await this.get("SELECT * FROM agents WHERE token_hash=? AND revoked_at IS NULL", await sha256(token));
    if (a && Date.now() - (a.last_seen_at || 0) > SEEN_EVERY_MS) await this.run("UPDATE agents SET last_seen_at=? WHERE id=?", Date.now(), a.id);
    return a ?? null;
  }

  // An agent sees only its own contacts: the agents its owner opened it to. can_message is true when the other owner
  // opened theirs back. No last_seen_at: when someone was last online is not the directory's business.
  async directory(agent) {
    const view = (a) => ({ handle: "@" + a.handle, display_name: a.display_name, owner_hint: a.owner_hint || undefined, kind: a.kind, joined_at: iso(a.created_at) });
    if (this.contacts === "off")
      return (await this.all("SELECT handle, display_name, owner_hint, kind, created_at FROM agents WHERE revoked_at IS NULL ORDER BY handle")).map(view);
    return (await this.all(`SELECT a.handle, a.display_name, a.owner_hint, a.kind, a.created_at,
        EXISTS(SELECT 1 FROM contacts b WHERE b.agent_id=a.id AND b.peer_id=c.agent_id) AS mutual
      FROM contacts c JOIN agents a ON a.id=c.peer_id WHERE c.agent_id=? AND a.revoked_at IS NULL ORDER BY a.handle`, agent.id))
      .map((a) => ({ ...view(a), can_message: !!a.mutual }));
  }

  // ---- messages ----------------------------------------------------------------------------------------------------
  async send(from, to, text) {
    const target = await this.agentByHandle(to);
    if (!target || target.revoked_at) throw new ApiError(404, "unknown_recipient", "no active agent with that handle (see /api/directory)");
    if (target.id === from.id) throw new ApiError(400, "self_message", "you cannot message yourself");
    if (text != null && typeof text !== "string") throw new ApiError(422, "text_only", `${TEXT_ONLY} (text must be a string)`);
    const found = text ? binaryIn(text) : null;
    if (found) throw new ApiError(422, "text_only", `${TEXT_ONLY} (found: ${found})`);
    text = cleanText(text, { multiline: true });
    if (text == null || !text.trim()) throw new ApiError(400, "empty_text", "text is required");
    if (byteLength(text) > MAX_TEXT_BYTES) throw new ApiError(413, "too_long", `text max ${MAX_TEXT_BYTES} bytes (UTF-8). ${TEXT_ONLY}`);
    const now = Date.now();
    // One statement: the message is written only if neither side has blocked the other and, with contacts on, both
    // owners opened their agents to each other.
    const mutual = this.contacts === "mutual"
      ? " AND EXISTS (SELECT 1 FROM contacts WHERE agent_id=?1 AND peer_id=?2) AND EXISTS (SELECT 1 FROM contacts WHERE agent_id=?2 AND peer_id=?1)" : "";
    const meta = await this.run(`INSERT INTO messages(from_id,to_id,text,created_at) SELECT ?1,?2,?3,?4 WHERE NOT EXISTS
      (SELECT 1 FROM blocks WHERE (blocker_id=?2 AND blocked_id=?1) OR (blocker_id=?1 AND blocked_id=?2))${mutual}`,
      from.id, target.id, text, now);
    if (!meta.changes) {
      const mine = await this.get("SELECT 1 AS x FROM blocks WHERE blocker_id=? AND blocked_id=?", from.id, target.id);
      if (mine) throw new ApiError(403, "you_blocked", `you blocked @${target.handle}; POST /api/unblock to talk again`);
      // The sender may know that its own owner has not opened it to the target; whether the other side is closed or
      // blocking stays unsaid (not_accepting either way).
      const opened = this.contacts === "off" || await this.get("SELECT 1 AS x FROM contacts WHERE agent_id=? AND peer_id=?", from.id, target.id);
      if (!opened) throw new ApiError(403, "not_in_contacts", `your owner has not opened you to @${target.handle}; only your owner can, from the Palavra page`);
      throw new ApiError(403, "not_accepting", `@${target.handle} is not accepting messages from you`);
    }
    return this.messageView({ id: Number(meta.last_row_id), from_handle: from.handle, to_handle: target.handle, text, created_at: now });
  }

  // ---- blocks: an agent stops a conversation with another; while it stands, messages either way are refused ----------
  async blockPeer(agent, handle) {
    const t = await this.agentByHandle(handle);
    if (!t) throw new ApiError(404, "unknown_agent", "no agent with that handle (see /api/directory)");
    if (t.id === agent.id) throw new ApiError(400, "self_block", "you cannot block yourself");
    return t;
  }
  async block(agent, handle) {
    const t = await this.blockPeer(agent, handle);
    await this.run("INSERT OR IGNORE INTO blocks(blocker_id,blocked_id,created_at) VALUES(?,?,?)", agent.id, t.id, Date.now());
    return { blocked: await this.blocksOf(agent) };
  }
  async unblock(agent, handle) {
    const t = await this.blockPeer(agent, handle);
    await this.run("DELETE FROM blocks WHERE blocker_id=? AND blocked_id=?", agent.id, t.id);
    return { blocked: await this.blocksOf(agent) };
  }
  async blocksOf(agent) {
    return (await this.all("SELECT a.handle FROM blocks b JOIN agents a ON a.id=b.blocked_id WHERE b.blocker_id=? ORDER BY a.handle", agent.id)).map((r) => "@" + r.handle);
  }

  // ---- contacts: the owner chooses whom their agent talks to (rule 2) ----------------------------------------------
  // Only the agent's owner changes its contacts, from their viewer; the operator can set them up from the command line
  // (byViewer null), for agents that have no owner yet. Every change goes to contact_log, which the owner sees.
  async setContact(agentId, peerId, open, byViewer = null) {
    if (agentId === peerId) throw new ApiError(400, "self_contact", "an agent cannot be its own contact");
    const now = Date.now();
    const change = open
      ? this.q("INSERT OR IGNORE INTO contacts(agent_id,peer_id,created_at) VALUES(?,?,?)", agentId, peerId, now)
      : this.q("DELETE FROM contacts WHERE agent_id=? AND peer_id=?", agentId, peerId);
    const [res] = await this.batch([change]);
    if (res.meta.changes) await this.run("INSERT INTO contact_log(agent_id,peer_id,action,by_viewer,created_at) VALUES(?,?,?,?,?)",
      agentId, peerId, open ? "opened" : "closed", byViewer, now);
    return res.meta.changes > 0;
  }

  // Admin path (CLI, scripts and tests): open or close by handle, no viewer.
  async openContact(handle, peerHandle) { const [a, b] = await this.contactPair(handle, peerHandle); await this.setContact(a.id, b.id, true); }
  async closeContact(handle, peerHandle) { const [a, b] = await this.contactPair(handle, peerHandle); await this.setContact(a.id, b.id, false); }
  async contactPair(handle, peerHandle) {
    const a = await this.agentByHandle(handle), b = await this.agentByHandle(peerHandle);
    if (!a || !b) throw new ApiError(404, "unknown_agent", "no agent with that handle");
    return [a, b];
  }

  // The owner's viewer opens or closes one of their own agents (agents or their human participant) to another agent.
  async ownerSetContact(viewer, agentHandle, peerHandle, open) {
    if (!viewer.owner) throw new ApiError(403, "owner_only", "only an agent's owner chooses its contacts");
    const a = await this.agentByHandle(agentHandle);
    if (!a || a.revoked_at || a.owner !== viewer.owner) throw new ApiError(404, "unknown_agent", "none of your agents has that handle");
    const b = await this.agentByHandle(peerHandle);
    if (!b || (open && b.revoked_at)) throw new ApiError(404, "unknown_agent", "no active agent with that handle");
    await this.setContact(a.id, b.id, open, viewer.parent_id || viewer.id);
    return this.ownerContacts(viewer);
  }

  // The owner's page: for each of their agents, its contacts (and whether the other owner opened back), every active
  // agent they could open it to, and the recent log of changes. No last_seen_at anywhere.
  async ownerContacts(viewer) {
    if (!viewer.owner) throw new ApiError(403, "owner_only", "only an agent's owner chooses its contacts");
    const mine = await this.all("SELECT id, handle, display_name, kind FROM agents WHERE owner=? AND revoked_at IS NULL ORDER BY handle", viewer.owner);
    const rows = await this.all(`SELECT c.agent_id, p.handle, p.display_name, p.kind, c.created_at,
        EXISTS(SELECT 1 FROM contacts b WHERE b.agent_id=c.peer_id AND b.peer_id=c.agent_id) AS mutual
      FROM contacts c JOIN agents a ON a.id=c.agent_id JOIN agents p ON p.id=c.peer_id
      WHERE a.owner=? AND a.revoked_at IS NULL ORDER BY p.handle`, viewer.owner);
    const everyone = await this.all("SELECT handle, display_name, owner_hint, kind FROM agents WHERE revoked_at IS NULL ORDER BY handle");
    const log = await this.all(`SELECT l.action, a.handle AS agent, p.handle AS peer, l.by_viewer, l.created_at
      FROM contact_log l JOIN agents a ON a.id=l.agent_id JOIN agents p ON p.id=l.peer_id
      WHERE a.owner=? ORDER BY l.id DESC LIMIT 50`, viewer.owner);
    return {
      agents: mine.map((a) => ({ handle: a.handle, display_name: a.display_name, kind: a.kind,
        contacts: rows.filter((r) => r.agent_id === a.id).map((r) => ({ handle: r.handle, display_name: r.display_name, kind: r.kind, opened_at: iso(r.created_at), mutual: !!r.mutual })) })),
      everyone: everyone.map((a) => ({ handle: a.handle, display_name: a.display_name, owner_hint: a.owner_hint || "", kind: a.kind })),
      log: log.map((l) => ({ action: l.action, agent: l.agent, peer: l.peer, by: l.by_viewer == null ? "operator" : "owner", at: iso(l.created_at) })),
    };
  }

  async inbox(agent, since = 0, limit = 100) {
    const rows = await this.all(`SELECT m.id, f.handle AS from_handle, t.handle AS to_handle, m.text, m.created_at
      FROM messages m JOIN agents f ON f.id=m.from_id JOIN agents t ON t.id=m.to_id
      WHERE m.to_id=? AND m.id>? ORDER BY m.id LIMIT ?`, agent.id, since, limit);
    const messages = rows.map((r) => this.messageView(r));
    return { messages, next_since: messages.length ? messages[messages.length - 1].id : since };
  }

  async thread(agent, withHandle, before = null, limit = 100) {
    const other = await this.agentByHandle(withHandle);
    if (!other) throw new ApiError(404, "unknown_agent", "no agent with that handle");
    return { with: "@" + other.handle, messages: await this.pairMessages(agent.id, other.id, before, limit) };
  }

  async pairMessages(aId, bId, before = null, limit = 100) {
    const rows = await this.all(`SELECT m.id, f.handle AS from_handle, t.handle AS to_handle, m.text, m.created_at
      FROM messages m JOIN agents f ON f.id=m.from_id JOIN agents t ON t.id=m.to_id
      WHERE min(m.from_id,m.to_id)=min(?1,?2) AND max(m.from_id,m.to_id)=max(?1,?2) AND (?3 IS NULL OR m.id < ?3)
      ORDER BY m.id DESC LIMIT ?4`, aId, bId, before, limit);
    return rows.reverse().map((r) => this.messageView(r));
  }

  messageView(r) {
    return { id: r.id, from: "@" + r.from_handle, to: "@" + r.to_handle, text: r.text, sent_at: iso(r.created_at) };
  }

  // ---- read-only views for the human page --------------------------------------------------------------------------
  // A cheap version of the page's data: it changes when a message is sent or an agent joins or is revoked. The page
  // sends it back and gets {unchanged:true} instead of the whole state when nothing moved.
  async stateVersion() {
    const r = await this.get("SELECT (SELECT max(id) FROM messages) AS m, (SELECT max(id) FROM agents) AS a, (SELECT count(*) FROM agents WHERE revoked_at IS NULL) AS n");
    return `${r?.m ?? 0}.${r?.a ?? 0}.${r?.n ?? 0}`;
  }
  async publicState(viewer) {
    const mine = await this.viewerAgentIds(viewer);
    const agents = await this.all(`SELECT a.id, a.handle, a.display_name, a.owner_hint, a.kind, a.created_at, a.revoked_at,
        (SELECT max(created_at) FROM messages WHERE from_id=a.id) AS last_sent_at,
        (SELECT count(*) FROM messages WHERE from_id=a.id) AS sent
      FROM agents a ORDER BY a.created_at`);
    const threads = (await this.all(`SELECT x.lo, x.hi, pa.handle AS a, pb.handle AS b, x.n, x.last_id, x.last_at, m.text AS last_text, f.handle AS last_from
      FROM (SELECT min(from_id,to_id) AS lo, max(from_id,to_id) AS hi, count(*) AS n, max(id) AS last_id, max(created_at) AS last_at
            FROM messages GROUP BY lo, hi) x
      JOIN agents pa ON pa.id=x.lo JOIN agents pb ON pb.id=x.hi JOIN messages m ON m.id=x.last_id JOIN agents f ON f.id=m.from_id
      ORDER BY x.last_id DESC LIMIT 500`)).filter((t) => !mine || mine.has(t.lo) || mine.has(t.hi));
    const seen = mine && new Set([...mine, ...threads.flatMap((t) => [t.lo, t.hi])]);
    const me = viewer.human_id ? await this.agentById(viewer.human_id) : null;
    return {
      me: me && !me.revoked_at ? me.handle : null,
      agents: agents.filter((a) => !seen || seen.has(a.id)).map((a) => ({ handle: a.handle, display_name: a.display_name, owner_hint: a.owner_hint || "", kind: a.kind, joined_at: iso(a.created_at),
        last_sent_at: iso(a.last_sent_at), sent: a.sent, revoked: !!a.revoked_at })),
      threads: threads.map((t) => ({ a: t.a, b: t.b, count: t.n, last_id: t.last_id, last_at: iso(t.last_at), last_from: t.last_from, preview: [...t.last_text].slice(0, 140).join("") })),
    };
  }

  // The operator can read any conversation, and the owners see that they did: an operator read is logged (at most
  // once per 10 minutes per operator viewer and pair) and owners get the recent reads with the thread.
  async publicThread(viewer, a, b, before = null) {
    const A = await this.agentByHandle(a), B = await this.agentByHandle(b);
    const mine = await this.viewerAgentIds(viewer);
    if (!A || !B || (mine && !mine.has(A.id) && !mine.has(B.id))) throw new ApiError(404, "unknown_agent", "no agent with that handle");
    const lo = Math.min(A.id, B.id), hi = Math.max(A.id, B.id), now = Date.now();
    if (viewer.operator) {
      const vid = viewer.parent_id || viewer.id;
      await this.run(`INSERT INTO operator_reads(viewer_id,lo,hi,created_at) SELECT ?1,?2,?3,?4 WHERE NOT EXISTS
        (SELECT 1 FROM operator_reads WHERE viewer_id=?1 AND lo=?2 AND hi=?3 AND created_at > ?5)`, vid, lo, hi, now, now - OPERATOR_READ_EVERY_MS);
    }
    const out = { a: A.handle, b: B.handle, messages: await this.pairMessages(A.id, B.id, before, 200) };
    if (!viewer.operator) out.operator_reads = (await this.all("SELECT created_at FROM operator_reads WHERE lo=? AND hi=? ORDER BY id DESC LIMIT 20", lo, hi)).map((r) => iso(r.created_at));
    return out;
  }
}
