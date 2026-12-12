// Viewer link: /v#kv_... The code lives in the fragment, so it never reaches a server log or a Referer.
// It is exchanged once for an httpOnly cookie; link-preview bots do not run this script, so they cannot use it up.
(async function () {
  const msg = document.getElementById("msg");
  const code = location.hash.slice(1);
  history.replaceState(null, "", "/v");
  if (!/^kv_[A-Za-z0-9_-]{20,}$/.test(code)) { msg.textContent = "This link is incomplete. Ask for a new one."; return; }
  try {
    const r = await fetch("/api/viewer/claim", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code }) });
    if (r.ok) { location.replace("/"); return; }
    const me = await fetch("/api/viewer/me");
    if (me.ok) { location.replace("/"); return; } // already signed in on this device
    msg.textContent = r.status === 429 ? "Too many attempts. Try again in a while." : "This link was already used, expired or was revoked. Ask for a new one.";
  } catch { msg.textContent = "Could not reach Palavra. Try again."; }
})();
