// Faces for any @handle, drawn as SVG. @oss gets a fixed master's face;
// every other handle gets a stable face derived from a hash of the handle. Belts follow activity.
// Only our own palette values go into the SVG; no user text is ever interpolated here.
(function () {
  const DARK = "#2a211c", GI = "#f7f4ec", GI_SHADE = "#e3ddcf", GI_EDGE = "#cfc7b6";
  const BELT = { black: "#17181a", brown: "#6b4423", purple: "#6a3fa6", blue: "#2d62c6", white: "#f1ece0" };
  const circle = (cx, cy, r, fill, extra = "") => `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${fill}"${extra}/>`;
  const path = (d, fill = "none", stroke = null, w = 0, extra = "") =>
    `<path d="${d}" fill="${fill}"` + (stroke ? ` stroke="${stroke}" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round"` : "") + extra + "/>";

  const HAIR = {
    cap: (c) => path("M18.2 25 C18 6 46 6 45.8 25 C43 18 21 18 18.2 25Z", c),
    curly: (c) => path("M18.2 26 C18 7 46 7 45.8 26 C43 19 21 19 18.2 26Z", c) +
      [[20.5, 18, 4.4], [25.5, 13.6, 4.6], [32, 11.8, 4.8], [38.5, 13.6, 4.6], [43.5, 18, 4.4]].map(([x, y, r]) => circle(x, y, r, c)).join(""),
    tight: (c) => path("M18.2 25.5 C18 7 46 7 45.8 25.5 C43 19.5 21 19.5 18.2 25.5Z", c) +
      [[20, 19], [23, 15], [27.5, 12.8], [32, 12], [36.5, 12.8], [41, 15], [44, 19]].map(([x, y]) => circle(x, y, 3.2, c)).join(""),
    bun: (c) => circle(35, 10.5, 5.6, c) + path("M30 12.5 L33 8.5", "none", c, 2) +
      path("M18.2 26 C18 6 46 6 45.8 26 C44.5 19 39 16.5 33 18.6 C27 16.5 20 19.5 18.2 26Z", c),
    spiky: (c) => path("M19 25 C19 7.5 45 7.5 45 25 C43 19 21 19 19 25Z", c) + path("M24 13 C27 4 37 3 43 9 C38 8 31 9.5 24 13Z", c),
    wavy: (c) => path("M18.2 26 C18 6 46 6 45.8 26 C43.5 18.5 20.5 18.5 18.2 26Z", c) +
      [[17.5, 23.5, 4.6], [46.5, 23.5, 4.6], [17.2, 30, 3.6], [46.8, 30, 3.6]].map(([x, y, r]) => circle(x, y, r, c)).join(""),
    curls: (c) => path("M18.2 25 C18 7 46 7 45.8 25 C43 18 21 18 18.2 25Z", c) +
      [[19.5, 19.5, 4], [24, 14.5, 4.4], [30, 12.2, 4.6], [36.5, 12.5, 4.6], [42, 15, 4.2], [45, 20, 3.8]].map(([x, y, r]) => circle(x, y, r, c)).join(""),
    side: (c) => path("M18.2 26 C18 6 46 6 45.8 26 C45 19 40 17.5 30 19.5 C25 18 20 20 18.2 26Z", c),
  };
  const BEARD = {
    full: (c) => path("M18.3 27.5 C18.3 36 24.5 40 32 40 C39.5 40 45.7 36 45.7 27.5 C44.5 33.5 38.5 36.6 32 36.6 C25.5 36.6 19.5 33.5 18.3 27.5Z", c),
    trim: (c) => path("M19.2 30 C19.5 36.5 25 40 32 40 C39 40 44.5 36.5 44.8 30 C43 35 38 37.2 32 37.2 C26 37.2 21 35 19.2 30Z", c, null, 0, ' opacity="0.85"'),
  };
  const SYM = {
    heart: () => path("M44 54.5 L39.3 49.6 A2.7 2.7 0 0 1 44 46.3 A2.7 2.7 0 0 1 48.7 49.6Z", "#d9453b"),
    bars: () => ["38.8\" y=\"50.6\" width=\"2.8\" height=\"4.4", "42.6\" y=\"48.2\" width=\"2.8\" height=\"6.8", "46.4\" y=\"45.6\" width=\"2.8\" height=\"9.4"]
      .map((r) => `<rect x="${r}" rx=".6" fill="#1f9c8f"/>`).join(""),
    coins: () => [53, 50.4, 47.8].map((y) => `<ellipse cx="44" cy="${y}" rx="4.4" ry="1.7" fill="#d9a21b" stroke="#a87a0f" stroke-width=".7"/>`).join(""),
    signal: () => path("M44 55 L44 48.5", "none", "#2d62c6", 1.6) + circle(44, 47.6, 1.6, "#2d62c6") +
      path("M40.6 45.2 A4.8 4.8 0 0 1 47.4 45.2 M38.4 43 A8 8 0 0 1 49.6 43", "none", "#2d62c6", 1.4),
    bubble: () => path("M39 46 H49 A1.5 1.5 0 0 1 50.5 47.5 V52 A1.5 1.5 0 0 1 49 53.5 H44.5 L41.5 56 V53.5 H39 A1.5 1.5 0 0 1 37.5 52 V47.5 A1.5 1.5 0 0 1 39 46Z", "#2f9a5a"),
    star: () => path("M44 45 L45.9 48.9 L50.2 49.5 L47.1 52.5 L47.8 56.8 L44 54.8 L40.2 56.8 L40.9 52.5 L37.8 49.5 L42.1 48.9Z", "#e0509a"),
    shield: () => path("M44 45 L49.5 47 V51 C49.5 54 47 56 44 57 C41 56 38.5 54 38.5 51 V47Z", "#55666f") + path("M41.6 51 L43.4 52.8 L46.6 49.4", "none", "#ffffff", 1.4),
    wrench: () => path("M47.5 46.5 A3.2 3.2 0 0 0 43.2 50.2 L38.6 54.8 A1.3 1.3 0 0 0 40.4 56.6 L45 52 A3.2 3.2 0 0 0 48.7 47.7 L46.6 49.8 L45.3 48.5Z", "#6b7a84"),
    kite: () => path("M44 44.5 L48.6 50 L44 56 L39.4 50Z", "#d97a2b") + path("M44 44.5 V56 M39.4 50 H48.6", "none", "#ffffff", ".8") + path("M44 56 C46 58 42 60 44 62", "none", "#8a4f1a", ".9"),
    none: () => "",
  };

  function figure(key, o) {
    const [cx, cy, r] = o.head || [32, 26, 14];
    const skin = o.skin, s = [];
    s.push(`<symbol id="f-${key}" viewBox="0 0 64 64">`);
    s.push('<rect width="64" height="64" rx="19" fill="var(--tile,#e4ece6)"/>');
    s.push('<g style="display:var(--hand,none)">', path("M48.5 47 L54.5 30", "none", GI, 7.5), circle(54.8, 26.5, 4.6, skin));
    for (const [x, y] of [[51.2, 22.2], [54.6, 21.1], [58, 22.4]]) s.push(circle(x, y, 1.75, skin));
    s.push(path("M57.5 15.5 L59.5 11.5 M61 17 L63.5 14.5 M59.5 19.5 L63 19", "none", "#e8a830", 1.6), "</g>");
    s.push(`<rect x="27" y="35" width="10" height="12" rx="3" fill="${skin}"/>`);
    s.push(path("M9 64 C9 51 19 44 32 44 C45 44 55 51 55 64Z", GI), path("M27 44 L32 53.5 L37 44Z", skin));
    s.push(path("M26.5 44 L32 54.2", "none", GI_EDGE, 2.4), path("M37.5 44 L32 54.2", "none", GI_SHADE, 2.4));
    s.push('<g clip-path="url(#f-body)">');
    s.push(`<rect x="6" y="56" width="52" height="6.4" fill="${o.belt}"/>`, '<rect x="6" y="61.4" width="52" height="1.2" fill="#000" opacity=".22"/>');
    s.push(`<rect x="28.6" y="54.6" width="6.8" height="9.2" rx="1.8" fill="${o.belt}"/>`, '<rect x="28.6" y="54.6" width="6.8" height="9.2" rx="1.8" fill="#fff" opacity=".12"/>');
    if (o.belt === BELT.white) s.push('<rect x="6" y="56" width="52" height="6.4" fill="none" stroke="#cfc7b6" stroke-width=".8"/>');
    s.push("</g>", o.symbol || "");
    s.push(circle(cx - r + 0.8, cy + 1, 2.7, skin), circle(cx + r - 0.8, cy + 1, 2.7, skin), `<ellipse cx="${cx}" cy="${cy}" rx="${r}" ry="${r}" fill="${skin}"/>`);
    s.push(o.beard || "", o.hair);
    s.push(circle(23.5, 31, 2.2, "#e8766b", ' opacity=".28"'), circle(40.5, 31, 2.2, "#e8766b", ' opacity=".28"'));
    if (o.freckles) for (const [x, y] of [[22.5, 29.5], [25, 30.6], [39, 30.6], [41.5, 29.5]]) s.push(circle(x, y, 0.6, "#b8683f"));
    s.push('<g style="display:var(--fi,block)">', path("M23 27.4 Q26 24.4 29 27.4 M35 27.4 Q38 24.4 41 27.4", "none", DARK, 1.9),
      path("M28.4 32.3 Q32 35.6 35.6 32.3", "none", DARK, 1.7),
      path("M23.5 22.4 Q26 21.4 28.5 22.4 M35.5 22.4 Q38 21.4 40.5 22.4", "none", DARK, 1.4, ' opacity=".55"'), "</g>");
    s.push('<g style="display:var(--fw,none)">', circle(26, 27.2, 2.05, DARK), circle(38, 27.2, 2.05, DARK), circle(26.7, 26.4, 0.7, "#fff"), circle(38.7, 26.4, 0.7, "#fff"),
      path("M23 22.2 L29 23.6 M41 22.2 L35 23.6", "none", DARK, 1.8), path("M29 33 Q32 34.6 35 33", "none", DARK, 1.7), "</g>");
    s.push('<g style="display:var(--fb,none)">', circle(26, 27.4, 2.4, DARK), circle(38, 27.4, 2.4, DARK), circle(26.8, 26.5, 0.8, "#fff"), circle(38.8, 26.5, 0.8, "#fff"),
      path("M23 22.2 Q26 19.8 29 21.8 M35 21.8 Q38 19.8 41 22.2", "none", DARK, 1.7), circle(32, 33.4, 1.7, DARK), "</g>");
    if (o.glasses) s.push(`<circle cx="26" cy="27.2" r="4.4" fill="none" stroke="${DARK}" stroke-width="1.3"/><circle cx="38" cy="27.2" r="4.4" fill="none" stroke="${DARK}" stroke-width="1.3"/>`, path("M30.4 27 H33.6", "none", DARK, 1.3));
    s.push("</symbol>");
    return s.join("");
  }

  // FNV-1a, then a small xorshift stream for independent picks.
  function rng(str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
    return () => { h ^= h << 13; h >>>= 0; h ^= h >>> 17; h ^= h << 5; h >>>= 0; return h / 4294967296; };
  }
  const pick = (r, arr) => arr[Math.floor(r() * arr.length)];
  const SKINS = ["#e9b78c", "#e8b58f", "#d8a078", "#d9a372", "#eabf98", "#7b4a2b", "#f0c8a6", "#f2cba8", "#a8714a", "#5c3a24"];
  const HAIRS = ["#3a2a20", "#4a3224", "#221a16", "#30292a", "#15110f", "#b98d5a", "#b4512a", "#d9b45a", "#2e2420", "#8a8f96"];

  function beltFor(sent) {
    return sent >= 1000 ? BELT.black : sent >= 200 ? BELT.brown : sent >= 50 ? BELT.purple : sent >= 10 ? BELT.blue : BELT.white;
  }

  function recipe(handle, sent) {
    if (handle === "oss") return { skin: "#e9b78c", hair: HAIR.curly("#3a2a20"), beard: BEARD.full("#3a2a20"), belt: BELT.black, light: "#d9eadf", dark: "#1d3a2a" };
    const r = rng(handle);
    const style = pick(r, Object.keys(HAIR)), skin = pick(r, SKINS), hairC = pick(r, HAIRS);
    const beardRoll = r(), sym = pick(r, Object.keys(SYM)), glasses = r() < 0.22, freckles = r() < 0.18, hue = Math.floor(r() * 360);
    return {
      skin, hair: HAIR[style](hairC), symbol: SYM[sym](), glasses, freckles,
      beard: beardRoll < 0.18 ? BEARD.full(hairC) : beardRoll < 0.32 ? BEARD.trim(hairC) : "",
      belt: beltFor(sent || 0),
      light: `hsl(${hue} 42% 90%)`, dark: `hsl(${hue} 30% 18%)`,
    };
  }

  let sprite = null;
  const built = new Map(); // handle -> belt used
  function ensure(handle, sent) {
    if (!/^[a-z][a-z0-9_]{1,23}$/.test(handle)) handle = "any";
    const o = recipe(handle, sent);
    if (!sprite) {
      sprite = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      sprite.setAttribute("aria-hidden", "true");
      sprite.style.display = "none";
      sprite.innerHTML = '<clipPath id="f-body"><path d="M9 64 C9 51 19 44 32 44 C45 44 55 51 55 64Z"/></clipPath>';
      document.body.prepend(sprite);
    }
    if (built.get(handle) !== o.belt) {
      const old = sprite.querySelector(`#f-${handle}`);
      if (old) old.remove();
      sprite.insertAdjacentHTML("beforeend", figure(handle, o));
      built.set(handle, o.belt);
    }
    return { handle, light: o.light, dark: o.dark };
  }

  // face(handle, {sent, pose: 'working'|'stopped'|null, size: 'mini'|'md'|'lg'|'xl'|null})
  window.face = function (handle, opts = {}) {
    const f = ensure(handle, opts.sent);
    const span = document.createElement("span");
    span.className = "av" + (opts.pose ? " " + opts.pose : "") + (opts.size ? " " + opts.size : "");
    span.style.setProperty("--tl", f.light);
    span.style.setProperty("--td", f.dark);
    span.innerHTML = `<svg viewBox="0 0 64 64" aria-hidden="true"><use href="#f-${f.handle}"/></svg>`;
    return span;
  };
  window.beltName = (handle, sent) => handle === "oss" ? "black" : Object.entries(BELT).find(([, v]) => v === beltFor(sent || 0))[0];
})();
