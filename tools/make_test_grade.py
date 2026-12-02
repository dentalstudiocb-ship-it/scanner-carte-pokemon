"""Generate synthetic phone photos of Pokemon cards with KNOWN defects, to score the pre-grading engine.

Output: tests/grade/*.jpg (3000x4000) + tests/grade/manifest.json   (read by tests/grade.html)

Usage (run isolated, the script only READS image files from the cache as data):
    python -I tools/make_test_grade.py [--seed 2026] [--workers 4] [--only A,G] [--fetch]
                                       [--cache DIR] [--debug-physical DIR] [--measure-only]

How ground truth is guaranteed
  * A "physical card" is built at 30 px/mm (1890x2640 = 63x88 mm).
  * Centering: the source border is measured once per card, the inner design is cut out and pasted on a
    flat border-colour sheet at an offset we choose; truth = the pasted border widths in pixels.
  * Defects (corner whitening, edge nicks, scratches, print line) are drawn on the physical card from an
    explicit parameter list which is copied into the manifest.
  * The physical card is then "photographed" (perspective, light, blur, noise, JPEG).

Front artwork source, in order: PNG in the cache (%TEMP%/pkm_hicache/<lang>_<id>.png) -> download from
TCGdex only with --fetch -> fallback: rectified card cut out of tests/photos/*.jpg (soft, ~2x upscaled).
The card BACK is drawn procedurally (no download): uniform dark-blue border 3.0 mm, lighter inner line,
swirl texture and a ball in the centre.
"""
import os
os.environ.setdefault("OMP_NUM_THREADS", "2")
os.environ.setdefault("OPENBLAS_NUM_THREADS", "2")
import sys
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TOOLS = os.path.join(ROOT, "tools")
if TOOLS not in sys.path:
    sys.path.insert(0, TOOLS)          # project code only (needed with python -I)
try:
    import numpy as np
except ModuleNotFoundError:            # python -I hides the per-user site-packages
    import site
    site.addsitedir(site.getusersitepackages())
    import numpy as np
import argparse, functools, json, math, tempfile, urllib.request, zlib
from multiprocessing import Pool
from PIL import Image, ImageDraw, ImageFilter

import make_test_photos as mtp
from make_test_photos import perspective_coeffs, rounded_mask

PPM = 30                         # px per mm of the physical card
CW_MM, CH_MM = 63.0, 88.0
CW, CH = int(CW_MM * PPM), int(CH_MM * PPM)      # 1890 x 2640
R_MM = 3.0                       # corner radius
FW, FH = 3000, 4000              # photo
BACK_BORDER_MM = 3.0             # nominal (centred) back border on every side
FRONT_LR_MM, FRONT_TB_MM = 5.0, 5.4   # front: left+right and top+bottom border budget (2.5 / 2.7 mm when centred)
PAPER = np.array([238, 236, 228], np.float32)
OUT = os.path.join(ROOT, "tests", "grade")
CFG = {"cache": os.path.join(tempfile.gettempdir(), "pkm_hicache"), "fetch": False}

# (key, tcgdex path)
BORDERED = [
    ("en_base1-2", "en/base/base1/2"), ("en_sv01-001", "en/sv/sv01/001"), ("it_sv03.5-199", "it/sv/sv03.5/199"),
    ("en_sv03.5-025", "en/sv/sv03.5/025"), ("en_base1-4", "en/base/base1/4"), ("en_sv03.5-199", "en/sv/sv03.5/199"),
    ("en_sv02-001", "en/sv/sv02/001"), ("en_base1-58", "en/base/base1/58"), ("en_sv04.5-234", "en/sv/sv04.5/234"),
    ("en_sv03.5-173", "en/sv/sv03.5/173"),
]
BORDERLESS = [("en_swsh4-188", "en/swsh/swsh4/188"), ("en_sm4-104", "en/sm/sm4/104")]   # art runs to the card edge
TCG = dict(BORDERED + BORDERLESS)


def stable_seed(*parts):
    return zlib.crc32("|".join(str(p) for p in parts).encode()) & 0x7FFFFFFF


