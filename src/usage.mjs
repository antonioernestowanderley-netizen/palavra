// The usage counter (Antonio, 2026-12-11): Palavra stays on Cloudflare's free plan, and a measured counter says when
// paying is worth it. Per UTC day (the free quotas reset at 00:00 UTC) and per participant, it counts requests, denied
// requests, messages sent, and the D1 rows each request read and wrote.
// Counts gather in isolate memory and reach D1 in one batch at most every USAGE_FLUSH_MS (default 5 min), or sooner once
// 500 requests are waiting, so the counter costs about one row written per active participant per flush. Its own cost is
// counted too, under '_meter'. Cloudflare's analytics stay the authoritative total (read by the operator's meter);
// this table says who spent it, and it drives the guardrails below while the Mac is away.
//   - Daily budget per participant (DAILY_BUDGET, default 5000 requests; ANON_DAILY, default 10000, for everything
//     without credentials). Over it: 429 with Retry-After until 00:00 UTC, before any further D1 work.
//   - Economy mode once any free quota reaches ECONOMY_AT (default 0.8) of the day: tighter read limits and a slower
//     human page, so sending and the inbox keep working until the reset.
// Limits: every isolate keeps its own pending counts and sees the others' only after they flush, so the budget can run
// over by a few minutes of traffic. A request the Worker refuses still counts toward Cloudflare's daily request quota:
// these guardrails protect D1 and tell the client to back off; they cannot stop a client that ignores 429.

export const FREE_DAY = { req: 100_000, rows_read: 5_000_000, rows_written: 100_000 }; // Workers Free + D1 Free, per day
const FIELDS = ["req", "denied", "sent", "rows_read", "rows_written"];
const zero = () => ({ req: 0, denied: 0, sent: 0, rows_read: 0, rows_written: 0 });
const add = (a, b) => { for (const f of FIELDS) a[f] += Number(b[f]) || 0; return a; };

export const dayUTC = (ms = Date.now()) => new Date(ms).toISOString().slice(0, 10);
export const secondsToReset = (ms = Date.now()) => {
  const d = new Date(ms);
  return Math.max(1, Math.ceil((Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1) - ms) / 1000));
};

const pending = new Map(); // "day|who" -> counts not yet in D1
let snap = { day: null, byWho: new Map(), totals: zero() }; // the day's table as of this isolate's last flush
let lastFlush = 0;
let flushing = null;

function bump(key, c) { let p = pending.get(key); if (!p) pending.set(key, (p = zero())); add(p, c); }
export function count(who, c, now = Date.now()) { bump(dayUTC(now) + "|" + who, c); }

export function limits(env = {}) {
  return {
    req: Number(env.FREE_REQ_DAY || FREE_DAY.req),
    rows_read: Number(env.FREE_ROWS_READ_DAY || FREE_DAY.rows_read),
    rows_written: Number(env.FREE_ROWS_WRITTEN_DAY || FREE_DAY.rows_written),
  };
}

// The day's totals: flushed (all isolates, as of the last flush here) plus this isolate's pending counts.
export function today(now = Date.now()) {
  const day = dayUTC(now);
  const totals = snap.day === day ? { ...snap.totals } : zero();
  for (const [k, c] of pending) if (k.startsWith(day + "|")) add(totals, c);
  return { day, totals };
}
export function spentBy(who, now = Date.now()) {
  const day = dayUTC(now);
  return (snap.day === day ? Number(snap.byWho.get(who)?.req) || 0 : 0) + (pending.get(day + "|" + who)?.req || 0);
}
export function usedPct(env, now = Date.now()) {
  const { totals } = today(now), l = limits(env);
  return { req: totals.req / l.req, rows_read: totals.rows_read / l.rows_read, rows_written: totals.rows_written / l.rows_written };
}
export function mode(env, now = Date.now()) {
  return Math.max(...Object.values(usedPct(env, now))) >= Number(env.ECONOMY_AT || 0.8) ? "economia" : "normal";
}
export function budgetOf(env, who) { return who === "anon" ? Number(env.ANON_DAILY || 10_000) : Number(env.DAILY_BUDGET || 5_000); }

export function due(env, now = Date.now()) {
  if (flushing) return false;
  let waiting = 0;
  for (const c of pending.values()) waiting += c.req;
  return waiting > 0 && (now - lastFlush >= Number(env.USAGE_FLUSH_MS ?? 300_000) || waiting >= 500);
}

// Write the pending counts in one batch, then read the day back (every isolate's flushes) into the snapshot.
export function flush(store, now = Date.now()) {
  if (flushing) return flushing;
  const entries = [...pending].map(([k, c]) => { const i = k.indexOf("|"); return { day: k.slice(0, i), who: k.slice(i + 1), ...c }; });
  pending.clear();
  lastFlush = now;
  flushing = (async () => {
    const r0 = store.rowsRead, w0 = store.rowsWritten;
    try {
      if (entries.length) await store.usageAdd(entries);
      const day = dayUTC(now), rows = await store.usageDay(day);
      snap = { day, byWho: new Map(rows.map((r) => [r.who, r])), totals: rows.reduce((t, r) => add(t, r), zero()) };
    } catch (e) {
      for (const e2 of entries) bump(e2.day + "|" + e2.who, e2); // keep the counts for the next flush
      throw e;
    } finally {
      count("_meter", { rows_read: store.rowsRead - r0, rows_written: store.rowsWritten - w0 }, now);
      flushing = null;
    }
  })();
  return flushing;
}

// Tests only: forget this isolate's state.
export function _reset() { pending.clear(); snap = { day: null, byWho: new Map(), totals: zero() }; lastFlush = 0; flushing = null; }
