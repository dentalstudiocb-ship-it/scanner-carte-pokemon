/* grade-ui.js - schermata "Pre-grading" (stima del voto da foto).
   API: window.GradeUI = { mount(root), reset(), last, onLinkCard }
   Motore: window.CardGrade (grade.js). */
(function () {
"use strict";
if (window.GradeUI) return;

var SIDES = ["front", "back"];
var LAB = { front: "Fronte", back: "Retro" };
var SUBS = [["centering", "Centratura"], ["corners", "Angoli"], ["edges", "Bordi"], ["surface", "Superficie"]];
var CORNER = { TL: "in alto a sinistra", TR: "in alto a destra", BR: "in basso a destra", BL: "in basso a sinistra" };
var EDGE = { top: "in alto", right: "a destra", bottom: "in basso", left: "a sinistra" };
var MAX_SIDE = 3600, SVGNS = "http://www.w3.org/2000/svg";

var root = null, els = {}, linkHook = null;
var st = null; // { front:{token,status,result,msgs,thumb}, back:{...}, final, view, overlay, zoom }

var CSS = [
".gr-wrap{padding-bottom:80px}",
".gr-wrap canvas{max-width:100%}",
".gr-slots{display:grid;grid-template-columns:1fr 1fr;gap:10px}",
".gr-slot{min-width:0}",
".gr-drop{position:relative;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;width:100%;aspect-ratio:63/88;padding:8px;background:var(--panel2);border:2px dashed var(--line);border-radius:12px;color:var(--text);font:inherit;text-align:center;cursor:pointer;overflow:hidden}",
".gr-drop:focus-visible,.gr-hit:focus-visible,.gr-tog input:focus-visible{outline:2px solid var(--accent);outline-offset:2px}",
".gr-drop svg{width:34px;height:34px;color:var(--accent)}",
".gr-drop b{font-size:16px}",
".gr-drop.gr-has{border-style:solid;padding:0;background:#000}",
".gr-drop.gr-ok{border-color:var(--good)}.gr-drop.gr-warn{border-color:var(--accent)}.gr-drop.gr-block{border-color:var(--bad)}",
".gr-drop canvas{width:100%;height:100%;object-fit:contain;display:block}",
".gr-tag{position:absolute;left:6px;top:6px;background:rgba(0,0,0,.72);border-radius:8px;padding:2px 8px;font-size:12px;font-weight:700}",
".gr-busy{position:absolute;inset:0;background:rgba(0,0,0,.6);display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;font-size:13px;font-weight:600}",
".gr-busy .spin{width:28px;height:28px}",
".gr-msgs{margin-top:6px;display:flex;flex-direction:column;gap:5px}",
".gr-msg{font-size:12px;line-height:1.3;border-radius:8px;padding:6px 8px;border:1px solid var(--line);background:var(--panel2)}",
".gr-msg.gr-block{border-color:var(--bad);color:var(--bad)}",
".gr-msg.gr-warn{border-color:var(--accent);color:var(--accent)}",
".gr-msg.gr-ok{border-color:transparent;color:var(--good);background:none;padding:2px 0}",
".gr-redo{width:100%;margin-top:6px}",
".gr-redo[hidden],.gr-zoom[hidden],.gr-wrap [hidden]{display:none}",
".gr-file{position:absolute;width:1px;height:1px;min-height:0;padding:0;border:0;opacity:0;overflow:hidden;clip:rect(0 0 0 0);pointer-events:none}",
".gr-guide{list-style:none;margin:12px 0 0;padding:10px;display:grid;grid-template-columns:1fr 1fr;gap:7px 10px;background:var(--panel2);border-radius:10px;font-size:12px;color:var(--muted)}",
".gr-guide li{display:flex;gap:6px;align-items:center;min-width:0}",
".gr-guide svg{width:18px;height:18px;flex:none;color:var(--accent)}",
".gr-hero{display:flex;gap:14px;align-items:center}",
".gr-score{font-size:56px;font-weight:800;line-height:1;color:var(--accent);letter-spacing:-1px}",
".gr-psa{font-size:19px;font-weight:800;line-height:1.15}",
".gr-conf{display:inline-flex;align-items:center;gap:6px;margin-top:6px}",
".gr-dots{display:inline-flex;gap:3px}.gr-dots i{width:8px;height:8px;border-radius:50%;background:var(--line)}.gr-dots i.on{background:currentColor}",
".gr-one{margin-top:12px;border:1px solid var(--accent);border-radius:10px;padding:10px;font-size:13px}",
".gr-one .btn{margin-top:8px;width:100%}",
".gr-sub{display:grid;grid-template-columns:92px 1fr 40px;gap:8px;align-items:center;padding:8px;border-radius:10px;border:1px solid transparent}",
".gr-sub.gr-lim{background:var(--panel2);border-color:var(--line)}",
".gr-sub .gr-n{text-align:right;font-weight:800;font-size:16px}",
".gr-sub .gr-na{grid-column:2/4;font-size:12px;color:var(--muted)}",
".gr-bar{height:10px;border-radius:5px;background:var(--bg);overflow:hidden;border:1px solid var(--line)}",
".gr-bar>div{height:100%;border-radius:5px}",
".gr-limtag{grid-column:1/-1;font-size:11px;font-weight:700;color:var(--muted);margin-top:-2px}",
".gr-why{margin:0;padding:0;list-style:none;display:flex;flex-direction:column;gap:8px}",
".gr-why li{display:flex;gap:8px;align-items:flex-start;font-size:14px}",
".gr-why .pill{flex:none;margin-top:1px}",
".gr-seg{display:flex;background:var(--bg);border:1px solid var(--line);border-radius:10px;padding:3px;gap:3px;margin-bottom:10px}",
".gr-seg button{flex:1;border:0;background:none;color:var(--muted);padding:9px;border-radius:7px;font:inherit;font-weight:600;cursor:pointer;min-height:40px}",
".gr-seg button.on{background:var(--panel2);color:var(--text)}",
".gr-proof{position:relative;max-width:420px;margin:0 auto;border-radius:10px;overflow:hidden;background:#000;line-height:0}",
".gr-proof>canvas{width:100%;height:auto;display:block}",
".gr-proof>svg{position:absolute;inset:0;width:100%;height:100%}",
".gr-proof.gr-off>svg{display:none}",
".gr-hit{fill:transparent;cursor:pointer;pointer-events:all}",
".gr-lbl{font:700 44px system-ui,-apple-system,sans-serif;fill:#fff}",
".gr-tog{display:flex;align-items:center;gap:8px;margin:10px 0 0;min-height:42px;font-size:14px;color:var(--text);cursor:pointer}",
".gr-tog input{width:22px;height:22px;min-height:0;flex:none;accent-color:var(--accent);padding:0}",
".gr-zoom{display:flex;gap:10px;align-items:flex-start;margin-top:10px;background:var(--panel2);border:1px solid var(--line);border-radius:10px;padding:8px}",
".gr-zoom canvas{width:150px;height:150px;flex:none;border-radius:8px;background:#000}",
".gr-zoom .gr-zt{font-weight:700;font-size:14px}",
".gr-cap{font-size:13px;margin-top:10px}",
".gr-actions{display:flex;flex-direction:column;gap:10px}",
".gr-center{position:fixed;inset:0;z-index:1000;background:var(--bg);display:flex;flex-direction:column;padding:env(safe-area-inset-top) 0 env(safe-area-inset-bottom)}",
".gr-chead{display:flex;align-items:center;justify-content:space-between;padding:8px 12px;flex:none}",
".gr-cstage{flex:1;min-height:0;display:flex;align-items:center;justify-content:center;background:#000}",
".gr-cbox{position:relative;touch-action:none;line-height:0;user-select:none;-webkit-user-select:none}",
".gr-cbox>canvas{width:100%;height:100%;display:block}",
".gr-cbox>svg{position:absolute;inset:0;width:100%;height:100%;pointer-events:none}",
".gr-cpanel{flex:none;padding:8px 12px 10px;background:var(--panel);border-top:1px solid var(--line)}",
".gr-crow{display:flex;align-items:center;gap:8px}",
".gr-lwrap{flex:1;min-width:0;position:relative;line-height:0}",
".gr-loupe{width:100%;height:auto;border-radius:8px;background:#000;touch-action:none;display:block}",
".gr-cname{position:absolute;left:6px;top:6px;font-size:11px;font-weight:700;line-height:1.2;background:rgba(0,0,0,.6);padding:2px 6px;border-radius:6px}",
".gr-nud{flex:none;width:46px;min-height:56px;padding:0;font-size:18px}",
".gr-cread{display:flex;flex-wrap:wrap;gap:4px 14px;font-size:13px;margin:8px 0 4px}",
".gr-cnote{position:absolute;left:12px;right:12px;top:56px;background:var(--panel2);border:1px solid var(--accent);border-radius:10px;padding:8px 10px;font-size:13px;z-index:2}",
".gr-actions .btn{width:100%;min-height:48px}"
].join("\n");

var SV = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">';
var ICON = {
  cam: SV + '<path d="M4 8h3l2-3h6l2 3h3a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1z"/><circle cx="12" cy="13" r="3.5"/></svg>',
  card: SV + '<path d="M3 7V4h3M21 7V4h-3M3 17v3h3M21 17v3h-3"/><rect x="8" y="6" width="8" height="12" rx="1"/></svg>',
  dark: SV + '<rect x="3" y="3" width="18" height="18" rx="2" fill="currentColor" fill-opacity=".25"/><rect x="9" y="7" width="6" height="10" rx="1"/></svg>',
  flash: SV + '<path d="M13 3 6 13h5l-1 8 7-10h-5z"/><path d="M4 4l16 16"/></svg>',
  sun: SV + '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M2 12h2M20 12h2M5 5l1.5 1.5M17.5 17.5 19 19M5 19l1.5-1.5M17.5 6.5 19 5"/></svg>',
  sleeve: SV + '<path d="M6 9v11h12V9"/><rect x="9" y="3" width="6" height="9" rx="1"/></svg>',
  fill: SV + '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M9 9 6 6m0 3V6h3M15 15l3 3m0-3v3h-3"/></svg>'
};

/* ---------- helpers ---------- */
function h(tag, attrs) {
  var e = document.createElement(tag), i, k, c;
  if (attrs) for (k in attrs) {
    if (k === "text") e.textContent = attrs[k];
    else if (k === "html") e.innerHTML = attrs[k];
    else if (k.slice(0, 2) === "on") e.addEventListener(k.slice(2), attrs[k]);
    else if (attrs[k] != null && attrs[k] !== false) e.setAttribute(k, attrs[k]);
  }
  for (i = 2; i < arguments.length; i++) { c = arguments[i]; if (c != null) e.appendChild(typeof c === "string" ? document.createTextNode(c) : c); }
  return e;
}
function s(tag, attrs) {
  var e = document.createElementNS(SVGNS, tag), k;
  for (k in attrs) if (attrs[k] != null) e.setAttribute(k, attrs[k]);
  return e;
}
function num(v) { return (typeof v === "number" && isFinite(v)) ? v.toFixed(1).replace(".", ",") : "–"; }
function gradeTxt(v) { return (typeof v === "number" && isFinite(v)) ? String(Math.round(v * 2) / 2).replace(".", ",") : "?"; }
function col(v) { return v >= 9 ? "var(--good)" : v >= 7.5 ? "var(--accent)" : v >= 6 ? "#ff9f43" : "var(--bad)"; }
function colHex(v) { return v >= 9 ? "#3ecf8e" : v >= 7.5 ? "#ffcb05" : v >= 6 ? "#ff9f43" : "#ff6b6b"; }
function confLevel(c) { // -> 2 alta, 1 media, 0 bassa
  if (typeof c === "number") { if (c > 1) c /= 100; return c >= 0.7 ? 2 : c >= 0.4 ? 1 : 0; }
  c = String(c || "").toLowerCase();
  if (/^(high|alt)/.test(c)) return 2;
  if (/^(med|mid)/.test(c)) return 1;
  return 0;
}
function pct(pair) {
  if (!pair || pair.length < 2) return null;
  var a = +pair[0], b = +pair[1];
  if (!isFinite(a) || !isFinite(b)) return null;
  if (a + b <= 2.01) { a *= 100; b *= 100; }
  return [Math.round(a), Math.round(b)];
}
function freeCanvas(c) { if (c && c.getContext) { try { c.width = 0; c.height = 0; } catch (e) {} } }
function pause(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
function engine() { var g = window.CardGrade; return (g && typeof g.analyze === "function" && typeof g.combine === "function") ? g : null; }

/* Decodifica rispettando l'orientamento EXIF, lato lungo max 4000 px. */
async function decode(file) {
  var src = null, url = null;
  try {
    if (window.createImageBitmap) {
      try { src = await createImageBitmap(file, { imageOrientation: "from-image" }); } catch (e) { src = null; }
    }
    if (!src) {
      url = URL.createObjectURL(file);
      src = await new Promise(function (res, rej) {
        var im = new Image();
        im.onload = function () { res(im); };
        im.onerror = function () { rej(new Error("decode")); };
        im.src = url;
      });
    }
    var w = src.naturalWidth || src.width, ht = src.naturalHeight || src.height;
    if (!w || !ht) throw new Error("decode");
    var k = Math.min(1, MAX_SIDE / Math.max(w, ht));
    var c = document.createElement("canvas");
    c.width = Math.max(1, Math.round(w * k)); c.height = Math.max(1, Math.round(ht * k));
    var ctx = c.getContext("2d", { willReadFrequently: true });
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(src, 0, 0, c.width, c.height);
    return c;
  } finally {
    if (src && src.close) src.close();
    if (url) URL.revokeObjectURL(url);
  }
}
function thumbOf(c) {
  var k = Math.min(1, 520 / Math.max(c.width, c.height));
  var t = document.createElement("canvas");
  t.width = Math.max(1, Math.round(c.width * k)); t.height = Math.max(1, Math.round(c.height * k));
  t.getContext("2d").drawImage(c, 0, 0, t.width, t.height);
  return t;
}

/* ---------- build ---------- */
function injectCss() {
  if (document.getElementById("gr-style")) return;
  var el = document.createElement("style"); el.id = "gr-style"; el.textContent = CSS;
  document.head.appendChild(el);
}
function blankSide() { return { token: 0, status: "empty", result: null, msgs: [], thumb: null }; }
function blank() { return { front: blankSide(), back: blankSide(), final: null, view: "front", overlay: true, zoom: null }; }

function mount(el) {
  if (!el) throw new Error("GradeUI.mount: elemento mancante");
  injectCss();
  if (st) releaseAll();
  root = el; st = blank(); els = { slot: {} }; api.last = null;
  root.textContent = "";
  var wrap = h("div", { "class": "gr-wrap" });

  var top = h("div", { "class": "card" },
    h("h2", { text: "Pre-grading" }),
    h("p", { "class": "muted small", style: "margin:0 0 12px", text: "Fotografa la carta davanti e dietro: ti dico che voto potrebbe prendere (PSA e Beckett). Dopo ogni foto compare il tasto della centratura: le linee le mette l'app, e tu puoi spostarle a mano." }));
  var slots = h("div", { "class": "gr-slots" });
  SIDES.forEach(function (side) { slots.appendChild(buildSlot(side)); });
  top.appendChild(slots);
  var g = h("ul", { "class": "gr-guide", "aria-label": "Come fare la foto" });
  [["card", "Carta dritta e intera"], ["fill", "Riempi l'inquadratura"], ["dark", "Sfondo scuro e uniforme"], ["flash", "Niente flash"], ["sun", "Luce morbida, senza riflessi"], ["sleeve", "Senza bustina, se puoi"]]
    .forEach(function (it) { g.appendChild(h("li", { html: ICON[it[0]] }, h("span", { text: it[1] }))); });
  top.appendChild(g);
  wrap.appendChild(top);

  els.result = h("div", null);
  wrap.appendChild(els.result);
  root.appendChild(wrap);
  SIDES.forEach(renderSlot);
}
function buildSlot(side) {
  var o = {};
  o.input = h("input", { type: "file", accept: "image/*", "class": "gr-file", tabindex: "-1", "aria-hidden": "true",
    onchange: function () { var f = o.input.files && o.input.files[0]; o.input.value = ""; if (f) load(side, f); } });
  o.drop = h("button", { type: "button", "class": "gr-drop", onclick: function () { o.input.click(); } });
  o.msgs = h("div", { "class": "gr-msgs", "aria-live": "polite" });
  o.redo = h("button", { type: "button", "class": "btn small gr-redo", onclick: function () { o.input.click(); } });
  els.slot[side] = o;
  return h("div", { "class": "gr-slot" }, o.drop, o.input, o.msgs, o.redo);
}
function renderSlot(side) {
  var o = els.slot[side], d = st[side], low = LAB[side].toLowerCase();
  o.drop.className = "gr-drop";
  o.drop.textContent = "";
  o.msgs.textContent = "";
  o.redo.hidden = d.status === "empty" || d.status === "busy";
  o.redo.className = "btn small gr-redo";
  o.redo.textContent = "Rifai";
  o.redo.setAttribute("aria-label", "Rifai la foto del " + low);
  o.drop.disabled = d.status === "busy";
  if (d.status === "empty") {
    o.drop.setAttribute("aria-label", "Aggiungi la foto del " + low);
    o.drop.innerHTML = ICON.cam;
    o.drop.appendChild(h("b", { text: LAB[side] }));
    o.drop.appendChild(h("span", { "class": "small muted", text: "Tocca per fotografare o scegliere una foto" }));
    return;
  }
  o.drop.setAttribute("aria-label", "Foto del " + low + ", tocca per cambiarla");
  o.drop.classList.add("gr-has");
  if (d.thumb) o.drop.appendChild(d.thumb);
  o.drop.appendChild(h("span", { "class": "gr-tag", text: LAB[side] }));
  if (d.status === "busy") {
    o.drop.appendChild(h("span", { "class": "gr-busy" }, h("span", { "class": "spin" }), h("span", { text: d.thumb ? "Sto misurando…" : "Apro la foto…" })));
    return;
  }
  var worst = d.status === "bad" ? "block" : "ok";
  d.msgs.forEach(function (m) {
    var blk = m.severity === "block";
    if (blk) worst = "block"; else if (worst === "ok") worst = "warn";
    o.msgs.appendChild(h("div", { "class": "gr-msg gr-" + (blk ? "block" : "warn"), text: m.msg }));
  });
  o.drop.classList.add("gr-" + worst);
  if (worst === "ok") o.msgs.appendChild(h("div", { "class": "gr-msg gr-ok", text: "✓ Foto letta bene" }));
  if (worst === "block") { o.redo.textContent = "Rifai la foto"; o.redo.className = "btn small primary gr-redo"; }
  if (d.result && d.result.cardExt) {
    var man = d.result.centering && d.result.centering.method === "manual", none = !d.result.centering || d.result.centering.method === "none";
    o.msgs.appendChild(h("button", { type: "button", "class": "btn small primary", style: "width:100%;min-height:40px;margin-top:2px",
      text: none ? "Metti la centratura" : (man ? "Centratura (a mano)" : "Regola centratura"), onclick: function () { openCenter(side); } }));
  }
}

/* ---------- flow ---------- */
var gate = Promise.resolve();
function locked(fn) { var p = gate.then(fn, fn); gate = p.then(function () {}, function () {}); return p; }
async function load(side, file) {
  var mine = st, d = st[side], token = ++d.token, src = null;
  function stale() { return st !== mine || d.token !== token; }
  freeCanvas(d.thumb);
  if (d.result) { freeCanvas(d.result.card); freeCanvas(d.result.cardExt); }
  d.thumb = null; d.result = null; d.msgs = []; d.status = "busy";
  renderSlot(side); recompute();
  try {
    src = await decode(file);
    if (stale()) return;
    d.thumb = thumbOf(src);
    renderSlot(side);
    var eng = engine();
    if (!eng) {
      d.status = "bad";
      d.msgs = [{ severity: "block", msg: "Motore non caricato: non posso misurare la carta. Chiudi e riapri l'app, poi riprova." }];
      return;
    }
    await pause(40); // lascia disegnare la rotellina prima del calcolo
    var res = await locked(function () { return eng.analyze(src, { side: side }); }); // one photo at a time: less memory on the phone
    if (stale()) return;
    res = res || { ok: false, problems: [] };
    d.msgs = (res.problems || []).filter(function (p) { return p && p.msg; });
    var blocked = d.msgs.some(function (p) { return p.severity === "block"; });
    if (res.ok === false || !res.card || blocked) {
      d.status = "bad";
      if (!blocked) d.msgs.push({ severity: "block", msg: "Non riesco a trovare bene la carta in questa foto. Rifalla seguendo i consigli qui sotto." });
    } else { d.status = "ok"; d.result = res; }
  } catch (e) {
    if (stale()) return;
    if (window.console) console.warn("GradeUI:", e);
    d.status = "bad";
    d.msgs = [{ severity: "block", msg: e && e.message === "decode" ? "Non riesco ad aprire questa foto. Provane un'altra." : "Qualcosa è andato storto durante la misura. Rifai la foto." }];
  } finally {
    freeCanvas(src); // la foto originale non serve più: resta solo la carta raddrizzata
    if (!stale()) { renderSlot(side); recompute(); }
  }
}
function recompute() {
  var f = st.front.result, b = st.back.result, eng = engine();
  st.final = null; st.zoom = null;
  if ((f || b) && eng) {
    try { st.final = eng.combine(f || null, b || null); } catch (e) { if (window.console) console.warn("GradeUI:", e); }
  }
  api.last = st.final ? { final: st.final, front: f || null, back: b || null, at: Date.now() } : null;
  if (!st[st.view].result) st.view = f ? "front" : "back";
  renderResult();
}

/* ---------- result ---------- */
function renderResult() {
  var box = els.result, F = st.final;
  box.textContent = "";
  els.link = els.zoom = els.proof = null;
  if (!F) {
    if (st.front.result || st.back.result) box.appendChild(h("div", { "class": "card" }, h("div", { "class": "gr-msg gr-block", text: "Non sono riuscito a calcolare il voto. Riprova con un'altra foto." })));
    return;
  }
  var f = st.front.result, b = st.back.result, lvl = confLevel(F.confidence), both = !!(f && b);
  if (!(typeof F.score === "number" && isFinite(F.score))) {
    // nothing measurable (e.g. a borderless front on its own): ask for the other side instead of showing an empty grade
    var need = f && !b ? "back" : (b && !f ? "front" : null);
    var nb = h("div", { "class": "card" },
      h("h2", { text: "Voto non calcolabile" }),
      h("div", { "class": "gr-msg", text: need === "back"
        ? "Questa carta ha l'illustrazione fino al bordo: dal solo fronte non riesco a misurare centratura, angoli e bordi. Aggiungi la foto del retro e ti do il voto."
        : "Da queste foto non riesco a misurare centratura, angoli e bordi. Riprova con la carta su un fondo scuro a tinta unita." }));
    if (need) nb.appendChild(h("div", { "class": "row", style: "margin-top:10px" }, h("button", { type: "button", "class": "btn primary grow", text: "Aggiungi il " + LAB[need].toLowerCase(), onclick: function () { els.slot[need].input.click(); } })));
    box.appendChild(nb);
    return;
  }
  if (!both && lvl > 1) lvl = 1;
  var range = F.psaRange || [], lo = gradeTxt(range[0]), hi = gradeTxt(range[1]);
  var confTxt = ["bassa", "media", "alta"][lvl], confCol = ["var(--bad)", "var(--accent)", "var(--good)"][lvl];
  var dots = h("span", { "class": "gr-dots", "aria-hidden": "true" });
  for (var i = 0; i < 3; i++) dots.appendChild(h("i", { "class": i <= lvl ? "on" : null }));

  var hero = h("div", { "class": "card" },
    h("h2", { text: "Voto stimato" }),
    h("div", { "class": "gr-hero" },
      h("div", { "class": "gr-score", text: num(F.score), role: "img", "aria-label": "Voto stimato " + num(F.score) + " su 10" }),
      h("div", { "class": "grow" },
        h("div", { "class": "gr-psa", text: "PSA " + gradeTxt(F.psa) + " probabile" }),
        h("div", { "class": "muted small", text: range.length < 2 || lo === hi ? "intorno a PSA " + gradeTxt(F.psa) : "tra PSA " + lo + " e " + hi }),
        (F.bgs && typeof F.bgs.grade === "number") ? h("div", { "class": "gr-psa", style: "margin-top:6px", text: "Beckett (BGS) " + gradeTxt(F.bgs.grade) + " probabile" }) : null,
        (F.bgs && typeof F.bgs.grade === "number") ? h("div", { "class": "muted small", text: "voti BGS: " + [["centering", "centr."], ["corners", "angoli"], ["edges", "bordi"], ["surface", "superf."]].filter(function (p) { return typeof F.bgs.sub[p[0]] === "number"; }).map(function (p) { return p[1] + " " + gradeTxt(F.bgs.sub[p[0]]); }).join(" · ") }) : null,
        h("div", { "class": "gr-conf small", style: "color:" + confCol }, dots, h("span", { text: "Affidabilità " + confTxt })))));
  if (!both) {
    var miss = f ? "back" : "front";
    hero.appendChild(h("div", { "class": "gr-one" },
      h("div", { text: "Hai fotografato solo il " + LAB[f ? "front" : "back"].toLowerCase() + ": la stima è meno sicura, perché metà della carta non l'ho vista." }),
      h("button", { type: "button", "class": "btn primary", text: "Aggiungi il " + LAB[miss].toLowerCase(), onclick: function () { els.slot[miss].input.click(); } })));
  }
  box.appendChild(hero);

  var subs = h("div", { "class": "card" }, h("h2", { text: "I quattro voti" }));
  SUBS.forEach(function (p) {
    var v = F.sub ? F.sub[p[0]] : null, ok = typeof v === "number" && isFinite(v), lim = F.limiting === p[0];
    var row = h("div", { "class": "gr-sub" + (lim ? " gr-lim" : "") }, h("div", { text: p[1], style: lim ? "font-weight:700" : null }));
    if (ok) {
      row.appendChild(h("div", { "class": "gr-bar", role: "img", "aria-label": p[1] + " " + num(v) + " su 10" }, h("div", { style: "width:" + Math.max(4, Math.min(100, v * 10)) + "%;background:" + col(v) })));
      row.appendChild(h("div", { "class": "gr-n", text: num(v), style: "color:" + col(v) }));
    } else row.appendChild(h("div", { "class": "gr-na", text: "non misurabile su questa carta" }));
    if (lim) row.appendChild(h("div", { "class": "gr-limtag", text: "▲ È questo che abbassa di più il voto" }));
    subs.appendChild(row);
  });
  box.appendChild(subs);

  var rs = (F.reasons || []).filter(function (r) { return r && r.text; });
  if (rs.length) {
    var ul = h("ul", { "class": "gr-why" });
    rs.forEach(function (r) { ul.appendChild(h("li", null, LAB[r.side] ? h("span", { "class": "pill", text: LAB[r.side] }) : null, h("span", { text: r.text }))); });
    box.appendChild(h("div", { "class": "card" }, h("h2", { text: "Perché questo voto" }), ul));
  }

  box.appendChild(buildProof());

  var act = h("div", { "class": "gr-actions" });
  els.link = h("button", { type: "button", "class": "btn blue", text: "Collega a una carta", onclick: function () {
    if (typeof linkHook === "function" && api.last) { try { linkHook(api.last); } catch (e) { if (window.console) console.error(e); } } } });
  els.link.hidden = typeof linkHook !== "function";
  act.appendChild(els.link);
  act.appendChild(h("button", { type: "button", "class": "btn", text: "Nuova valutazione", onclick: reset }));
  box.appendChild(h("div", { "class": "card" },
    h("div", { "class": "note", style: "margin:0 0 12px", text: "È una stima fatta da foto, non un voto ufficiale. Graffi leggeri e ammaccature non si vedono in una foto fatta dritta: controllali tu inclinando la carta sotto la luce. Il voto vero lo decide solo la casa di gradazione." }),
    act));
}

function buildProof() {
  var card = h("div", { "class": "card" }, h("h2", { text: "Cosa ho misurato" }));
  var have = SIDES.filter(function (x) { return st[x].result; });
  if (have.length > 1) {
    var seg = h("div", { "class": "gr-seg" });
    have.forEach(function (x) {
      seg.appendChild(h("button", { type: "button", "aria-pressed": String(st.view === x), "class": st.view === x ? "on" : null, text: LAB[x],
        onclick: function () { if (st.view !== x) { st.view = x; st.zoom = null; renderResult(); } } }));
    });
    card.appendChild(seg);
  }
  var side = st.view, R = st[side].result;
  if (!R || !R.card) return card;
  var W = R.card.width || 1260, H = R.card.height || 1760;
  var items = [], shapes = [];
  var svg = s("svg", { viewBox: "0 0 " + W + " " + H, preserveAspectRatio: "none", role: "group", "aria-label": "Misure sulla carta" });
  var cen = R.centering || {}, measurable = !!(cen.method && cen.method !== "none" && cen.inner);
  var lr = pct(cen.lr), tb = pct(cen.tb);

  if (measurable) {
    var n = cen.inner;
    [[n.x, 0, n.x, H], [n.x + n.w, 0, n.x + n.w, H], [0, n.y, W, n.y], [0, n.y + n.h, W, n.y + n.h]].forEach(function (l) {
      svg.appendChild(s("line", { x1: l[0], y1: l[1], x2: l[2], y2: l[3], stroke: "#5ee0ff", "stroke-dasharray": "6 4", "vector-effect": "non-scaling-stroke", style: "stroke-width:1.5px" }));
    });
    if (lr) { label(svg, 12, H / 2, lr[0] + "%", "start"); label(svg, W - 12, H / 2, lr[1] + "%", "end"); }
    if (tb) { label(svg, W / 2, 46, tb[0] + "%", "middle"); label(svg, W / 2, H - 46, tb[1] + "%", "middle"); }
  }
  (R.corners || []).forEach(function (c) {
    if (c && c.box) items.push({ box: c.box, color: colHex(c.score), title: "Angolo " + (CORNER[c.name] || ""), text: (c.note ? c.note + " " : "") + "Voto " + num(c.score) + "." });
  });
  (R.edges || []).forEach(function (e) {
    (e.marks || []).forEach(function (m) {
      items.push({ box: m, color: m.strength >= 0.6 ? "#ff6b6b" : "#ff9f43", title: "Segno sul bordo " + (EDGE[e.name] || ""), text: e.note || "Qui il bordo non è pulito." });
    });
  });
  ((R.surface || {}).marks || []).forEach(function (m) {
    items.push({ box: m, color: m.strength >= 0.6 ? "#ff6b6b" : "#ff9f43", round: true, title: "Segno sulla superficie", text: R.surface.note || "Qui la superficie non è uniforme." });
  });
  items.forEach(function (it) {
    var b = it.box, pad = it.round ? 10 : 0;
    var sh = s("rect", { x: b.x - pad, y: b.y - pad, width: b.w + 2 * pad, height: b.h + 2 * pad, rx: it.round ? 18 : 8, fill: "none", stroke: it.color, "vector-effect": "non-scaling-stroke", style: "stroke-width:2px" });
    svg.appendChild(sh); shapes.push(sh);
  });
  items.forEach(function (it, i) { // aree da toccare: almeno ~40 px sullo schermo
    var b = it.box, hw = Math.max(b.w, 150), hh = Math.max(b.h, 150);
    var hit = s("rect", { "class": "gr-hit", x: b.x + b.w / 2 - hw / 2, y: b.y + b.h / 2 - hh / 2, width: hw, height: hh, tabindex: 0, role: "button", "aria-label": it.title + ": ingrandisci" });
    function go() { st.zoom = i; showZoom(); }
    hit.addEventListener("click", go);
    hit.addEventListener("keydown", function (e) { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); go(); } });
    svg.appendChild(hit);
  });

  els.proof = h("div", { "class": "gr-proof" + (st.overlay ? "" : " gr-off") }, R.card, svg);
  card.appendChild(els.proof);

  var cap = h("div", { "class": "gr-cap" });
  if (!measurable) cap.appendChild(h("div", { "class": "muted", text: "Centratura: non misurabile su questa carta" + (side === "front" ? " (non ha un bordo da confrontare)." : ".") }));
  else if (lr || tb) cap.appendChild(h("div", null, h("b", { text: "Centratura: " }), (lr ? "sinistra/destra " + lr[0] + "/" + lr[1] : "") + (lr && tb ? " · " : "") + (tb ? "sopra/sotto " + tb[0] + "/" + tb[1] : "")));
  if (cen.method === "manual") cap.appendChild(h("div", { "class": "muted small", text: "Centratura messa a mano." }));
  if (R.cardExt) cap.appendChild(h("button", { type: "button", "class": "btn small", style: "margin:8px 0 2px;min-height:40px", text: measurable ? "Regola la centratura" : "Metti la centratura a mano", onclick: function () { openCenter(side); } }));
  cap.appendChild(h("div", { "class": "muted small", style: "margin-top:4px", text: items.length ? "Tocca un riquadro per vederlo ingrandito." : "Nessun segno evidente trovato su questo lato." }));
  card.appendChild(cap);

  var cb = h("input", { type: "checkbox", onchange: function () { st.overlay = cb.checked; els.proof.classList.toggle("gr-off", !st.overlay); } });
  cb.checked = st.overlay;
  card.appendChild(h("label", { "class": "gr-tog" }, cb, h("span", { text: "Mostra misure" })));

  els.zoom = h("div", { "class": "gr-zoom", "aria-live": "polite" });
  els.zoom.hidden = true;
  card.appendChild(els.zoom);
  els.proofItems = items; els.proofShapes = shapes; els.proofCard = R.card;
  return card;
}
function label(svg, x, y, text, anchor) {
  var w = text.length * 27 + 28, rx = anchor === "start" ? x : anchor === "end" ? x - w : x - w / 2;
  svg.appendChild(s("rect", { x: rx, y: y - 32, width: w, height: 62, rx: 14, fill: "rgba(0,0,0,.78)" }));
  var t = s("text", { "class": "gr-lbl", x: rx + w / 2, y: y + 15, "text-anchor": "middle" });
  t.textContent = text; svg.appendChild(t);
}
function showZoom() {
  var panel = els.zoom, items = els.proofItems || [], it = items[st.zoom];
  if (!panel || !it) return;
  var src = els.proofCard, b = it.box, W = src.width, H = src.height;
  (els.proofShapes || []).forEach(function (sh, i) { sh.style.strokeWidth = i === st.zoom ? "4px" : "2px"; sh.setAttribute("stroke", i === st.zoom ? "#fff" : items[i].color); });
  // pannello da 150 px: a schermo la carta e' larga ~340 px (0,27x), quindi un ritaglio di 190-280 px e' un ingrandimento 2-3x
  var size = Math.round(Math.min(Math.max(Math.max(b.w, b.h) * 1.25, 190), 280, W, H));
  var sx = Math.round(Math.min(Math.max(b.x + b.w / 2 - size / 2, 0), W - size));
  var sy = Math.round(Math.min(Math.max(b.y + b.h / 2 - size / 2, 0), H - size));
  var c = panel.querySelector("canvas") || document.createElement("canvas");
  c.width = size; c.height = size;
  c.setAttribute("role", "img"); c.setAttribute("aria-label", "Ingrandimento: " + it.title);
  c.getContext("2d").drawImage(src, sx, sy, size, size, 0, 0, size, size);
  panel.textContent = "";
  panel.appendChild(c);
  panel.appendChild(h("div", { "class": "grow" }, h("div", { "class": "gr-zt", text: it.title }), h("div", { "class": "small muted", style: "margin-top:3px", text: it.text })));
  panel.hidden = false;
}

/* ---------- reset ---------- */
function releaseAll() {
  SIDES.forEach(function (x) { var d = st[x]; d.token++; freeCanvas(d.thumb); if (d.result) { freeCanvas(d.result.card); freeCanvas(d.result.cardExt); } d.thumb = null; d.result = null; });
  if (els.zoom) freeCanvas(els.zoom.querySelector("canvas"));
}
function reset() {
  api.last = null;
  if (!root || !st) return;
  releaseAll();
  st = blank();
  SIDES.forEach(renderSlot);
  els.result.textContent = "";
  if (root.getBoundingClientRect().top < 0 && root.scrollIntoView) root.scrollIntoView({ block: "start" });
}


/* ---------- centering editor: 8 draggable lines (card edge + printed frame), starting from the automatic measure ---------- */
var LINE_NAME = { oL: "Bordo carta · sinistra", oR: "Bordo carta · destra", oT: "Bordo carta · sopra", oB: "Bordo carta · sotto",
  iL: "Cornice · sinistra", iR: "Cornice · destra", iT: "Cornice · sopra", iB: "Cornice · sotto" };
var LINE_KEYS = ["oL", "oR", "oT", "oB", "iL", "iR", "iT", "iB"];
function isVert(k) { return k.charAt(1) === "L" || k.charAt(1) === "R"; }
function autoLines(R, cen) {
  var core = engine()._core, MG = core.MARGIN, CW = core.CW, CH = core.CH, P = 20;
  var L = { oL: MG, oR: MG + CW, oT: MG, oB: MG + CH };
  if (cen && cen.method && cen.method !== "none" && cen.inner && cen.borders) {
    var n = cen.inner, b = cen.borders;
    L.iL = MG + n.x; L.iR = MG + n.x + n.w; L.iT = MG + n.y; L.iB = MG + n.y + n.h;
    L.oL = L.iL - b.left * P; L.oR = L.iR + b.right * P; L.oT = L.iT - b.top * P; L.oB = L.iB + b.bottom * P;
    L.auto = true;
  } else { // nothing found (full art, borderless): start from a typical frame, the user moves it
    var d = R.side === "back" ? 4.6 * P : 3 * P;
    L.iL = L.oL + d; L.iR = L.oR - d; L.iT = L.oT + d; L.iB = L.oB - d; L.auto = false;
  }
  return L;
}
function linesToCentering(L, side) {
  var core = engine()._core, MG = core.MARGIN, P = 20, r1 = function (v) { return Math.round(v * 10) / 10; }, r2 = function (v) { return Math.round(v * 100) / 100; };
  var l = Math.max(1, L.iL - L.oL), r = Math.max(1, L.oR - L.iR), t = Math.max(1, L.iT - L.oT), b = Math.max(1, L.oB - L.iB);
  var a = r1(100 * l / (l + r)), a2 = r1(100 * t / (t + b));
  var worst = Math.max(a, r1(100 - a), a2, r1(100 - a2));
  return { lr: [a, r1(100 - a)], tb: [a2, r1(100 - a2)], worst: worst,
    borders: { left: r2(l / P), right: r2(r / P), top: r2(t / P), bottom: r2(b / P) },
    inner: { x: Math.round(L.iL - MG), y: Math.round(L.iT - MG), w: Math.round(L.iR - L.iL), h: Math.round(L.iB - L.iT) },
    method: "manual", confidence: 1, score: core.centerScore(worst, side) };
}
function psaMax(worst, side) {
  var T = side === "back" ? [[75, 10], [90, 9]] : [[55, 10], [60, 9], [65, 8], [70, 7], [80, 6]];
  for (var i = 0; i < T.length; i++) if (worst <= T[i][0] + 0.05) return T[i][1];
  return side === "back" ? 8 : 5;
}
function bgsMax(c, side) { // same limits as the engine's Beckett centering sub-grade
  var a = Math.max(c.lr[0], c.lr[1]), b = Math.max(c.tb[0], c.tb[1]), w = Math.max(a, b), o = Math.min(a, b);
  if (side === "back") return w <= 60.5 ? 10 : (w <= 70.5 ? 9 : (w <= 80.5 ? 8.5 : (w <= 90.5 ? 8 : (w <= 95.5 ? 7 : 6))));
  if (w <= 51) return 10;
  if (w <= 55.5 && o <= 51) return 9.5;
  return w <= 55.5 ? 9 : (w <= 60.5 ? 8.5 : (w <= 65.5 ? 8 : (w <= 70.5 ? 7 : (w <= 75.5 ? 6 : (w <= 80.5 ? 5 : 4)))));
}
function openCenter(side) {
  var R = st[side].result, eng = engine();
  if (!R || !R.cardExt || !eng || !eng._core) return;
  if (!R.centeringAuto) R.centeringAuto = R.centering;
  var src = R.cardExt, EW = src.width, EH = src.height;
  var L = R.manualLines ? JSON.parse(JSON.stringify(R.manualLines)) : autoLines(R, R.centering);
  var sel = "iL", lastPos = { x: EW / 2, y: EH / 2 }, drag = null;

  var svg = s("svg", { viewBox: "0 0 " + EW + " " + EH, preserveAspectRatio: "none" });
  var lineEl = {};
  LINE_KEYS.forEach(function (k) {
    lineEl[k] = s("line", { "vector-effect": "non-scaling-stroke" });
    svg.appendChild(lineEl[k]);
  });
  var view = h("canvas"); view.width = Math.round(EW / 2); view.height = Math.round(EH / 2);
  view.getContext("2d").drawImage(src, 0, 0, view.width, view.height);
  var box = h("div", { "class": "gr-cbox" }, view, svg);
  var stage = h("div", { "class": "gr-cstage" }, box);
  var loupe = h("canvas", { "class": "gr-loupe" }); loupe.width = 660; loupe.height = 220;
  var nameEl = h("div", { "class": "gr-cname" });
  var readEl = h("div", { "class": "gr-cread" });
  var hint = h("div", { "class": "muted small", text: "Tocca una linea e trascinala. Le rosse vanno sul bordo della carta, le azzurre sulla cornice stampata. Per i ritocchi fini trascina sulla lente o usa le frecce." });
  function nudge(d) { return function () { move(sel, L[sel] + d); }; }
  var bMinus = h("button", { type: "button", "class": "btn gr-nud", "aria-label": "Sposta indietro", onclick: nudge(-1) });
  var bPlus = h("button", { type: "button", "class": "btn gr-nud", "aria-label": "Sposta avanti", onclick: nudge(1) });
  var ov = h("div", { "class": "gr-center", role: "dialog", "aria-label": "Regola la centratura" },
    h("div", { "class": "gr-chead" },
      h("b", { text: "Centratura · " + LAB[side] }),
      h("button", { type: "button", "class": "btn small", text: "Annulla", onclick: close })),
    stage,
    h("div", { "class": "gr-cpanel" },
      h("div", { "class": "gr-crow" }, bMinus, h("div", { "class": "gr-lwrap" }, loupe, nameEl), bPlus),
      readEl, hint,
      h("div", { "class": "row", style: "gap:8px;margin-top:8px" },
        h("button", { type: "button", "class": "btn grow", text: "Automatico", onclick: function () { L = autoLines(R, R.centeringAuto); draw(); if (!L.auto) toastLocal("Su questa carta non trovo la cornice da solo: mettila tu."); } }),
        h("button", { type: "button", "class": "btn primary grow", text: "Usa queste misure", onclick: save }))));
  var note = h("div", { "class": "gr-cnote" }); note.hidden = true; ov.appendChild(note);
  function toastLocal(t) { note.textContent = t; note.hidden = false; setTimeout(function () { note.hidden = true; }, 3200); }

  function clampLine(k, v) {
    var g = 4;
    if (k === "oL") return Math.max(0, Math.min(v, L.iL - g));
    if (k === "iL") return Math.max(L.oL + g, Math.min(v, L.iR - g));
    if (k === "iR") return Math.max(L.iL + g, Math.min(v, L.oR - g));
    if (k === "oR") return Math.max(L.iR + g, Math.min(v, EW));
    if (k === "oT") return Math.max(0, Math.min(v, L.iT - g));
    if (k === "iT") return Math.max(L.oT + g, Math.min(v, L.iB - g));
    if (k === "iB") return Math.max(L.iT + g, Math.min(v, L.oB - g));
    return Math.max(L.iB + g, Math.min(v, EH));
  }
  function move(k, v) { L[k] = clampLine(k, v); L.auto = false; draw(); }
  function draw() {
    LINE_KEYS.forEach(function (k) {
      var e = lineEl[k], v = L[k], outer = k.charAt(0) === "o", on = k === sel;
      if (isVert(k)) { e.setAttribute("x1", v); e.setAttribute("x2", v); e.setAttribute("y1", 0); e.setAttribute("y2", EH); }
      else { e.setAttribute("y1", v); e.setAttribute("y2", v); e.setAttribute("x1", 0); e.setAttribute("x2", EW); }
      e.setAttribute("stroke", on ? "#fff" : (outer ? "#ff5a5a" : "#5ee0ff"));
      e.style.strokeWidth = on ? "2.5px" : "1.5px";
    });
    var v = isVert(sel);
    bMinus.textContent = v ? "◀" : "▲"; bPlus.textContent = v ? "▶" : "▼";
    nameEl.textContent = LINE_NAME[sel];
    nameEl.style.color = sel.charAt(0) === "o" ? "#ff8a8a" : "#5ee0ff";
    // loupe: 1 photo pixel = 1 loupe pixel, centred on the selected line
    var g = loupe.getContext("2d"), W = loupe.width, H = loupe.height;
    var cx = v ? L[sel] : lastPos.x, cy = v ? lastPos.y : L[sel];
    cx = Math.max(0, Math.min(EW, cx)); cy = Math.max(0, Math.min(EH, cy));
    g.fillStyle = "#000"; g.fillRect(0, 0, W, H);
    g.imageSmoothingEnabled = false;
    var Z = 2, sw = W / Z, sh = H / Z;
    g.drawImage(src, cx - sw / 2, cy - sh / 2, sw, sh, 0, 0, W, H);
    g.strokeStyle = sel.charAt(0) === "o" ? "#ff5a5a" : "#5ee0ff"; g.lineWidth = 1.5; g.beginPath();
    if (v) { g.moveTo(W / 2, 0); g.lineTo(W / 2, H); } else { g.moveTo(0, H / 2); g.lineTo(W, H / 2); }
    g.stroke();
    var c = linesToCentering(L, side), f = function (x) { return String(x).replace(".", ","); };
    readEl.textContent = "";
    readEl.appendChild(h("div", null, h("span", { "class": "muted", text: "Sinistra / destra " }), h("b", { text: f(c.lr[0]) + " / " + f(c.lr[1]) })));
    readEl.appendChild(h("div", null, h("span", { "class": "muted", text: "Sopra / sotto " }), h("b", { text: f(c.tb[0]) + " / " + f(c.tb[1]) })));
    readEl.appendChild(h("div", { style: "color:" + col(c.score) }, h("b", { text: "Centratura " + num(c.score) }), " · fino a PSA " + psaMax(c.worst, side) + " · BGS " + gradeTxt(bgsMax(c, side))));
  }
  function pt(ev) {
    var r = box.getBoundingClientRect();
    return { x: (ev.clientX - r.left) / r.width * EW, y: (ev.clientY - r.top) / r.height * EH, k: EW / r.width };
  }
  box.addEventListener("pointerdown", function (ev) {
    var p = pt(ev), best = null, bd = 1e9;
    LINE_KEYS.forEach(function (k) {
      var d = Math.abs((isVert(k) ? p.x : p.y) - L[k]) / p.k; // distance in screen px
      if (k === sel) d -= 6;
      if (d < bd) { bd = d; best = k; }
    });
    if (bd > 34) return;
    sel = best; lastPos = { x: p.x, y: p.y };
    drag = { start: isVert(sel) ? p.x : p.y, v0: L[sel] };
    try { box.setPointerCapture(ev.pointerId); } catch (e) {}
    ev.preventDefault(); draw();
  });
  box.addEventListener("pointermove", function (ev) {
    if (!drag) return;
    var p = pt(ev); lastPos = { x: p.x, y: p.y };
    move(sel, drag.v0 + (isVert(sel) ? p.x : p.y) - drag.start);
    ev.preventDefault();
  });
  function end() { drag = null; }
  box.addEventListener("pointerup", end); box.addEventListener("pointercancel", end);
  // fine drag on the loupe: the picture slides under the fixed line
  var ld = null;
  loupe.addEventListener("pointerdown", function (ev) { ld = { p: isVert(sel) ? ev.clientX : ev.clientY, v0: L[sel] }; try { loupe.setPointerCapture(ev.pointerId); } catch (e) {} ev.preventDefault(); });
  loupe.addEventListener("pointermove", function (ev) {
    if (!ld) return;
    var k = loupe.width / loupe.getBoundingClientRect().width / 2; // loupe px -> photo px
    move(sel, ld.v0 - ((isVert(sel) ? ev.clientX : ev.clientY) - ld.p) * k);
    ev.preventDefault();
  });
  function lend() { ld = null; }
  loupe.addEventListener("pointerup", lend); loupe.addEventListener("pointercancel", lend);

  function fit() {
    var r = stage.getBoundingClientRect(), k = Math.min((r.width - 8) / EW, (r.height - 8) / EH);
    if (!(k > 0)) k = 0.25;
    box.style.width = Math.floor(EW * k) + "px"; box.style.height = Math.floor(EH * k) + "px";
  }
  function close() {
    window.removeEventListener("resize", fit);
    freeCanvas(view); freeCanvas(loupe);
    if (ov.parentNode) ov.parentNode.removeChild(ov);
    document.documentElement.style.overflow = prevOv;
  }
  function save() {
    var c = linesToCentering(L, side);
    if (L.auto && R.centeringAuto && R.centeringAuto.method !== "none") { // untouched automatic lines: keep the automatic measure
      R.centering = R.centeringAuto; R.manualLines = null;
      R.sub.centering = eng._core.centerScore(R.centering.worst, side);
    } else {
      R.manualLines = JSON.parse(JSON.stringify(L));
      R.centering = { lr: c.lr, tb: c.tb, borders: c.borders, inner: c.inner, method: "manual", confidence: 1, worst: c.worst };
      R.sub.centering = c.score;
    }
    close(); renderSlot(side); recompute();
  }
  var prevOv = document.documentElement.style.overflow;
  document.documentElement.style.overflow = "hidden";
  document.body.appendChild(ov);
  window.addEventListener("resize", fit);
  fit(); draw();
}

var api = { mount: mount, reset: reset, last: null };
Object.defineProperty(api, "onLinkCard", {
  enumerable: true,
  get: function () { return linkHook; },
  set: function (fn) { linkHook = fn || null; if (els.link) els.link.hidden = typeof linkHook !== "function"; }
});
window.GradeUI = api;
})();