def snoise(rng, h, w, scale):
    sh, sw = max(2, h // scale + 1), max(2, w // scale + 1)
    n = (rng.random((sh, sw)) * 255).astype(np.uint8)
    return np.asarray(Image.fromarray(n).resize((w, h), Image.BICUBIC), np.float32) / 255


# ------------------------------------------------------------------ sources
def _rectified_from_photos(key):
    """Fallback: cut the card out of an existing synthetic test photo using its known quad."""
    with open(os.path.join(ROOT, "tests", "photos", "manifest.json"), encoding="utf-8") as f:
        man = json.load(f)
    best = None
    for m in man:
        if f"{m['lang']}_{m['id']}" != key:
            continue
        p = m["params"]
        k = (p["glare_strength"] > 0.35, -p["scale"] + p["glare_strength"], p["blur"])
        if best is None or k < best[0]:
            best = (k, m)
    if best is None:
        raise FileNotFoundError(f"no source for {key}")
    m = best[1]; p = m["params"]
    im = Image.open(os.path.join(ROOT, "tests", "photos", m["file"])).convert("RGB")
    co = perspective_coeffs([(0, 0), (CW, 0), (CW, CH), (0, CH)], [tuple(q) for q in p["quad"]])
    r = np.asarray(im.transform((CW, CH), Image.PERSPECTIVE, co, Image.BICUBIC), np.float32)
    t = p["temp"]
    r = r / (p["bright"] * np.array([1 + 0.10 * t, 1 + 0.02 * t, 1 - 0.12 * t], np.float32))
    return np.clip(r, 0, 255), "rectified:" + m["file"]


@functools.lru_cache(maxsize=None)
def load_front(key):
    """-> (float32 HxWx3 at physical size, source description)"""
    fn = os.path.join(CFG["cache"], key + ".png")
    if not os.path.exists(fn) and CFG["fetch"]:
        os.makedirs(CFG["cache"], exist_ok=True)
        req = urllib.request.Request(f"https://assets.tcgdex.net/{TCG[key]}/high.png",
                                     headers={"User-Agent": "test-photo-generator"})
        with urllib.request.urlopen(req, timeout=60) as r:
            data = r.read()
        with open(fn, "wb") as f:
            f.write(data)
    if os.path.exists(fn) and os.path.getsize(fn) > 1000:
        im = Image.open(fn).convert("RGBA").resize((CW, CH), Image.LANCZOS)
        a = np.asarray(im, np.float32)
        rgb, al = a[..., :3], a[..., 3:] / 255
        ring = rgb[60:-60, 30:50].reshape(-1, 3)
        rgb = rgb * al + np.median(ring, 0) * (1 - al)      # transparent corners -> border colour
        return rgb, "cache:" + os.path.basename(fn)
    return _rectified_from_photos(key)


@functools.lru_cache(maxsize=None)
def measure_front(key):
    """Border colour and border widths (px at 30 px/mm) of the SOURCE image: left, right, top, bottom.
    Each side is compared with its own outermost strip (0.25-0.55 mm), so thin scan borders work too."""
    a, src = load_front(key)
    d0, d1 = int(0.25 * PPM), int(0.55 * PPM)
    D = int(8 * PPM)
    lo_x, hi_x, lo_y, hi_y = int(0.2 * CW), int(0.8 * CW), int(0.2 * CH), int(0.8 * CH)
    views = {                                   # [along the side, depth from the edge, rgb]
        "left": a[lo_y:hi_y, :D], "right": a[lo_y:hi_y, ::-1][:, :D],
        "top": a[:D, lo_x:hi_x].transpose(1, 0, 2), "bottom": a[::-1][:D, lo_x:hi_x].transpose(1, 0, 2),
    }
    out, cols, spread = {}, [], {}
    for side, v in views.items():
        ref = np.median(v[:, d0:d1].reshape(-1, 3), 0)
        cols.append(ref)
        dist = np.sqrt(((v - ref) ** 2).sum(-1))
        frac = (dist > 45).mean(0)               # share of the side that left the border colour
        w = None
        for i in range(d1, D - 4):
            if frac[i:i + 4].min() > 0.8:      # text printed in the border does not stop it
                w = i; break
        out[side] = w
        spread[side] = float(np.median(dist[:, d0:max(d1 + 1, (w or d1) - 6)]))
    col = np.median(np.array(cols), 0)
    uniform = float(max(np.abs(c - col).max() for c in cols))      # how different the 4 sides are
    return {"color": [float(c) for c in col], "px": out, "source": src, "sideDiff": uniform, "spread": spread}


@functools.lru_cache(maxsize=None)
def back_design():
    """Inner design of the synthetic back (57x82 mm) + uniform border colour."""
    iw, ih = CW - 2 * int(BACK_BORDER_MM * PPM), CH - 2 * int(BACK_BORDER_MM * PPM)
    rng = np.random.default_rng(777)
    y, x = np.mgrid[0:ih, 0:iw].astype(np.float32)
    cx, cy = iw / 2, ih / 2
    dx, dy = x - cx, y - cy
    r = np.sqrt(dx * dx + dy * dy)
    th = np.arctan2(dy, dx)
    n1, n2, n3 = snoise(rng, ih, iw, 260), snoise(rng, ih, iw, 70), snoise(rng, ih, iw, 14)
    swirl = 0.5 + 0.5 * np.sin(th * 3 + r * 0.0075 + n1 * 7)
    swirl2 = 0.5 + 0.5 * np.sin(th * 7 - r * 0.012 + n2 * 5)
    v = np.clip(0.55 * swirl + 0.25 * swirl2 + 0.2 * n3, 0, 1)[..., None]
    c_lo, c_hi = np.array([22, 48, 132], np.float32), np.array([96, 158, 232], np.float32)
    img = c_lo * (1 - v) + c_hi * v
    glow = np.exp(-(r / (17 * PPM)) ** 2)[..., None]
    img = img + (np.array([190, 225, 255], np.float32) - img) * glow * 0.55
    # ball
    R = 12.5 * PPM
    ss = Image.new("RGB", (iw, ih), (0, 0, 0)); ms = Image.new("L", (iw, ih), 0)
    d = ImageDraw.Draw(ss); dm = ImageDraw.Draw(ms)
    box = [cx - R, cy - R, cx + R, cy + R]
    dm.ellipse(box, fill=255)
    d.ellipse(box, fill=(236, 236, 236))
    d.pieslice(box, 180, 360, fill=(206, 38, 40))
    d.rectangle([cx - R, cy - 1.1 * PPM, cx + R, cy + 1.1 * PPM], fill=(28, 28, 32))
    d.ellipse(box, outline=(28, 28, 32), width=int(0.9 * PPM))
    for rr, c in ((3.6, (28, 28, 32)), (2.4, (240, 240, 240)), (1.3, (200, 200, 205))):
        d.ellipse([cx - rr * PPM, cy - rr * PPM, cx + rr * PPM, cy + rr * PPM], fill=c)
    m = np.asarray(ms.filter(ImageFilter.GaussianBlur(1.2)), np.float32)[..., None] / 255
    ball = np.asarray(ss.filter(ImageFilter.GaussianBlur(1.0)), np.float32)
    shade = (1 - 0.25 * np.clip((dx + dy) / (2 * R) + 0.3, 0, 1))[..., None]
    img = img * (1 - m) + ball * shade * m
    # lighter inner frame line (0.6 mm)
    fl = int(0.6 * PPM)
    line = np.array([112, 170, 236], np.float32)
    img[:fl], img[-fl:], img[:, :fl], img[:, -fl:] = line, line, line, line
    return np.clip(img, 0, 255), np.array([30, 56, 128], np.float32)


@functools.lru_cache(maxsize=None)
def card_geometry():
    """edge distance (mm, inside positive), mm coordinates and the rounded alpha mask of the card."""
    y, x = np.mgrid[0:CH, 0:CW].astype(np.float32)
    xm, ym = (x + 0.5) / PPM, (y + 0.5) / PPM
    qx = np.abs(xm - CW_MM / 2) - (CW_MM / 2 - R_MM)
    qy = np.abs(ym - CH_MM / 2) - (CH_MM / 2 - R_MM)
    dout = np.sqrt(np.maximum(qx, 0) ** 2 + np.maximum(qy, 0) ** 2) + np.minimum(np.maximum(qx, qy), 0) - R_MM
    return -dout, xm, ym, rounded_mask(CW, CH, int(R_MM * PPM), ss=2)


# ------------------------------------------------------------------ physical card
def split_border(total, pct_first):
    a = int(round(total * pct_first / 100.0))
    return a, total - a


def build_physical(spec):
    """spec: {side, key, lr, tb, corners, edges, scratches, printLine, seed} -> (uint8 RGB, info)."""
    rng = np.random.default_rng(spec["seed"])
    info = {}
    if spec["side"] == "back":
        inner, col = back_design()
        borderless = False
        info["source"] = "synthetic-back"
    else:
        src, info["source"] = load_front(spec["key"])
        borderless = spec["key"] in dict(BORDERLESS)
        if not borderless:
            ms = measure_front(spec["key"])
            b = ms["px"]; col = np.array(ms["color"], np.float32)
            ins = 3 if info["source"].startswith("cache") else 6      # cut safely inside the border edge
            inner = src[b["top"] + ins:CH - b["bottom"] - ins, b["left"] + ins:CW - b["right"] - ins]
            # source scans have arbitrary border widths: rescale the design to a fixed, known border budget
            size = (CW - int(FRONT_LR_MM * PPM), CH - int(FRONT_TB_MM * PPM))
            inner = np.asarray(Image.fromarray(np.clip(inner, 0, 255).astype(np.uint8)).resize(size, Image.LANCZOS), np.float32)
            info["sourceBorderPx"] = b
    if borderless:
        card = src.copy()
        info["bordersPx"] = None; info["lr"] = None; info["tb"] = None
    else:
        ih, iw = inner.shape[:2]
        L, Rr = split_border(CW - iw, spec["lr"])
        T, B = split_border(CH - ih, spec["tb"])
        card = np.empty((CH, CW, 3), np.float32); card[:] = col
        card[T:T + ih, L:L + iw] = inner
        info["bordersPx"] = {"left": L, "right": Rr, "top": T, "bottom": B}
        info["bordersMm"] = {k: round(v / PPM, 3) for k, v in info["bordersPx"].items()}
        info["lr"] = [round(100 * L / (L + Rr), 2), round(100 * Rr / (L + Rr), 2)]
        info["tb"] = [round(100 * T / (T + B), 2), round(100 * B / (T + B), 2)]
        info["borderColor"] = [round(float(c)) for c in col]
    card += (snoise(rng, CH, CW, 3)[..., None] - 0.5) * 3.0            # faint print grain

    d, xm, ym, _ = card_geometry()
    nz = snoise(rng, CH, CW, 5)
    white = np.zeros((CH, CW), np.float32)
    cpos = {"TL": (0, 0), "TR": (CW_MM, 0), "BR": (CW_MM, CH_MM), "BL": (0, CH_MM)}
    for name, c in (spec.get("corners") or {}).items():
        s, r = c["sev"], c["r"]
        px, py = cpos[name]
        x0, x1 = (0, int((r + 3) * PPM)) if px == 0 else (CW - int((r + 3) * PPM), CW)
        y0, y1 = (0, int((r + 3) * PPM)) if py == 0 else (CH - int((r + 3) * PPM), CH)
        sl = (slice(y0, y1), slice(x0, x1))
        dc = np.sqrt((xm[sl] - px) ** 2 + (ym[sl] - py) ** 2)
        t = np.clip(1 - (dc - 1.24) / r, 0, 1)                         # 1 at the tip, 0 at r mm from it
        w = (0.12 + 0.55 * s) * (0.55 + 0.9 * nz[sl]) * np.sqrt(t)
        chip = np.clip((nz[sl] - (0.50 - 0.75 * s)) * 5, 0, 1)         # low severity = broken up specks
        a = np.clip((w - d[sl]) * PPM / 1.5, 0, 1) * (t > 0) * (0.45 + 0.55 * s) * chip
        white[sl] = np.maximum(white[sl], a)
    for e in spec.get("edges") or []:
        if e["side"] in ("top", "bottom"):
            along, across_ok = xm, ((ym < 4) if e["side"] == "top" else (ym > CH_MM - 4))
        else:
            along, across_ok = ym, ((xm < 4) if e["side"] == "left" else (xm > CW_MM - 4))
        inseg = np.clip((along - e["pos"]) * PPM / 2, 0, 1) * np.clip((e["pos"] + e["len"] - along) * PPM / 2, 0, 1)
        w = e["depth"] * (0.5 + 1.0 * nz)
        a = np.clip((w - d) * PPM / 1.5, 0, 1) * inseg * across_ok * e["strength"] * np.clip((nz - 0.2) * 4, 0.35, 1)
        white = np.maximum(white, a)
    card = card + (PAPER - card) * white[..., None]

    lines = spec.get("scratches") or []
    pl = spec.get("printLine")
    if lines or pl:
        lay = Image.new("L", (CW, CH), 0)
        dr = ImageDraw.Draw(lay)
        for s in lines:
            pts = [(x * PPM, y * PPM) for x, y in s["pts"]]
            dr.line(pts, fill=int(255 * s["contrast"]), width=s["widthPx"], joint="curve")
        if pl:
            v = int(255 * pl["contrast"])
            if pl["dir"] == "v":
                dr.line([(pl["at"] * PPM, pl["from"] * PPM), (pl["at"] * PPM, pl["to"] * PPM)], fill=v, width=pl["widthPx"])
            else:
                dr.line([(pl["from"] * PPM, pl["at"] * PPM), (pl["to"] * PPM, pl["at"] * PPM)], fill=v, width=pl["widthPx"])
        la = np.asarray(lay.filter(ImageFilter.GaussianBlur(0.7)), np.float32)[..., None] / 255
        card = card + (np.array([250, 250, 250], np.float32) - card) * la
    return np.clip(card, 0, 255).astype(np.uint8), info


# ------------------------------------------------------------------ photograph
def background(rng):
    kind = str(rng.choice(["cloth", "cloth", "cloth", "wood", "wood", "table", "table", "matte"]))
    if kind == "matte":
        base = np.array(rng.choice([[18, 18, 20], [34, 36, 40], [52, 50, 48], [20, 30, 26]]), np.float32)
        small = np.ones((1000, 750, 3), np.float32) * base * (0.85 + 0.3 * snoise(rng, 1000, 750, 200))[..., None]
    else:
        mtp.FW, mtp.FH = 750, 1000
        small = mtp.BGS[kind](rng)
    im = Image.fromarray(np.clip(small, 0, 255).astype(np.uint8)).resize((FW, FH), Image.BICUBIC)
    a = np.asarray(im, np.float32)
    a = a * (0.96 + 0.08 * snoise(rng, FH, FW, 4))[..., None]          # fine texture lost by the upscale
    return a, kind


def photograph(card, rng, bad=None):
    P = {"bad": bad}
    frac = float(rng.uniform(0.56, 0.84))
    if bad == "small":
        frac = float(rng.uniform(0.22, 0.28))
    P["heightFrac"] = round(frac, 3)
    ch = frac * FH; cw = ch * CW_MM / CH_MM
    P["rot"] = round(float(rng.uniform(-5, 5)), 2)
    tilt = float(rng.uniform(0.0, 0.02)); P["tilt"] = round(tilt, 4)
    P["bright"] = round(float(rng.uniform(0.82, 1.12)), 3)
    P["temp"] = round(float(rng.uniform(-0.6, 0.6)), 3)
    P["blur"] = round(float(rng.uniform(0.7, 1.5)), 2)
    P["noise"] = round(float(rng.uniform(1.6, 3.6)), 2)
    P["quality"] = int(rng.integers(80, 93))
    if bad == "blur":
        P["blur"] = round(float(rng.uniform(9, 13)), 2)
    if bad == "dark":
        P["bright"] = round(float(rng.uniform(0.10, 0.15)), 3); P["noise"] = 5.5

    half = np.array([[-cw / 2, -ch / 2], [cw / 2, -ch / 2], [cw / 2, ch / 2], [-cw / 2, ch / 2]])
    a = math.radians(P["rot"])
    Rm = np.array([[math.cos(a), -math.sin(a)], [math.sin(a), math.cos(a)]])
    pitch, yaw = rng.uniform(-1, 1, 2) * tilt
    px, qy = pitch * cw, yaw * ch
    key = np.array([[px, qy], [-px, -qy], [px, qy], [-px, -qy]])
    jit = rng.uniform(-1, 1, (4, 2)) * tilt * 0.3 * np.array([cw, ch])
    quad = (half + key + jit) @ Rm.T
    pts = quad + [FW / 2 + rng.uniform(-0.05, 0.05) * FW, FH / 2 + rng.uniform(-0.05, 0.05) * FH]
    margin = 70
    dx = max(0, margin - pts[:, 0].min()) - max(0, pts[:, 0].max() - (FW - margin))
    dy = max(0, margin - pts[:, 1].min()) - max(0, pts[:, 1].max() - (FH - margin))
    pts = pts + [dx, dy]
    if bad == "cropped":
        side = str(rng.choice(["left", "right", "top", "bottom"])); cut = float(rng.uniform(0.14, 0.22))
        P["cropSide"], P["cropFrac"] = side, round(cut, 3)
        if side == "left": pts[:, 0] -= pts[:, 0].min() + cut * cw
        if side == "right": pts[:, 0] += FW - pts[:, 0].max() + cut * cw
        if side == "top": pts[:, 1] -= pts[:, 1].min() + cut * ch
        if side == "bottom": pts[:, 1] += FH - pts[:, 1].max() + cut * ch
    P["quad"] = [[round(float(x), 1), round(float(y), 1)] for x, y in pts]
    P["pxPerMm"] = round(ch / CH_MM, 3)

    _, _, _, cmask = card_geometry()
    co = perspective_coeffs([tuple(p) for p in pts], [(0, 0), (CW, 0), (CW, CH), (0, CH)])
    warped = Image.fromarray(card).transform((FW, FH), Image.PERSPECTIVE, co, Image.BICUBIC)
    wmask = cmask.transform((FW, FH), Image.PERSPECTIVE, co, Image.BICUBIC, fillcolor=0)
    wmask = wmask.filter(ImageFilter.GaussianBlur(0.7))
    m = np.asarray(wmask, np.float32)[..., None] / 255
    cimg = np.asarray(warped, np.float32).copy()

    bg, P["bg"] = background(rng)
    sh = np.asarray(wmask.filter(ImageFilter.GaussianBlur(float(rng.uniform(25, 55)))), np.float32) / 255
    sh = np.roll(sh, (int(rng.uniform(10, 40)), int(rng.uniform(-25, 25))), (0, 1))
    bg = bg * (1 - float(rng.uniform(0.3, 0.5)) * sh)[..., None]

    yy, xx = np.mgrid[0:FH, 0:FW].astype(np.float32)
    # card surface is a bit glossy: weak broad sheen (never strong in the normal photos)
    sheen = float(rng.uniform(0.0, 0.07)); P["sheen"] = round(sheen, 3)
    gx, gy = rng.uniform(0.2, 0.8) * FW, rng.uniform(0.2, 0.8) * FH
    g = np.exp(-(((xx - gx) / (0.5 * cw)) ** 2 + ((yy - gy) / (0.4 * cw)) ** 2) / 2)
    cimg += (255 - cimg) * (g * sheen)[..., None]
    if bad == "glare":
        k = int(rng.integers(0, 4)); P["glareCorner"] = ["TL", "TR", "BR", "BL"][k]
        c = pts[k] * 0.8 + pts.mean(0) * 0.2
        g = np.exp(-(((xx - c[0]) / (0.26 * cw)) ** 2 + ((yy - c[1]) / (0.22 * cw)) ** 2) / 2)
        cimg += (255 - cimg) * (np.clip(g * 2.2, 0, 1) * 0.98)[..., None]      # burnt-out core + halo

    img = bg * (1 - m) + cimg * m
    ang = rng.uniform(0, 2 * math.pi); amp = float(rng.uniform(0.03, 0.10))
    grad = 1 + amp * (((xx - FW / 2) * math.cos(ang) + (yy - FH / 2) * math.sin(ang)) / (FH / 2))
    r2 = ((xx - FW / 2) / (FW / 2)) ** 2 + ((yy - FH / 2) / (FH / 2)) ** 2
    light = grad * (1 - float(rng.uniform(0.08, 0.2)) * np.clip(r2 / 2, 0, 1)) * P["bright"]
    t = P["temp"]
    img *= light[..., None] * np.array([1 + 0.10 * t, 1 + 0.02 * t, 1 - 0.12 * t], np.float32)

    out = Image.fromarray(np.clip(img, 0, 255).astype(np.uint8)).filter(ImageFilter.GaussianBlur(P["blur"]))
    a = np.asarray(out, np.float32).copy()
    a += rng.normal(0, P["noise"], (FH, FW, 1)).astype(np.float32)
    a += rng.normal(0, P["noise"] * 0.4, (FH, FW, 3)).astype(np.float32)
    return Image.fromarray(np.clip(a, 0, 255).astype(np.uint8)), P


# ------------------------------------------------------------------ job list
def rand_scratch(rng, length, contrast, width=None):
    for _ in range(50):
        x0, y0 = rng.uniform(8, CW_MM - 8), rng.uniform(8, CH_MM - 8)
        ang = rng.uniform(0, 2 * math.pi)
        x1, y1 = x0 + length * math.cos(ang), y0 + length * math.sin(ang)
        if 5 < x1 < CW_MM - 5 and 5 < y1 < CH_MM - 5:
            break
    bend = rng.uniform(-0.08, 0.08) * length
    mx, my = (x0 + x1) / 2 - bend * math.sin(ang), (y0 + y1) / 2 + bend * math.cos(ang)
    pts = []
    for i in range(13):
        u = i / 12
        pts.append([round(float((1 - u) ** 2 * x0 + 2 * u * (1 - u) * mx + u * u * x1), 2),
                    round(float((1 - u) ** 2 * y0 + 2 * u * (1 - u) * my + u * u * y1), 2)])
    return {"pts": pts, "lengthMm": round(float(length), 1), "contrast": round(float(contrast), 2),
            "widthPx": int(width or rng.integers(2, 4))}


def build_jobs(seed):
    rng = np.random.default_rng(seed)
    jobs = []
    fronts = [k for k, _ in BORDERED]
    fi = [0]

    def next_front():
        k = fronts[fi[0] % len(fronts)]; fi[0] += 1
        return k

    def near50(spread=2.0):
        return round(float(50 + rng.uniform(-spread, spread)), 1)

    def card(side, key=None, lr=None, tb=None, **defects):
        key = "back" if side == "back" else (key or next_front())
        sp = {"side": side, "key": key, "lr": near50() if lr is None else lr, "tb": near50() if tb is None else tb}
        sp.update(defects)
        sp["seed"] = stable_seed(seed, "card", len(jobs), key)
        return sp

    def add(set_, spec, tag, group=None, bad=None, expect=None, n=1):
        for i in range(n):
            idx = sum(1 for j in jobs if j["set"] == set_) + 1
            jobs.append({"file": f"{set_}{idx:02d}_{spec['side']}_{tag}.jpg", "set": set_, "spec": spec, "group": group,
                         "bad": bad, "expectLimiting": expect, "photoSeed": stable_seed(seed, "photo", set_, idx)})

    def corner(sev):
        return {"sev": sev, "r": round(float(1.5 + 3.5 * sev + rng.uniform(-0.3, 0.3)), 1)}

    def edge(side, length, depth=None, strength=None):
        span = (CW_MM if side in ("top", "bottom") else CH_MM)
        pos = round(float(rng.uniform(7, span - 7 - length)), 1)
        return {"side": side, "pos": pos, "len": length,
                "depth": round(float(depth if depth is not None else rng.uniform(0.18, 0.4)), 2),
                "strength": round(float(strength if strength is not None else rng.uniform(0.7, 1.0)), 2)}

    # A - centering sweep, front and back
    sweep = [50, 53, 55, 58, 60, 65, 70]
    for side in ("front", "back"):
        flip = 0
        for v in sweep:                                   # left/right sweep
            a = v if flip % 2 == 0 else 100 - v; flip += 1
            add("A", card(side, lr=a, tb=50), f"lr{a}-{100 - a}")
        for v in sweep[1:]:                               # top/bottom sweep
            a = v if flip % 2 == 0 else 100 - v; flip += 1
            add("A", card(side, lr=50, tb=a), f"tb{a}-{100 - a}")
        for l, t in ((55, 40), (35, 58), (70, 70)):       # both axes together
            add("A", card(side, lr=l, tb=t), f"lr{l}-{100 - l}_tb{t}-{100 - t}")
    for k, _ in BORDERLESS:                               # borderless: centering has no ground truth
        add("A", card("front", key=k, lr=50, tb=50), "borderless")

    # B - corner whitening: severity x corner
    names = ["TL", "TR", "BR", "BL"]
    for sev, tag in ((0.25, "light"), (0.5, "medium"), (0.8, "heavy")):
        for nm in names:
            add("B", card("back", corners={nm: corner(sev)}), f"corner-{nm}-{tag}")
    add("B", card("back", corners={n_: corner(0.5) for n_ in names}), "corner-all-medium")
    add("B", card("back", corners={"TL": corner(0.8), "BR": corner(0.8)}), "corner-TL-BR-heavy")
    for sev, tag, cs in ((0.25, "light", ["TL", "BR"]), (0.5, "medium", ["TR", "BL", "TL"]), (0.8, "heavy", ["BR", "BL", "TR"])):
        for nm in cs:
            add("B", card("front", corners={nm: corner(sev)}), f"corner-{nm}-{tag}")

    # C - edge whitening / nicks
    for side_, es in (("back", [("top", 3), ("right", 3), ("bottom", 8), ("left", 8), ("top", 20), ("right", 20)]),
                      ("front", [("bottom", 3), ("left", 8), ("right", 20)])):
        for s, ln in es:
            add("C", card(side_, edges=[edge(s, ln)]), f"edge-{s}-{ln}mm")
    add("C", card("back", edges=[edge("left", 5), edge("left", 4), edge("bottom", 6)]), "edge-left2-bottom")
    add("C", card("back", edges=[edge(s, 12) for s in ("top", "right", "bottom", "left")]), "edge-all-12mm")
    add("C", card("front", edges=[edge("top", 10), edge("right", 6)]), "edge-top-right")

    # D - surface scratches and a print line
    for side_ in ("back", "front"):
        add("D", card(side_, scratches=[rand_scratch(rng, 12, 0.30)]), "scratch-1-faint")
        add("D", card(side_, scratches=[rand_scratch(rng, 22, 0.5), rand_scratch(rng, 15, 0.4)]), "scratch-2")
        add("D", card(side_, scratches=[rand_scratch(rng, rng.uniform(10, 30), rng.uniform(0.35, 0.6)) for _ in range(4)]), "scratch-4")
        add("D", card(side_, printLine={"dir": "v", "at": round(float(rng.uniform(15, 48)), 1), "from": 4.0, "to": 84.0,
                                        "contrast": 0.22, "widthPx": 2}), "printline")
        add("D", card(side_, scratches=[rand_scratch(rng, 35, 0.6, 3)],
                      printLine={"dir": "h", "at": round(float(rng.uniform(20, 68)), 1), "from": 4.0, "to": 59.0,
                                 "contrast": 0.25, "widthPx": 2}), "scratch-1-printline")

    # E - clean gem controls (6 bordered fronts, 2 borderless fronts, 8 backs)
    e_fronts = [None] * 6 + [k for k, _ in BORDERLESS]
    for i in range(8):
        add("E", card("front", key=e_fronts[i]), "gem")
        add("E", card("back"), "gem")

    # F - repeatability: same physical card, 5 photos
    f_cards = [
        ("F1", card("back", lr=56, tb=50, corners={"TR": corner(0.5)})),
        ("F2", card("front", lr=52, tb=48)),
        ("F3", card("back", lr=50, tb=50)),
        ("F4", card("front", lr=50, tb=55, corners={"BL": corner(0.5)}, edges=[edge("right", 8)])),
    ]
    for g, sp in f_cards:
        add("F", sp, g + "-repeat", group=g, n=5)

    # G - bad photos
    for bad in ("blur", "glare", "small", "cropped", "dark"):
        for i in range(3):
            add("G", card("back" if i == 1 else "front"), "bad-" + bad, bad=bad)

    # H - front + back pairs with an expected limiting area
    pairs = [
        ("H1", "centering", card("front", lr=68, tb=50), card("back", lr=51, tb=50)),
        ("H2", "corners", card("front"), card("back", corners={n_: corner(0.8) for n_ in names})),
        ("H3", "edges", card("front"), card("back", edges=[edge("top", 22, 0.4, 1.0), edge("left", 30, 0.4, 1.0),
                                                           edge("right", 25, 0.4, 1.0), edge("bottom", 18, 0.4, 1.0)])),
        ("H4", "surface", card("front", scratches=[rand_scratch(rng, rng.uniform(25, 40), 0.65, 3) for _ in range(5)]), card("back")),
    ]
    for g, exp, f, b in pairs:
        add("H", f, g + "-" + exp, group=g, expect=exp)
        add("H", b, g + "-" + exp, group=g, expect=exp)
    return jobs


def truth_of(job, info):
    sp = job["spec"]
    corners = {n: 0.0 for n in ("TL", "TR", "BR", "BL")}
    for n, c in (sp.get("corners") or {}).items():
        corners[n] = c["sev"]
    edges = {n: 0.0 for n in ("top", "right", "bottom", "left")}
    for e in sp.get("edges") or []:
        edges[e["side"]] = round(edges[e["side"]] + e["len"], 1)
    return {"lr": info["lr"], "tb": info["tb"], "corners": corners, "edges": edges,
            "scratches": len(sp.get("scratches") or []) + (1 if sp.get("printLine") else 0),
            "printLine": bool(sp.get("printLine")), "bad": job["bad"], "expectLimiting": job["expectLimiting"]}


def run_job(job):
    card, info = build_physical(job["spec"])
    img, P = photograph(card, np.random.default_rng(job["photoSeed"]), job["bad"])
    img.save(os.path.join(OUT, job["file"]), "JPEG", quality=P["quality"])
    sp = job["spec"]
    return {"file": job["file"], "side": sp["side"], "cardId": sp["key"], "set": job["set"], "group": job["group"],
            "borderless": sp["key"] in dict(BORDERLESS), "truth": truth_of(job, info),
            "detail": {"corners": sp.get("corners"), "edges": sp.get("edges"), "scratches": sp.get("scratches"),
                       "printLine": sp.get("printLine")},
            "physical": info, "photo": P}


def _init(cfg):
    CFG.update(cfg)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--seed", type=int, default=2026)
    ap.add_argument("--workers", type=int, default=4)
    ap.add_argument("--only", default="", help="comma list of sets to (re)render, e.g. A,G (other rows of the manifest are kept)")
    ap.add_argument("--cache", default=CFG["cache"])
    ap.add_argument("--fetch", action="store_true", help="download missing fronts from assets.tcgdex.net into the cache")
    ap.add_argument("--debug-physical", default="", help="folder: also save some flat physical cards (PNG)")
    ap.add_argument("--measure-only", action="store_true")
    args = ap.parse_args()
    CFG.update(cache=args.cache, fetch=args.fetch)

    for k, _ in BORDERLESS:
        print(f"  {k:16s} {load_front(k)[1]:34s} borderless")
    for k, _ in BORDERED:
        ms = measure_front(k)
        mm = {s: (None if v is None else round(v / PPM, 2)) for s, v in ms["px"].items()}
        print(f"  {k:16s} {ms['source']:34s} border mm {mm} colour {[round(c) for c in ms['color']]}")
        if any(v is None or not (0.7 * PPM <= v <= 6.5 * PPM) for v in ms["px"].values()):
            sys.exit(f"border of {k} could not be measured - pick another card")
    if args.measure_only:
        return

    jobs = build_jobs(args.seed)
    only = [s for s in args.only.split(",") if s]
    todo = [j for j in jobs if not only or j["set"] in only]
    os.makedirs(OUT, exist_ok=True)
    if args.debug_physical:
        os.makedirs(args.debug_physical, exist_ok=True)
        seen = {}
        for j in todo:
            seen[j["set"]] = seen.get(j["set"], 0) + 1
            if seen[j["set"]] > 3 and j["set"] != "A":
                continue
            c, info = build_physical(j["spec"])
            Image.fromarray(c).save(os.path.join(args.debug_physical, j["file"].replace(".jpg", ".png")))
            with open(os.path.join(args.debug_physical, j["file"].replace(".jpg", ".json")), "w") as f:
                json.dump(info, f)
        print("physical cards saved in", args.debug_physical)
        return
    print(f"{len(todo)} photos -> {OUT}")
    with Pool(max(1, args.workers), initializer=_init, initargs=({"cache": args.cache, "fetch": False},)) as pool:
        rows = []
        for r in pool.imap(run_job, todo, chunksize=1):
            rows.append(r)
            print(f"  {r['file']:44s} lr={r['truth']['lr']} tb={r['truth']['tb']} bg={r['photo']['bg']}", flush=True)
    if only and os.path.exists(os.path.join(OUT, "manifest.json")):
        with open(os.path.join(OUT, "manifest.json"), encoding="utf-8") as f:
            rows += [r for r in json.load(f) if r["set"] not in only]
    rows.sort(key=lambda r: r["file"])
    with open(os.path.join(OUT, "manifest.json"), "w", encoding="utf-8") as f:
        json.dump(rows, f, ensure_ascii=False, indent=1)
    from collections import Counter
    print("total", len(rows), dict(sorted(Counter(r["set"] for r in rows).items())))


if __name__ == "__main__":
    main()
