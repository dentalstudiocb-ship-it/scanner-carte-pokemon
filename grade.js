/* grade.js - dependency-free pre-grading engine for Pokemon card photos.
   window.CardGrade = { VERSION, CARD_W, CARD_H, analyze(canvas,{side}) -> SideResult, combine(front,back) -> Final, _core }
   Pipeline per photo: CardFind.findCard (coarse quad) -> sub-pixel refit of the 4 sides on the full-res
   pixels -> rectify to 1260x1760 (20 px/mm) with a 2 mm margin of background -> quality gates ->
   centering (border widths) -> perimeter scan (corner shape, whitening, nicks) -> surface (lines, stains).
   All maths lives in _core and works on plain {data,width,height} RGBA images (unit tests: tools/grade-dev).
   The grade is an ESTIMATE from two photos: score thresholds for corners/edges/surface are heuristics.
   "Not measurable" is a first-class answer and is returned as null, never as a made-up number:
     - centering.lr / tb / worst and sub.centering are null when no printed border is found (full art);
     - sub.corners / sub.edges are null on a side without a plain printed border (wear cannot be told from art);
     - the FRONT surface is not assessed at all (surface.score and sub.surface null): scratches cannot be told
       from artwork / foil in one straight-on photo. Only the back (a constant design) is scanned for lines.
   combine() then uses the other side, and leaves a sub-grade null (with a reason) if neither side shows it. */
(function () {
  'use strict';
  var root = (typeof window !== 'undefined') ? window : globalThis;
  var CW = 1260, CH = 1760, PPM = 20, MG = 40, EW = CW + 2 * MG, EH = CH + 2 * MG;
  var SIDES = ['top', 'right', 'bottom', 'left'], CORN = ['TL', 'TR', 'BR', 'BL'];
  var IT_SIDE = { top: 'superiore', right: 'destro', bottom: 'inferiore', left: 'sinistro' };
  var IT_CORN = { TL: 'in alto a sinistra', TR: 'in alto a destra', BR: 'in basso a destra', BL: 'in basso a sinistra' };
  var CZ = 100;                       // corner zone: 5 mm from the corner along both sides

  // ------------------------------------------------------------------ small helpers
  function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }
  function r1(v) { return Math.round(v * 10) / 10; }
  function r2(v) { return Math.round(v * 100) / 100; }
  function num(a, b) { return a - b; }
  function med(arr) {
    var n = arr.length; if (!n) return NaN;
    var b = Array.prototype.slice.call(arr).sort(num);
    return n & 1 ? b[n >> 1] : (b[n / 2 - 1] + b[n / 2]) / 2;
  }
  function dist(a, b) { var dx = a.x - b.x, dy = a.y - b.y; return Math.sqrt(dx * dx + dy * dy); }
  function now() { return (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now(); }
  function itNum(v, d) { return v.toFixed(d === undefined ? 1 : d).replace('.', ','); }
  // piecewise-linear lookup: pts = [[x,y],...] sorted by x
  function pw(pts, x) {
    if (x <= pts[0][0]) return pts[0][1];
    for (var i = 1; i < pts.length; i++) if (x <= pts[i][0]) {
      var a = pts[i - 1], b = pts[i]; return a[1] + (b[1] - a[1]) * (x - a[0]) / (b[0] - a[0]);
    }
    return pts[pts.length - 1][1];
  }

  var _s = new Float32Array(3);
  // bilinear RGB sample at pixel-centre coordinates (x=0 is the centre of the first pixel) -> _s
  function sampRGB(img, x, y) {
    var w = img.width, h = img.height, d = img.data;
    if (x < 0) x = 0; else if (x > w - 1.001) x = w - 1.001;
    if (y < 0) y = 0; else if (y > h - 1.001) y = h - 1.001;
    var x0 = x | 0, y0 = y | 0, fx = x - x0, fy = y - y0, i = (y0 * w + x0) * 4, j = i + w * 4;
    var a = (1 - fx) * (1 - fy), b = fx * (1 - fy), c = (1 - fx) * fy, e = fx * fy;
    _s[0] = d[i] * a + d[i + 4] * b + d[j] * c + d[j + 4] * e;
    _s[1] = d[i + 1] * a + d[i + 5] * b + d[j + 1] * c + d[j + 5] * e;
    _s[2] = d[i + 2] * a + d[i + 6] * b + d[j + 2] * c + d[j + 6] * e;
  }
  // luminance + half the saturation: keeps yellow-on-white and navy-on-black edges visible
  function grayOf(r, g, b) {
    var mx = r > g ? (r > b ? r : b) : (g > b ? g : b), mn = r < g ? (r < b ? r : b) : (g < b ? g : b);
    return 0.299 * r + 0.587 * g + 0.114 * b + 0.5 * (mx - mn);
  }
  function sampGray(img, x, y) { sampRGB(img, x, y); return grayOf(_s[0], _s[1], _s[2]); }

  // ------------------------------------------------------------------ side refinement on the photo
  function robustLine(T, O) {
    var n = T.length, i; if (n < 12) return null;
    var h = n >> 1, sl = [], res = [];
    for (i = 0; i < n - h; i++) sl.push((O[i + h] - O[i]) / (T[i + h] - T[i]));
    var b = med(sl);
    for (i = 0; i < n; i++) res.push(O[i] - b * T[i]);
    var a = med(res), mad = 1;
    for (var it = 0; it < 4; it++) {
      for (i = 0; i < n; i++) res[i] = Math.abs(O[i] - a - b * T[i]);
      mad = med(res);
      var c = Math.max(0.8, 4.5 * mad), sw = 0, sx = 0, sy = 0, sxx = 0, sxy = 0;
      for (i = 0; i < n; i++) {
        var r = (O[i] - a - b * T[i]) / c; if (r <= -1 || r >= 1) continue;
        var wt = (1 - r * r) * (1 - r * r);
        sw += wt; sx += wt * T[i]; sy += wt * O[i]; sxx += wt * T[i] * T[i]; sxy += wt * T[i] * O[i];
      }
      var dd = sw * sxx - sx * sx; if (!sw || Math.abs(dd) < 1e-9) break;
      b = (sw * sxy - sx * sy) / dd; a = (sy - b * sx) / sw;
    }
    var lim = Math.max(1, 3.7 * mad), inl = 0, ss = 0;
    for (i = 0; i < n; i++) { var e = O[i] - a - b * T[i]; if (Math.abs(e) < lim) { inl++; ss += e * e; } }
    return { a: a, b: b, inl: inl / n, rms: inl ? Math.sqrt(ss / inl) : 99 };
  }

  // Fit one card side A->B (clockwise winding, inward normal = (-uy,ux)). Per sample: 1D profile across the
  // side, outermost strong gradient of the side's polarity, centroid for sub-pixel position.
  function fitSide(img, A, B, R, step, K, pol) {
    var dx = B.x - A.x, dy = B.y - A.y, len = Math.sqrt(dx * dx + dy * dy), ux = dx / len, uy = dy / len, nx = -uy, ny = ux;
    var N = Math.floor(2 * R / step) + 1, g = new Float32Array(N), s = new Float32Array(N), dv = new Float32Array(N);
    var T = [], O = [], Wd = [], Ct = [], k, j;
    for (k = 0; k < K; k++) {
      var t = (0.1 + 0.8 * k / (K - 1)) * len, px = A.x + ux * t - 0.5, py = A.y + uy * t - 0.5;
      for (j = 0; j < N; j++) {
        var o = -R + j * step, x = px + nx * o, y = py + ny * o;
        g[j] = (sampGray(img, x - ux * 1.5, y - uy * 1.5) + sampGray(img, x, y) + sampGray(img, x + ux * 1.5, y + uy * 1.5)) / 3;
      }
      s[0] = g[0]; s[N - 1] = g[N - 1];
      for (j = 1; j < N - 1; j++) s[j] = (g[j - 1] + 2 * g[j] + g[j + 1]) * 0.25;
      var m = 0, sg = pol;
      for (j = 1; j < N - 1; j++) {
        dv[j] = s[j + 1] - s[j - 1];
        var v = pol ? pol * dv[j] : Math.abs(dv[j]);
        if (v > m) { m = v; if (!pol) sg = dv[j] > 0 ? 1 : -1; }
      }
      if (m < 6 * step) continue;
      var jp = -1;
      for (j = 2; j < N - 2; j++) {
        var q = sg * dv[j];
        if (q >= 0.5 * m && q >= sg * dv[j - 1] && q >= sg * dv[j + 1]) { jp = j; break; }
      }
      if (jp < 0) continue;
      var sw = 0, sc = 0, hw = Math.max(3, Math.round(3 / step));
      for (j = Math.max(1, jp - hw); j <= Math.min(N - 2, jp + hw); j++) { var w2 = sg * dv[j]; if (w2 > 0) { sw += w2; sc += w2 * j; } }
      var cj = sc / sw;
      // 10-90 % rise width (blur estimate) using the plateau levels at both ends of the window
      var lo = (s[0] + s[1] + s[2] + s[3]) / 4, hi = (s[N - 1] + s[N - 2] + s[N - 3] + s[N - 4]) / 4, wd = NaN;
      if (Math.abs(hi - lo) > 15) {
        var l1 = lo + 0.1 * (hi - lo), l9 = lo + 0.9 * (hi - lo), up = hi > lo, j1 = jp, j9 = jp;
        while (j1 > 0 && (up ? s[j1] > l1 : s[j1] < l1)) j1--;
        while (j9 < N - 1 && (up ? s[j9] < l9 : s[j9] > l9)) j9++;
        var f1 = j1 + (l1 - s[j1]) / ((s[j1 + 1] - s[j1]) || 1), f9 = j9 - (s[j9] - l9) / ((s[j9] - s[j9 - 1]) || 1);
        if (j1 > 0 && j9 < N - 1) wd = (f9 - f1) * step;
      }
      T.push(t); O.push(-R + cj * step); Ct.push(sg * m); if (wd === wd) Wd.push(wd);
    }
    var fit = robustLine(T, O);
    return { len: len, ux: ux, uy: uy, nx: nx, ny: ny, n: T.length, frac: T.length / K, fit: fit,
      width: Wd.length > K * 0.3 ? med(Wd) : NaN, contrast: T.length ? med(Ct) : 0 };
  }
  // Wide search used on the first pass: the coarse quad may sit on an inner frame line (or on a shadow), so
  // look from Rout px outside to Rin px inside, collect every gradient peak of every profile, vote for
  // straight lines (offset x small slope) and keep the OUTERMOST line that is supported by at least half of
  // the samples and is not much weaker than the strongest one. Wood grain / cloth never forms such a line.
  function fitSideWide(img, A, B, Rout, Rin, K) {
    var dx = B.x - A.x, dy = B.y - A.y, len = Math.sqrt(dx * dx + dy * dy), ux = dx / len, uy = dy / len, nx = -uy, ny = ux;
    Rout = Math.round(Rout); Rin = Math.round(Rin);
    var N = Rout + Rin + 1, g = new Float32Array(N), s = new Float32Array(N), dv = new Float32Array(N), k, j;
    var PK = [], PO = [], PS = [], PG = [], PR = [], TT = new Float32Array(K);
    for (k = 0; k < K; k++) {
      var t = (0.1 + 0.8 * k / (K - 1)) * len, px = A.x + ux * t - 0.5, py = A.y + uy * t - 0.5; TT[k] = t;
      for (j = 0; j < N; j++) {
        var o = -Rout + j, x = px + nx * o, y = py + ny * o;
        g[j] = (sampGray(img, x - ux * 2, y - uy * 2) + sampGray(img, x, y) + sampGray(img, x + ux * 2, y + uy * 2)) / 3;
      }
      s[0] = g[0]; s[N - 1] = g[N - 1];
      for (j = 1; j < N - 1; j++) s[j] = (g[j - 1] + 2 * g[j] + g[j + 1]) * 0.25;
      var m = 0;
      for (j = 2; j < N - 2; j++) { dv[j] = s[j + 2] + s[j + 1] - s[j - 1] - s[j - 2]; var av = Math.abs(dv[j]); if (av > m) m = av; }
      if (m < 10) continue;
      var th = Math.max(8, 0.1 * m);
      for (j = 3; j < N - 3; j++) {
        var a0 = Math.abs(dv[j]); if (a0 < th || a0 < Math.abs(dv[j - 1]) || a0 <= Math.abs(dv[j + 1])) continue;
        var sg = dv[j] > 0 ? 1 : -1, sw = 0, sc = 0;
        for (var q = j - 3; q <= j + 3; q++) { var w2 = sg * dv[q]; if (w2 > 0) { sw += w2; sc += w2 * q; } }
        var j8a = j - 8 < 0 ? 0 : j - 8, j8b = j + 8 > N - 1 ? N - 1 : j + 8;
        PK.push(k); PO.push(-Rout + sc / sw); PS.push(a0); PG.push(sg); PR.push(Math.min(0.7, Math.abs(s[j + 1] - s[j - 1]) / (Math.abs(s[j8b] - s[j8a]) + 4)));
      }
    }
    var NS = 161, NSH = 80, NBIN = (N >> 1) + 4, cnt = new Uint16Array(NS * NBIN), str = new Float32Array(NS * NBIN), shp = new Float32Array(NS * NBIN), lastK = new Int16Array(NS * NBIN).fill(-1), i, bi;
    for (i = 0; i < PK.length; i++) for (bi = 0; bi < NS; bi++) {
      var b = (bi - NSH) * 0.002, oc = PO[i] - b * (TT[PK[i]] - len / 2), bin = Math.round((oc + Rout) / 2) + 2;
      if (bin < 0 || bin >= NBIN) continue;
      var id = bi * NBIN + bin; if (lastK[id] === PK[i]) continue;
      lastK[id] = PK[i]; cnt[id]++; str[id] += PS[i]; shp[id] += PR[i];
    }
    var maxStr = 0, maxShp = 0, cands = [];
    for (bi = 0; bi < NS; bi++) for (bin = 1; bin < NBIN - 1; bin++) {
      id = bi * NBIN + bin; var nb = cnt[id - 1] > cnt[id + 1] ? id - 1 : id + 1, c3 = cnt[id] + cnt[nb], s3 = str[id] + str[nb], r3 = (shp[id] + shp[nb]) / (c3 || 1);
      if (c3 >= 0.5 * K) { cands.push([bin, bi, c3, s3, r3]); if (s3 > maxStr) maxStr = s3; }
    }
    var fail = { len: len, ux: ux, uy: uy, nx: nx, ny: ny, n: 0, frac: 0, fit: null, width: NaN, contrast: 0 };
    if (!cands.length) return fail;
    var outer = 1e9;
    // soft lines (shadows) are not card edges: compare the sharpness with the sharpest well-supported line
    function strongEnough(c) { return c[3] >= 0.5 * maxStr || (c[3] >= 0.15 * maxStr && c[2] >= 0.7 * K); }
    for (i = 0; i < cands.length; i++) if (strongEnough(cands[i]) && cands[i][4] > maxShp) maxShp = cands[i][4];
    for (i = 0; i < cands.length; i++) if (strongEnough(cands[i]) && cands[i][4] >= 0.3 * maxShp && cands[i][0] < outer) outer = cands[i][0];
    if (outer > 1e8) return fail;
    var best = null;
    for (i = 0; i < cands.length; i++) if (cands[i][0] <= outer + 3 && cands[i][0] >= outer && (!best || cands[i][2] > best[2])) best = cands[i];
    var bb = (best[1] - NSH) * 0.002, oc0 = (best[0] - 2) * 2 - Rout, T = [], O = [], sgs = 0, bestS = new Float32Array(K), bestO = new Float32Array(K), bestG = new Int8Array(K);
    for (i = 0; i < PK.length; i++) {
      var pred = oc0 + bb * (TT[PK[i]] - len / 2);
      if (Math.abs(PO[i] - pred) <= 4 && PS[i] > bestS[PK[i]]) { bestS[PK[i]] = PS[i]; bestO[PK[i]] = PO[i]; bestG[PK[i]] = PG[i]; }
    }
    for (k = 0; k < K; k++) if (bestS[k] > 0) { T.push(TT[k]); O.push(bestO[k]); sgs += bestG[k]; }
    fail.n = T.length; fail.frac = T.length / K; fail.fit = robustLine(T, O); fail.contrast = sgs >= 0 ? 1 : -1;
    var dbgm = {}; cands.forEach(function (c) { if (!dbgm[c[0]] || dbgm[c[0]][2] < c[2]) dbgm[c[0]] = c; });
    fail.dbg = Object.keys(dbgm).map(function (k2) { var c = dbgm[k2]; return [(c[0] - 2) * 2 - Rout, c[1] - NSH, c[2], Math.round(c[3] / c[2]), +c[4].toFixed(2)]; }).sort(function (a, b) { return a[0] - b[0]; });
    return fail;
  }
  function lineOf(A, f) {          // two points of the fitted line
    var a = f.fit.a, b = f.fit.b;
    return [{ x: A.x + f.nx * a, y: A.y + f.ny * a }, { x: A.x + f.ux * f.len + f.nx * (a + b * f.len), y: A.y + f.uy * f.len + f.ny * (a + b * f.len) }];
  }
  function inter(L1, L2) {
    var x1 = L1[0].x, y1 = L1[0].y, x2 = L1[1].x, y2 = L1[1].y, x3 = L2[0].x, y3 = L2[0].y, x4 = L2[1].x, y4 = L2[1].y;
    var d = (x1 - x2) * (y3 - y4) - (y1 - y2) * (x3 - x4); if (Math.abs(d) < 1e-9) return null;
    var a = x1 * y2 - y1 * x2, b = x3 * y4 - y3 * x4;
    return { x: (a * (x3 - x4) - (x1 - x2) * b) / d, y: (a * (y3 - y4) - (y1 - y2) * b) / d };
  }
  // One side (bi: 0 top, 1 right, 2 bottom, 3 left) has no usable edge: place it parallel-ish to the opposite side
  // at the distance given by the 63 x 88 mm shape, sliding along the two neighbouring sides. Approximate.
  function rebuildSide(q, bi) {
    var i1 = (bi + 1) % 4, i2 = (bi + 2) % 4, i3 = (bi + 3) % 4;
    var lenO = dist(q[i2], q[i3]) * (bi % 2 === 0 ? 88 / 63 : 63 / 88), dA = dist(q[bi], q[i3]), dB = dist(q[i1], q[i2]);
    if (dA < 1 || dB < 1) return false;
    q[bi] = { x: q[i3].x + (q[bi].x - q[i3].x) / dA * lenO, y: q[i3].y + (q[bi].y - q[i3].y) / dA * lenO };
    q[i1] = { x: q[i2].x + (q[i1].x - q[i2].x) / dB * lenO, y: q[i2].y + (q[i1].y - q[i2].y) / dB * lenO };
    return true;
  }
  // quad: [TL,TR,BR,BL] in img coordinates (continuous, pixel i spans [i,i+1)). Returns refined quad + side stats.
  function refineQuad(img, quad) {
    var q = quad.map(function (p) { return { x: p.x, y: p.y }; }), sides = [], i;
    var cw = (dist(q[0], q[1]) + dist(q[3], q[2])) / 2;
    var pols = [0, 0, 0, 0], wideOk = [false, false, false, false];
    for (var p = 0; p < 3; p++) {
      var L = [];
      sides = [];
      for (i = 0; i < 4; i++) {
        var A = q[i], B = q[(i + 1) % 4], f, ok;
        if (p < 2) {            // wide outward search (twice: the second run starts from a better orientation)
          f = fitSideWide(img, A, B, p === 0 ? cw * 0.09 : cw * 0.03, p === 0 ? cw * 0.05 : cw * 0.03, 140);
          ok = !!(f.fit && f.frac > 0.5 && f.fit.inl > 0.55 && Math.abs(f.fit.b) < 0.2);
          if (ok) pols[i] = f.contrast; wideOk[i] = ok;
        } else {
          var R = Math.max(8, cw * 0.008), pol = pols[i];
          if (!pol) pol = fitSide(img, A, B, R, 0.5, 220, 0).contrast >= 0 ? 1 : -1;
          f = fitSide(img, A, B, R, 0.5, 220, pol);
          ok = !!(f.fit && f.frac > 0.5 && f.fit.inl > 0.55 && Math.abs(f.fit.b) < 0.12);
        }
        L.push(ok ? lineOf(A, f) : [A, B]);
        sides.push({ ok: ok && (p < 2 || wideOk[i]), weak: p === 2 && (!f.fit || Math.abs(f.contrast) < 4 || f.fit.rms > Math.max(3, cw * 0.004)), width: f.width, contrast: f.contrast, rms: f.fit ? f.fit.rms : NaN, inl: f.fit ? f.fit.inl : 0 });
      }
      var nq = [inter(L[3], L[0]), inter(L[0], L[1]), inter(L[1], L[2]), inter(L[2], L[3])];
      for (i = 0; i < 4; i++) if (nq[i] && dist(nq[i], q[i]) < cw * 0.16) q[i] = nq[i];
    }
    var badSides = []; for (i = 0; i < 4; i++) if (!sides[i].ok) badSides.push(i);
    if (badSides.length === 1 && rebuildSide(q, badSides[0])) sides[badSides[0]].rebuilt = true;
    return { quad: q, sides: sides };
  }

  // ------------------------------------------------------------------ coarse fallback detector
  // Plain-background segmentation on a small copy of the photo (~320 px wide): background colour from the
  // frame ring, largest blob that differs from it. Used (a) when CardFind finds nothing (borderless card on a
  // light table, card small in the frame) and (b) to tell that the card runs out of the photo.
  function coarseFind(S) {
    var w = S.width, h = S.height, d = S.data, n = w * h, rw = Math.max(2, Math.round(w * 0.04)), x, y, i, c;
    var hist = [new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)], rc = 0;
    function ring(xx, yy) { return xx < rw || yy < rw || xx >= w - rw || yy >= h - rw; }
    for (y = 0; y < h; y++) for (x = 0; x < w; x++) if (ring(x, y)) { i = (y * w + x) * 4; hist[0][d[i]]++; hist[1][d[i + 1]]++; hist[2][d[i + 2]]++; rc++; }
    var bg = [0, 0, 0];
    for (c = 0; c < 3; c++) { var a = 0; for (i = 0; i < 256; i++) { a += hist[c][i]; if (a >= rc / 2) { bg[c] = i; break; } } }
    var dm = new Float32Array(n), dh = new Uint32Array(444);
    for (y = 0; y < h; y++) for (x = 0; x < w; x++) {
      i = y * w + x; var o = i * 4, dr = d[o] - bg[0], dg = d[o + 1] - bg[1], db = d[o + 2] - bg[2], v = Math.sqrt(dr * dr + dg * dg + db * db);
      dm[i] = v; if (ring(x, y)) dh[v | 0]++;
    }
    var p90 = 0; a = 0; for (i = 0; i < 444; i++) { a += dh[i]; if (a >= rc * 0.9) { p90 = i; break; } }
    var p50 = 0; a = 0; for (i = 0; i < 444; i++) { a += dh[i]; if (a >= rc * 0.5) { p50 = i; break; } }
    var res = { quad: null, touch: 0, areaFrac: 0, plain: p50 <= 28, p50: p50, p90: p90 };
    if (!res.plain) return res;                       // background is not plain enough to segment
    var thr = Math.max(26, 2.2 * p50 + 12), mask = new Uint8Array(n);
    for (i = 0; i < n; i++) mask[i] = dm[i] > thr ? 1 : 0;
    var seen = new Uint8Array(n), stack = new Int32Array(n), best = null;
    for (i = 0; i < n; i++) if (mask[i] && !seen[i]) {
      var sp = 0, area = 0, st = i, ext = [1e9, -1e9, 1e9, -1e9], pts = [0, 0, 0, 0], tb = 0; stack[sp++] = i; seen[i] = 1;
      while (sp) {
        var q = stack[--sp], qx = q % w, qy = (q - qx) / w; area++;
        if (qx === 0 || qy === 0 || qx === w - 1 || qy === h - 1) tb++;
        if (qx + qy < ext[0]) { ext[0] = qx + qy; pts[0] = q; } if (qx + qy > ext[1]) { ext[1] = qx + qy; pts[2] = q; }
        if (qx - qy < ext[2]) { ext[2] = qx - qy; pts[3] = q; } if (qx - qy > ext[3]) { ext[3] = qx - qy; pts[1] = q; }
        if (qx > 0 && mask[q - 1] && !seen[q - 1]) { seen[q - 1] = 1; stack[sp++] = q - 1; }
        if (qx < w - 1 && mask[q + 1] && !seen[q + 1]) { seen[q + 1] = 1; stack[sp++] = q + 1; }
        if (qy > 0 && mask[q - w] && !seen[q - w]) { seen[q - w] = 1; stack[sp++] = q - w; }
        if (qy < h - 1 && mask[q + w] && !seen[q + w]) { seen[q + w] = 1; stack[sp++] = q + w; }
      }
      if (!best || area > best.area) best = { area: area, pts: pts.slice(), touch: tb, seed: st };
    }
    if (!best || best.area < n * 0.004) return res;
    res.areaFrac = best.area / n; res.touch = best.touch;
    res.quad = best.pts.map(function (q) { var qx = q % w; return { x: qx + 0.5, y: (q - qx) / w + 0.5 }; });
    // better corners: robust line through the blob boundary on each side (shadows / rounded corners are outliers)
    var comp = new Uint8Array(n), x0 = w, x1 = -1, y0 = h, y1 = -1, sp2 = 0; stack[sp2++] = best.seed; comp[best.seed] = 1;
    while (sp2) {
      var p = stack[--sp2], px = p % w, py = (p - px) / w;
      if (px < x0) x0 = px; if (px > x1) x1 = px; if (py < y0) y0 = py; if (py > y1) y1 = py;
      if (px > 0 && mask[p - 1] && !comp[p - 1]) { comp[p - 1] = 1; stack[sp2++] = p - 1; }
      if (px < w - 1 && mask[p + 1] && !comp[p + 1]) { comp[p + 1] = 1; stack[sp2++] = p + 1; }
      if (py > 0 && mask[p - w] && !comp[p - w]) { comp[p - w] = 1; stack[sp2++] = p - w; }
      if (py < h - 1 && mask[p + w] && !comp[p + w]) { comp[p + w] = 1; stack[sp2++] = p + w; }
    }
    var bwd = x1 - x0, bhd = y1 - y0, T1 = [], O1 = [], T2 = [], O2 = [], T3 = [], O3 = [], T4 = [], O4 = [];
    for (x = Math.round(x0 + bwd * 0.2); x <= x1 - bwd * 0.2; x++) {
      for (y = y0; y <= y1; y++) if (comp[y * w + x]) { T1.push(x); O1.push(y); break; }
      for (y = y1; y >= y0; y--) if (comp[y * w + x]) { T3.push(x); O3.push(y + 1); break; }
    }
    for (y = Math.round(y0 + bhd * 0.2); y <= y1 - bhd * 0.2; y++) {
      for (x = x0; x <= x1; x++) if (comp[y * w + x]) { T4.push(y); O4.push(x); break; }
      for (x = x1; x >= x0; x--) if (comp[y * w + x]) { T2.push(y); O2.push(x + 1); break; }
    }
    var lt = robustLine(T1, O1), lr2 = robustLine(T2, O2), lb = robustLine(T3, O3), ll = robustLine(T4, O4);
    if (lt && lr2 && lb && ll) {
      var cross = function (hl, vl) { var yy = (hl.a + hl.b * vl.a) / (1 - hl.b * vl.b); return { x: vl.a + vl.b * yy, y: yy }; };   // y = a+bx with x = a+by
      res.quad = [cross(lt, ll), cross(lt, lr2), cross(lb, lr2), cross(lb, ll)]; res.fits = [lt, lr2, lb, ll];
      // one ragged side (card colour = table colour there, or a shadow glued to it): rebuild it from the others
      var ragged = []; for (i = 0; i < 4; i++) if (res.fits[i].rms > 2 || res.fits[i].inl < 0.5) ragged.push(i);
      if (ragged.length === 1) rebuildSide(res.quad, ragged[0]);
    }
    return res;
  }

  // ------------------------------------------------------------------ homography + rectification
  function solve(A, bv) {
    var n = bv.length;
    for (var c = 0; c < n; c++) {
      var p = c;
      for (var r = c + 1; r < n; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
      var tmp = A[c]; A[c] = A[p]; A[p] = tmp; var tb = bv[c]; bv[c] = bv[p]; bv[p] = tb;
      var pv = A[c][c]; if (Math.abs(pv) < 1e-12) return null;
      for (r = c + 1; r < n; r++) {
        var f = A[r][c] / pv; if (!f) continue;
        for (var k = c; k < n; k++) A[r][k] -= f * A[c][k];
        bv[r] -= f * bv[c];
      }
    }
    var x = new Array(n);
    for (var i = n - 1; i >= 0; i--) { var s = bv[i]; for (var j = i + 1; j < n; j++) s -= A[i][j] * x[j]; x[i] = s / A[i][i]; }
    return x;
  }
  function homography(src, dst) {
    var A = [], b = [];
    for (var i = 0; i < 4; i++) {
      var x = src[i].x, y = src[i].y, u = dst[i].x, v = dst[i].y;
      A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.push(u);
      A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); b.push(v);
    }
    var h = solve(A, b); if (!h) return null; h.push(1); return h;
  }
  // Rectified card WITH a margin of MG px of background on every side (needed for edge / corner shape).
  // Supersamples when the photo is denser than 20 px/mm so that noise is averaged instead of aliased.
  function warpExt(img, quad) {
    var H = homography([{ x: 0, y: 0 }, { x: CW, y: 0 }, { x: CW, y: CH }, { x: 0, y: CH }], quad);
    var out = new Uint8ClampedArray(EW * EH * 4);
    if (!H) return { data: out, width: EW, height: EH };
    var sc = (dist(quad[0], quad[1]) + dist(quad[3], quad[2])) / 2 / CW;
    var ns = sc > 2.4 ? 3 : (sc > 1.35 ? 2 : 1), inv = 1 / (ns * ns);
    var w = img.width, h = img.height, d = img.data, maxx = w - 1.001, maxy = h - 1.001, st = w * 4, p = 0;
    var h0 = H[0], h1 = H[1], h2 = H[2], h3 = H[3], h4 = H[4], h5 = H[5], h6 = H[6], h7 = H[7];
    for (var y = 0; y < EH; y++) {
      for (var x = 0; x < EW; x++) {
        var r = 0, g = 0, b = 0;
        for (var a = 0; a < ns; a++) {
          var yy = y - MG + (a + 0.5) / ns, ax = h1 * yy + h2, ay = h4 * yy + h5, aw = h7 * yy + 1;
          for (var c = 0; c < ns; c++) {
            var xx = x - MG + (c + 0.5) / ns, wz = h6 * xx + aw;
            var sx = (h0 * xx + ax) / wz - 0.5, sy = (h3 * xx + ay) / wz - 0.5;
            if (sx < 0) sx = 0; else if (sx > maxx) sx = maxx;
            if (sy < 0) sy = 0; else if (sy > maxy) sy = maxy;
            var x0 = sx | 0, y0 = sy | 0, fx = sx - x0, fy = sy - y0, q = y0 * st + x0 * 4, q2 = q + st;
            var w00 = (1 - fx) * (1 - fy), w10 = fx * (1 - fy), w01 = (1 - fx) * fy, w11 = fx * fy;
            r += d[q] * w00 + d[q + 4] * w10 + d[q2] * w01 + d[q2 + 4] * w11;
            g += d[q + 1] * w00 + d[q + 5] * w10 + d[q2 + 1] * w01 + d[q2 + 5] * w11;
            b += d[q + 2] * w00 + d[q + 6] * w10 + d[q2 + 2] * w01 + d[q2 + 6] * w11;
          }
        }
        out[p] = r * inv; out[p + 1] = g * inv; out[p + 2] = b * inv; out[p + 3] = 255; p += 4;
      }
    }
    return { data: out, width: EW, height: EH };
  }
  function cropCard(E) {
    var out = new Uint8ClampedArray(CW * CH * 4), d = E.data;
    for (var y = 0; y < CH; y++) {
      var o = ((y + MG) * EW + MG) * 4;
      out.set(d.subarray(o, o + CW * 4), y * CW * 4);
    }
    return { data: out, width: CW, height: CH };
  }

  // ------------------------------------------------------------------ quality statistics on the rectified card
  // half-resolution planes of the card (630x880, 10 px/mm), reused by blur / glare / surface
  function halfPlanes(E) {
    var w = CW >> 1, h = CH >> 1, n = w * h, R = new Uint8Array(n), G = new Uint8Array(n), B = new Uint8Array(n), L = new Float32Array(n), d = E.data;
    for (var y = 0; y < h; y++) {
      var o = ((2 * y + MG) * EW + MG) * 4, o2 = o + EW * 4, i = y * w;
      for (var x = 0; x < w; x++, i++, o += 8, o2 += 8) {
        var r = (d[o] + d[o + 4] + d[o2] + d[o2 + 4] + 2) >> 2, g = (d[o + 1] + d[o + 5] + d[o2 + 1] + d[o2 + 5] + 2) >> 2, b = (d[o + 2] + d[o + 6] + d[o2 + 2] + d[o2 + 6] + 2) >> 2;
        R[i] = r; G[i] = g; B[i] = b; L[i] = 0.299 * r + 0.587 * g + 0.114 * b;
      }
    }
    return { w: w, h: h, R: R, G: G, B: B, L: L };
  }
  function qualityStats(HP) {
    var w = HP.w, h = HP.h, L = HP.L, n = w * h, hist = new Uint32Array(256), i, x, y;
    for (i = 0; i < n; i++) hist[L[i] | 0]++;
    function pct(p) { var t = n * p, a = 0; for (var k = 0; k < 256; k++) { a += hist[k]; if (a >= t) return k; } return 255; }
    // Laplacian variance (10 px/mm) and gradient energy for normalisation
    var s = 0, s2 = 0, ge = 0, c = 0;
    for (y = 1; y < h - 1; y++) for (x = 1; x < w - 1; x++) {
      i = y * w + x;
      var lp = 4 * L[i] - L[i - 1] - L[i + 1] - L[i - w] - L[i + w], gx = L[i + 1] - L[i - 1], gy = L[i + w] - L[i - w];
      s += lp; s2 += lp * lp; ge += gx * gx + gy * gy; c++;
    }
    var lapVar = s2 / c - (s / c) * (s / c), grad = ge / c;
    // blown-out (glare) map: all channels near clipping
    var R = HP.R, G = HP.G, B = HP.B, blown = new Uint8Array(n), nb = 0;
    for (i = 0; i < n; i++) if (R[i] >= 247 && G[i] >= 247 && B[i] >= 247) { blown[i] = 1; nb++; }
    // largest connected blob + coverage of corner boxes / edge bands
    var big = 0, seen = new Uint8Array(n), stack = new Int32Array(n);
    if (nb > 40) for (i = 0; i < n; i++) if (blown[i] && !seen[i]) {
      var sp = 0, area = 0; stack[sp++] = i; seen[i] = 1;
      while (sp) {
        var q = stack[--sp], qx = q % w; area++;
        if (qx > 0 && blown[q - 1] && !seen[q - 1]) { seen[q - 1] = 1; stack[sp++] = q - 1; }
        if (qx < w - 1 && blown[q + 1] && !seen[q + 1]) { seen[q + 1] = 1; stack[sp++] = q + 1; }
        if (q >= w && blown[q - w] && !seen[q - w]) { seen[q - w] = 1; stack[sp++] = q - w; }
        if (q < n - w && blown[q + w] && !seen[q + w]) { seen[q + w] = 1; stack[sp++] = q + w; }
      }
      if (area > big) big = area;
    }
    function frac(x0, y0, x1, y1) { var a = 0, t = 0; for (var yy = y0; yy < y1; yy++) for (var xx = x0; xx < x1; xx++) { t++; a += blown[yy * w + xx]; } return a / t; }
    var cb = 60, eb = 25;   // 6 mm corner box, 2.5 mm edge band (half-res px)
    var cornerMax = Math.max(frac(0, 0, cb, cb), frac(w - cb, 0, w, cb), frac(w - cb, h - cb, w, h), frac(0, h - cb, cb, h));
    var edgeMax = Math.max(frac(0, 0, w, eb), frac(0, h - eb, w, h), frac(0, 0, eb, h), frac(w - eb, 0, w, h));
    return { p50: pct(0.5), p95: pct(0.95), p99: pct(0.99), lapVar: lapVar, grad: grad, sharp: lapVar / (grad + 20),
      blownFrac: nb / n, blobMm2: big / 100, glareCorner: cornerMax, glareEdge: edgeMax };
  }

  // ------------------------------------------------------------------ centering
  // side strips: s runs along the side, d is the depth from the card edge towards the inside (card px)
  function sidePt(side, s, d, o) {
    if (side === 0) { o[0] = s; o[1] = d; } else if (side === 2) { o[0] = s; o[1] = CH - d; }
    else if (side === 3) { o[0] = d; o[1] = s; } else { o[0] = CW - d; o[1] = s; }
  }
  function measureSide(E, side) {
    var L = (side === 0 || side === 2) ? CW : CH, s0 = L * 0.14, s1 = L * 0.86, NC = 8, cl = (s1 - s0) / NC;
    var D0 = -30, D1 = 240, ND = D1 - D0 + 1, ns = Math.floor(cl / 2), pt = [0, 0], d = E.data;
    var buf = [new Float32Array(ns), new Float32Array(ns), new Float32Array(ns)];
    var chunks = [], c;
    for (c = 0; c < NC; c++) {
      var mr = new Float32Array(ND), mg = new Float32Array(ND), mb = new Float32Array(ND), sp = new Float32Array(ND), k, j, ch;
      for (k = 0; k < ND; k++) {
        for (j = 0; j < ns; j++) {
          sidePt(side, s0 + c * cl + j * 2 + 0.5, D0 + k + 0.5, pt);
          var o = (((pt[1] + MG) | 0) * EW + ((pt[0] + MG) | 0)) * 4;
          buf[0][j] = d[o]; buf[1][j] = d[o + 1]; buf[2][j] = d[o + 2];
        }
        var spread = 0;
        for (ch = 0; ch < 3; ch++) { buf[ch].sort(); var q1 = buf[ch][ns >> 2], q3 = buf[ch][(3 * ns) >> 2]; if (q3 - q1 > spread) spread = q3 - q1; }
        mr[k] = buf[0][ns >> 1]; mg[k] = buf[1][ns >> 1]; mb[k] = buf[2][ns >> 1]; sp[k] = spread;
      }
      var i8 = 8 - D0, i24 = 24 - D0, br = med(mr.subarray(i8, i24)), bg = med(mg.subarray(i8, i24)), bb = med(mb.subarray(i8, i24));
      // distance from the border colour per depth = 30th percentile over the chunk: at least 70 % of the pixels
      // of that row must have left the border colour. Small print inside the border (copyright line, set
      // symbol) covers less than that and is ignored; a frame line or the artwork box covers all of it.
      var ds = new Float32Array(ND), db = buf[0], p30 = Math.floor(ns * 0.22);
      for (k = 0; k < ND; k++) {
        for (j = 0; j < ns; j++) {
          sidePt(side, s0 + c * cl + j * 2 + 0.5, D0 + k + 0.5, pt);
          var o2 = (((pt[1] + MG) | 0) * EW + ((pt[0] + MG) | 0)) * 4, a = d[o2] - br, b2 = d[o2 + 1] - bg, c2 = d[o2 + 2] - bb;
          db[j] = Math.sqrt(a * a + b2 * b2 + c2 * c2);
        }
        db.sort(); ds[k] = db[p30];
      }
      var noise = med(ds.subarray(i8, i24)), uni = med(sp.subarray(i8, i24)), thr = Math.max(16, 5 * noise + 6);
      // inner transition: first depth >= 0.7 mm where the median colour leaves the border colour and stays away
      var inner = NaN, plateau = 0;
      for (k = 14 - D0; k < ND - 9; k++) {
        if (ds[k] > thr && ds[k + 1] > thr && ds[k + 2] > thr && ds[k + 3] > thr && ds[k + 4] > thr) {
          plateau = med(ds.subarray(k + 1, k + 9));
          var lv = Math.max(thr * 0.5, plateau * 0.5), kk = k;
          while (kk > i8 && ds[kk] > lv) kk--;
          inner = D0 + kk + (lv - ds[kk]) / ((ds[kk + 1] - ds[kk]) || 1) + 0.5;
          break;
        }
      }
      // outer transition (real card edge in the rectified image): background -> border colour
      var outer = NaN, bgD = med(ds.subarray(0, 20));
      if (bgD > 22) {
        var gm = 0, gk = -1, k2, gd;                 // steepest fall of the distance, depths -16..+10 px
        for (k2 = 14; k2 <= 40; k2++) { gd = ds[k2 - 2] - ds[k2 + 2]; if (gd > gm) { gm = gd; gk = k2; } }
        if (gk > 0 && gm > bgD * 0.3) {
          var gs = 0, gc = 0;
          for (k2 = gk - 3; k2 <= gk + 3; k2++) { gd = ds[k2 - 2] - ds[k2 + 2]; if (gd > 0) { gs += gd; gc += gd * k2; } }
          outer = D0 + gc / gs + 0.5;
        }
      }
      chunks.push({ inner: inner, outer: outer, uni: uni, plateau: plateau, col: [br, bg, bb], bgD: bgD });
    }
    var ws = [], os = [], us = [];
    for (c = 0; c < NC; c++) { if (chunks[c].outer === chunks[c].outer) os.push(chunks[c].outer); us.push(chunks[c].uni); }
    var outerM = os.length >= NC / 2 ? med(os) : 0;
    for (c = 0; c < NC; c++) if (chunks[c].inner === chunks[c].inner) ws.push(chunks[c].inner - outerM);
    // largest group of chunks that agree within 0.3 mm; on a tie the WIDER border wins (dense small print in
    // the border, like the copyright line, can only make a chunk stop too early, never too late)
    var wm = NaN, agree = 0, c5;
    for (c = 0; c < ws.length; c++) {
      var cntA = 0, grp = [];
      for (c5 = 0; c5 < ws.length; c5++) if (Math.abs(ws[c5] - ws[c]) <= 6) { cntA++; grp.push(ws[c5]); }
      var gmed = med(grp);
      if (cntA > agree || (cntA === agree && gmed > wm + 6)) { agree = cntA; wm = gmed; }
    }
    var cr = [], cg = [], cb = [];
    for (c = 0; c < NC; c++) { cr.push(chunks[c].col[0]); cg.push(chunks[c].col[1]); cb.push(chunks[c].col[2]); }
    return { width: wm, found: ws.length, agree: agree / NC, outer: outerM, outerOk: os.length >= NC / 2, uni: med(us),
      col: [med(cr), med(cg), med(cb)], valid: ws.length >= 5 && agree >= 4 && wm >= 18 && wm <= 232, chunks: chunks };
  }
  function measureCentering(E) {
    var S = [], i, allValid = true, agree = 0, uni = 0, outerOk = true;
    for (i = 0; i < 4; i++) { S.push(measureSide(E, i)); if (!S[i].valid) allValid = false; agree += S[i].agree / 4; uni = Math.max(uni, S[i].uni); if (!S[i].outerOk) outerOk = false; }
    var res = { lr: null, tb: null, borders: { left: null, right: null, top: null, bottom: null }, inner: { x: 0, y: 0, w: CW, h: CH },
      method: 'none', confidence: 0, worst: null, _sides: S };
    if (!allValid) return res;
    // the four border strips must be the same printed colour (allow lighting differences)
    var m = [0, 1, 2].map(function (c) { return med(S.map(function (s) { return s.col[c]; })); }), colOk = true;
    for (i = 0; i < 4; i++) {
      var dc = Math.sqrt(Math.pow(S[i].col[0] - m[0], 2) + Math.pow(S[i].col[1] - m[1], 2) + Math.pow(S[i].col[2] - m[2], 2));
      if (dc > 75) colOk = false;
    }
    if (!colOk) return res;
    var t = S[0].width, r = S[1].width, b = S[2].width, l = S[3].width;
    res.method = uni <= 26 ? 'border' : 'frame';
    res.borders = { left: r2(l / PPM), right: r2(r / PPM), top: r2(t / PPM), bottom: r2(b / PPM) };
    var a = r1(100 * l / (l + r)), a2 = r1(100 * t / (t + b));
    res.lr = [a, r1(100 - a)]; res.tb = [a2, r1(100 - a2)];
    res.worst = Math.max(a, r1(100 - a), a2, r1(100 - a2));
    res.inner = { x: Math.round(S[3].outer + l), y: Math.round(S[0].outer + t), w: 0, h: 0 };
    res.inner.w = Math.round(CW - S[1].outer - r) - res.inner.x; res.inner.h = Math.round(CH - S[2].outer - b) - res.inner.y;
    res.confidence = r2(clamp(0.95 * Math.min(1, agree + 0.1) * (outerOk ? 1 : 0.75) * (res.method === 'frame' ? 0.7 : 1), 0, 1));
    return res;
  }
  var CEN_FRONT = [[55, 10], [60, 9], [65, 8], [70, 7], [80, 6], [85, 5], [90, 4], [95, 3], [100, 2]];
  var CEN_BACK = [[75, 10], [90, 9], [95, 7.5], [100, 6]];
  function centerScore(worst, side) { return r1(pw(side === 'back' ? CEN_BACK : CEN_FRONT, worst)); }

  // ------------------------------------------------------------------ perimeter scan (corners + edges)
  function buildPerimeter(r, arcsOnly) {
    var X = [], Y = [], NX = [], NY = [], Z = [], AR = [], i, n, a;
    function push(x, y, nx, ny, arc) {
      var du = Math.min(x, CW - x), dv = Math.min(y, CH - y), z;
      if (du < CZ && dv < CZ) z = 4 + (y < CH / 2 ? (x < CW / 2 ? 0 : 1) : (x < CW / 2 ? 3 : 2));
      else z = ny > 0.5 ? 0 : (nx < -0.5 ? 1 : (ny < -0.5 ? 2 : 3));
      X.push(x); Y.push(y); NX.push(nx); NY.push(ny); Z.push(z); AR.push(arc);
    }
    function arc(cx, cy, a0) {
      n = Math.ceil(Math.PI * r / 2);
      for (i = 0; i <= n; i++) { a = a0 + (Math.PI / 2) * i / n; push(cx + r * Math.cos(a), cy + r * Math.sin(a), -Math.cos(a), -Math.sin(a), 1); }
    }
    if (!arcsOnly) for (i = r + 1; i < CW - r; i++) push(i, 0, 0, 1, 0);
    arc(CW - r, r, -Math.PI / 2);
    if (!arcsOnly) for (i = r + 1; i < CH - r; i++) push(CW, i, -1, 0, 0);
    arc(CW - r, CH - r, 0);
    if (!arcsOnly) for (i = CW - r - 1; i > r; i--) push(i, CH, 0, -1, 0);
    arc(r, CH - r, Math.PI / 2);
    if (!arcsOnly) for (i = CH - r - 1; i > r; i--) push(0, i, 1, 0, 0);
    arc(r, r, Math.PI);
    return { n: X.length, x: Float32Array.from(X), y: Float32Array.from(Y), nx: Float32Array.from(NX), ny: Float32Array.from(NY), zone: Int8Array.from(Z), arc: Uint8Array.from(AR) };
  }
  // silhouette position along the inward normal for every perimeter sample (px, + = inside), NaN if no contrast
  function edgeOffsets(E, P) {
    var n = P.n, e = new Float32Array(n), D0 = -13, ND = 27, g = new Float32Array(ND), s = new Float32Array(ND), cr = new Float32Array(ND), cg = new Float32Array(ND), cb = new Float32Array(ND), i, k;
    for (i = 0; i < n; i++) {
      var bx = P.x[i] + MG - 0.5, by = P.y[i] + MG - 0.5;
      // profile = minus the colour distance to the card colour 0.5 mm inside (works when only the hue differs,
      // e.g. navy on brown wood; whitening counts as "not card colour", so it pushes the edge inwards)
      var ir = 0, ig = 0, ib = 0;
      for (k = 0; k < ND; k++) {
        sampRGB(E, bx + P.nx[i] * (D0 + k), by + P.ny[i] * (D0 + k)); cr[k] = _s[0]; cg[k] = _s[1]; cb[k] = _s[2];
        if (k >= ND - 4) { ir += _s[0] / 4; ig += _s[1] / 4; ib += _s[2] / 4; }
      }
      for (k = 0; k < ND; k++) g[k] = -Math.sqrt((cr[k] - ir) * (cr[k] - ir) + (cg[k] - ig) * (cg[k] - ig) + (cb[k] - ib) * (cb[k] - ib));
      var outer = (g[0] + g[1] + g[2] + g[3]) / 4, inner = (g[ND - 1] + g[ND - 2] + g[ND - 3] + g[ND - 4]) / 4, ct = inner - outer;
      if (Math.abs(ct) < 25) { e[i] = NaN; continue; }
      var pol = ct > 0 ? 1 : -1, m = 0, kp = -1;
      s[0] = g[0]; s[ND - 1] = g[ND - 1];
      for (k = 1; k < ND - 1; k++) s[k] = (g[k - 1] + 2 * g[k] + g[k + 1]) * 0.25;
      for (k = 2; k < ND - 2; k++) { var dv = pol * (s[k + 1] - s[k - 1]); if (dv > m) { m = dv; kp = k; } }
      if (kp < 0) { e[i] = NaN; continue; }
      var sw = 0, sc = 0;
      for (k = Math.max(1, kp - 3); k <= Math.min(ND - 2, kp + 3); k++) { var w2 = pol * (s[k + 1] - s[k - 1]); if (w2 > 0) { sw += w2; sc += w2 * k; } }
      e[i] = D0 + sc / sw;
    }
    return e;
  }
  function fitRadius(E, base) {
    function cost(r) {
      var P = buildPerimeter(r, true), e = edgeOffsets(E, P), sums = [0, 0, 0, 0], cnt = [0, 0, 0, 0];
      for (var i = 0; i < P.n; i++) { var z = P.zone[i] - 4, v = e[i] === e[i] ? Math.min(6, Math.abs(e[i] - base)) : 3; sums[z] += v; cnt[z]++; }
      var c = [0, 1, 2, 3].map(function (k) { return sums[k] / cnt[k]; }).sort(num);
      return (c[1] + c[2]) / 2;
    }
    var best = 60, bc = 1e9, r, c;
    for (r = 36; r <= 84; r += 6) { c = cost(r); if (c < bc) { bc = c; best = r; } }
    var r0 = best;
    for (r = r0 - 4; r <= r0 + 4; r += 2) { if (r === r0) continue; c = cost(r); if (c < bc) { bc = c; best = r; } }
    return { r: best, cost: bc };
  }
  function runsOf(flag, n, minLen, gap) {   // runs of truthy entries, merging gaps <= gap
    var out = [], st = -1, last = -1, i;
    for (i = 0; i < n; i++) {
      if (flag[i]) { if (st < 0) st = i; else if (i - last > gap + 1) { if (last - st + 1 >= minLen) out.push([st, last]); st = i; } last = i; }
    }
    if (st >= 0 && last - st + 1 >= minLen) out.push([st, last]);
    return out;
  }
  function perimeterScan(E, opts) {
    opts = opts || {};
    var white = Math.max(235, opts.white || 235), blurPx = opts.blurPx || 1.5, i, k, c;
    // 1. outer silhouette, corner radius
    var P0 = buildPerimeter(60, false), e0 = edgeOffsets(E, P0), st = [];
    for (i = 0; i < P0.n; i++) if (!P0.arc[i] && P0.zone[i] < 4 && e0[i] === e0[i]) st.push(e0[i]);
    var base = st.length > 200 ? med(st) : 0, rf = fitRadius(E, base), rad = rf.r;
    var P = rad === 60 ? P0 : buildPerimeter(rad, false), e = rad === 60 ? e0 : edgeOffsets(E, P), n = P.n;
    // 2. colour profiles along the inward normal, depths 0..29 px
    var ND = 30, C = new Float32Array(n * ND * 3), ref = new Float32Array(n * 3), bgS = [0, 0, 0], inS = [0, 0, 0], bgc = 0, lumB = new Float32Array(13), ordB = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    for (i = 0; i < n; i++) {
      var bx = P.x[i] + MG - 0.5, by = P.y[i] + MG - 0.5, o = i * ND * 3, r = 0, g = 0, b = 0;
      for (k = 0; k < ND; k++) {
        sampRGB(E, bx + P.nx[i] * (k + 0.5 + base), by + P.ny[i] * (k + 0.5 + base));
        C[o + k * 3] = _s[0]; C[o + k * 3 + 1] = _s[1]; C[o + k * 3 + 2] = _s[2];
        if (k >= 12 && k <= 24) { lumB[k - 12] = 0.299 * _s[0] + 0.587 * _s[1] + 0.114 * _s[2]; ordB[k - 12] = k; }
      }
      // inner reference 0.6-1.2 mm deep: mean of the 3rd-6th brightest samples (ignores dark small print and
      // a possible single sparkle)
      ordB.sort(function (u, v) { return lumB[v - 12] - lumB[u - 12]; });
      for (k = 2; k < 6; k++) { r += C[o + ordB[k] * 3]; g += C[o + ordB[k] * 3 + 1]; b += C[o + ordB[k] * 3 + 2]; }
      r *= 13 / 4; g *= 13 / 4; b *= 13 / 4;
      ref[i * 3] = r / 13; ref[i * 3 + 1] = g / 13; ref[i * 3 + 2] = b / 13;
      if (i % 8 === 0) { sampRGB(E, bx - P.nx[i] * 14, by - P.ny[i] * 14); bgS[0] += _s[0]; bgS[1] += _s[1]; bgS[2] += _s[2]; inS[0] += r / 13; inS[1] += g / 13; inS[2] += b / 13; bgc++; }
    }
    // "light background" = mixing background into the card colour (blur) would look like whitening
    var lq = [0, 0, 0], lv = [0, 0, 0], lqq = 0, lvv = 0, lqv = 0;
    for (c = 0; c < 3; c++) { lq[c] = (bgS[c] - inS[c]) / bgc; lv[c] = white - inS[c] / bgc; lqq += lq[c] * lq[c]; lvv += lv[c] * lv[c]; lqv += lq[c] * lv[c]; }
    var lt2 = lqv / (lvv || 1), lperp = Math.sqrt(Math.max(0, lqq - lt2 * lt2 * lvv)), lightBg = lt2 > 0.25 && lperp < 0.6 * lt2 * Math.sqrt(lvv) + 10;
    // 3. reference colour per sample: wide running median where the border is uniform, local median otherwise
    var R = new Float32Array(n * 3), uniform = new Uint8Array(n), tmp = new Float32Array(40), uniCount = 0, m;
    for (i = 0; i < n; i++) {
      var worst = 0, wide = [0, 0, 0];
      for (c = 0; c < 3; c++) {
        m = 0;
        for (k = -15; k <= 15; k++) tmp[m++] = ref[((i + k * 8 + n * 4) % n) * 3 + c];
        var sub = tmp.subarray(0, m); sub.sort(); wide[c] = sub[m >> 1];
        var iq = sub[(3 * m) >> 2] - sub[m >> 2]; if (iq > worst) worst = iq;
      }
      if (worst < 24) { uniform[i] = 1; uniCount++; R[i * 3] = wide[0]; R[i * 3 + 1] = wide[1]; R[i * 3 + 2] = wide[2]; }
      else {       // artwork reaches the edge: compare with the WHITEST inner colour nearby (a white shape that
        var bq = i * 3, bv = -1;           // runs obliquely into the edge is print, not wear)
        for (k = -6; k <= 6; k++) { var q2 = ((i + k * 3 + n) % n) * 3, mn3 = Math.min(ref[q2], ref[q2 + 1], ref[q2 + 2]); if (mn3 > bv) { bv = mn3; bq = q2; } }
        R[i * 3] = ref[bq]; R[i * 3 + 1] = ref[bq + 1]; R[i * 3 + 2] = ref[bq + 2];
      }
    }
    // no plain printed border around most of the card (full art): wear cannot be told from artwork on this side
    var plainBorder = uniCount >= 0.3 * n;
    if (!plainBorder) { uniform.fill(0); }
    // 3b. glare over the border: the strip 0.6-1.2 mm inside the edge must have the same colour all round, up to
    // a smooth lighting gradient (plane fit). A long stretch that is much brighter and not more colourful = glare.
    var glareMm = 0, whiteG = Math.max(185, opts.white || 235);   // photo white level (not floored)
    if (uniCount > 0.6 * n && plainBorder) {
      var Lm = new Float32Array(n), Cm = new Float32Array(n), pa = 0, pb = 0, pc = 0, cs = [], it, res0;
      for (i = 0; i < n; i++) { r = ref[i * 3]; g = ref[i * 3 + 1]; b = ref[i * 3 + 2]; Lm[i] = 0.299 * r + 0.587 * g + 0.114 * b; Cm[i] = Math.max(r, g, b) - Math.min(r, g, b); if (i % 7 === 0) cs.push(Cm[i]); }
      var medC = med(cs), lsub = []; for (i = 0; i < n; i += 7) lsub.push(Lm[i]); pa = med(lsub);
      for (it = 0; it < 3; it++) {
        var A3 = [[0, 0, 0], [0, 0, 0], [0, 0, 0]], B3 = [0, 0, 0];
        for (i = 0; i < n; i += 3) {
          var fx = P.x[i] / CW - 0.5, fy = P.y[i] / CH - 0.5; res0 = Lm[i] - (pa + pb * fx + pc * fy);
          if (Math.abs(res0) > 14) continue;
          var bv3 = [1, fx, fy];
          for (k = 0; k < 3; k++) { B3[k] += bv3[k] * Lm[i]; for (c = 0; c < 3; c++) A3[k][c] += bv3[k] * bv3[c]; }
        }
        var sol = solve(A3, B3); if (!sol) break; pa = sol[0]; pb = sol[1]; pc = sol[2];
      }
      var gf = new Uint8Array(n);
      for (i = 0; i < n; i++) { var pr = pa + pb * (P.x[i] / CW - 0.5) + pc * (P.y[i] / CH - 0.5); gf[i] = (Lm[i] - pr > Math.max(16, 0.09 * pr) && Lm[i] >= 0.92 * whiteG && Cm[i] < (medC < 25 ? medC + 12 : medC - Math.max(10, 0.25 * medC))) ? 1 : 0; }
      var gr = runsOf(gf, n, 240, 12);
      for (k = 0; k < gr.length; k++) {
        // a printed white panel that reaches the edge starts and stops abruptly; a reflection fades in and out
        var g0 = gr[k][0], g1 = gr[k][1], gm2 = 0, gp = 0;
        for (i = g0; i <= g1; i++) { gm2 += Lm[i]; gp += pa + pb * (P.x[i] / CW - 0.5) + pc * (P.y[i] / CH - 0.5); }
        var stepG = (gm2 - gp) / (g1 - g0 + 1);
        var sharpA = Math.abs(Lm[(g0 + 8) % n] - Lm[(g0 - 8 + n) % n]) > 0.5 * stepG, sharpB = Math.abs(Lm[(g1 + 8) % n] - Lm[(g1 - 8 + n) % n]) > 0.5 * stepG;
        if (sharpA && sharpB) continue;
        var washed = 0, wn = 0;
        for (i = g0; i <= g1; i += 4) {
          sampRGB(E, P.x[i] + MG - 0.5 + P.nx[i] * 90, P.y[i] + MG - 0.5 + P.ny[i] * 90); wn++;
          if (Math.min(_s[0], _s[1], _s[2]) >= 0.78 * whiteG && Math.max(_s[0], _s[1], _s[2]) - Math.min(_s[0], _s[1], _s[2]) < 45) washed++;
        }
        if (washed < 0.6 * wn) continue;
        glareMm = Math.max(glareMm, (g1 - g0 + 1) / PPM);
      }
    }
    for (i = 0; i < n; i++) {
      if (Math.min(ref[i * 3], ref[i * 3 + 1], ref[i * 3 + 2]) > Math.min(R[i * 3], R[i * 3 + 1], R[i * 3 + 2]) + 6) { R[i * 3] = ref[i * 3]; R[i * 3 + 1] = ref[i * 3 + 1]; R[i * 3 + 2] = ref[i * 3 + 2]; }
    }
    // 4. whiteness of the outermost 0.1-0.5 mm relative to the reference colour
    var d0 = lightBg ? clamp(Math.round(2 + blurPx * 0.8), 3, 8) : 2, W = new Float32Array(n), VL = new Float32Array(n), meas = new Uint8Array(n), nMeas = 0;
    for (i = 0; i < n; i++) {
      var vr = white - R[i * 3], vg = white - R[i * 3 + 1], vb = white - R[i * 3 + 2], vv = vr * vr + vg * vg + vb * vb, vl = Math.sqrt(vv);
      VL[i] = vl;
      if (vl < 35) { W[i] = 0; continue; }           // border already (almost) white: wear cannot be seen
      meas[i] = 1; nMeas++;
      var t1 = 0, t2 = 0; o = i * ND * 3;
      for (k = d0; k < d0 + 8; k++) {
        var qr = C[o + k * 3] - R[i * 3], qg = C[o + k * 3 + 1] - R[i * 3 + 1], qb = C[o + k * 3 + 2] - R[i * 3 + 2];
        var t = (qr * vr + qg * vg + qb * vb) / vv; if (t <= 0.05) continue;
        var pp = qr * qr + qg * qg + qb * qb - t * t * vv, perp = pp > 0 ? Math.sqrt(pp) : 0;
        if (perp > 0.6 * t * vl + 10) continue;
        if (t > t1) { t2 = t1; t1 = t; } else if (t > t2) t2 = t;
      }
      // print that crosses the border (art breaking the frame, a white panel) is white deeper inside too;
      // wear is confined to the outermost half millimetre -> subtract the whiteness of the local inner strip
      var lr0 = ref[i * 3] - R[i * 3], lg0 = ref[i * 3 + 1] - R[i * 3 + 1], lb0 = ref[i * 3 + 2] - R[i * 3 + 2], tin = (lr0 * vr + lg0 * vg + lb0 * vb) / vv;
      if (tin > 0) t2 -= tin;
      W[i] = t2 > 1 ? 1 : (t2 > 0 ? t2 : 0);
    }
    // per-side baseline: a thin bright line that runs along the WHOLE side is print (white outline), a
    // sharpening halo or the card stock seen at an angle - not wear. Only what exceeds it counts.
    var bs = [[], [], [], []], baseW = [0, 0, 0, 0];
    for (i = 0; i < n; i++) if (P.zone[i] < 4 && meas[i]) bs[P.zone[i]].push(W[i]);
    for (k = 0; k < 4; k++) baseW[k] = bs[k].length > 50 ? med(bs[k]) : 0;
    // Wear is only scored where the card has a plain printed border: most of the side uniform, no printed light
    // outline along it (baseline), and - on fronts - a border the centering step could measure. Everything else
    // (full art, art breaking the frame, rainbow/white outlines) is reported as "not measurable on this side".
    var sidePlain = [false, false, false, false], su = [0, 0, 0, 0], st4 = [0, 0, 0, 0];
    for (i = 0; i < n; i++) if (P.zone[i] < 4) { st4[P.zone[i]]++; if (uniform[i] && meas[i]) su[P.zone[i]]++; }
    for (k = 0; k < 4; k++) sidePlain[k] = opts.borderOk !== false && st4[k] > 0 && su[k] >= 0.75 * st4[k] && baseW[k] < 0.2;
    for (i = 0; i < n; i++) {
      var zz = P.zone[i];
      if (zz < 4 ? !sidePlain[zz] : !(sidePlain[(zz - 4 + 3) % 4] && sidePlain[(zz - 4) % 4])) uniform[i] = 0;
    }
    var ex = new Float32Array(n), wWhite = new Float32Array(n);
    for (i = 0; i < n; i++) {
      if (!meas[i]) continue;
      var z = P.zone[i], bw = z < 4 ? baseW[z] : Math.max(baseW[(z - 4 + 3) % 4], baseW[(z - 4) % 4]);
      var a = W[(i + n - 1) % n], b2 = W[i], c2 = W[(i + 1) % n], mid = Math.max(Math.min(a, b2), Math.min(Math.max(a, b2), c2));
      ex[i] = mid - bw;
      // weaker evidence where the border is light (few grey levels of headroom) or where artwork reaches the edge
      var need = Math.max(0.2, 20 / VL[i]);
      if (uniform[i] && ex[i] > need) wWhite[i] = Math.min(1, ex[i] / Math.max(0.45, 2 * need));
    }
    // 5. silhouette pushed inwards (nick, missing tip, or whitening that melts into a light background)
    var dev = new Float32Array(n), dmg = new Float32Array(n), isWhite = new Uint8Array(n), winM = base, v, m5 = [0, 0, 0, 0, 0];
    for (i = 0; i < n; i++) {
      if (i % 16 === 0) { var win = []; for (k = -100; k <= 100; k += 4) { v = e[(i + k + n) % n]; if (v === v) win.push(v); } winM = win.length > 10 ? med(win) : base; }
      for (k = 0; k < 5; k++) { v = e[(i + k - 2 + n) % n]; m5[k] = v === v ? v : winM; }
      var ref0 = P.arc[i] || P.zone[i] >= 4 ? base : winM;
      dev[i] = med(m5) - ref0;
      var wd = uniform[i] ? clamp((dev[i] - 3) / 4, 0, 1) : 0;
      dmg[i] = Math.max(wWhite[i], wd); isWhite[i] = wWhite[i] >= wd ? 1 : 0;
    }
    function box(i0, i1, depth) {
      var x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
      for (var j = i0; j <= i1; j++) for (var t = 0; t < 2; t++) {
        var x = P.x[j] + P.nx[j] * depth * t, y = P.y[j] + P.ny[j] * depth * t;
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      }
      x0 = clamp(Math.floor(x0) - 2, 0, CW); y0 = clamp(Math.floor(y0) - 2, 0, CH); x1 = clamp(Math.ceil(x1) + 2, 0, CW); y1 = clamp(Math.ceil(y1) + 2, 0, CH);
      return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
    }
    // 6. edges
    var flag = new Uint8Array(n); for (i = 0; i < n; i++) flag[i] = dmg[i] > 0.15 ? 1 : 0;
    var edges = [], corners = [], runs = runsOf(flag, n, 5, 3), j, mdl, bxm;
    for (k = 0; k < 4; k++) {
      var marks = [], eff = 0, cnt = 0, nm = 0, tot = 0, nk = 0;
      for (i = 0; i < n; i++) if (P.zone[i] === k) { tot++; if (meas[i]) nm++; }
      for (j = 0; j < runs.length; j++) {
        mdl = (runs[j][0] + runs[j][1]) >> 1; if (P.zone[mdl] !== k) continue;
        var sm = 0, wh = 0, ln = runs[j][1] - runs[j][0] + 1; for (i = runs[j][0]; i <= runs[j][1]; i++) { sm += dmg[i]; wh += isWhite[i]; }
        bxm = box(runs[j][0], runs[j][1], 14); bxm.strength = r2(clamp(sm / ln, 0.05, 1)); bxm.kind = wh * 2 >= ln ? 'white' : 'nick'; marks.push(bxm);
        if (bxm.kind === 'white') cnt++; else nk++;
        eff += sm;
      }
      var effMm = eff / PPM, sc = 10 - pw([[0.2, 0], [0.5, 0.5], [1.5, 1], [4, 2], [8, 3], [15, 4], [30, 5.5], [60, 7]], effMm);
      var un = 0; for (i = 0; i < n; i++) if (P.zone[i] === k && uniform[i] && meas[i]) un++;
      var rel = (tot ? un / tot : 0) * (baseW[k] > 0.45 ? 0.3 : 1), note, artEdge = tot && (tot - un) / tot > 0.5 && nm / tot > 0.5;
      if (rel < 0.3 && !marks.length) note = 'Bordo ' + IT_SIDE[SIDES[k]] + (artEdge ? ': l\'illustrazione arriva fino al bordo, l\'usura si giudica meglio dal retro.' : ': colore troppo chiaro per misurare l\'usura da questa foto.');
      else if (!marks.length || effMm < 0.2) note = 'Bordo ' + IT_SIDE[SIDES[k]] + ': pulito.';
      else note = 'Bordo ' + IT_SIDE[SIDES[k]] + ': ' + (cnt ? cnt + (cnt === 1 ? ' segno bianco' : ' segni bianchi') : '') + (cnt && nk ? ' e ' : '') + (nk ? nk + (nk === 1 ? ' tacca' : ' tacche') : '') + ' (circa ' + itNum(effMm) + ' mm in tutto).';
      edges.push({ name: SIDES[k], score: r1(clamp(sc, 1, 10)), marks: marks, note: note, effMm: r2(effMm), reliability: r2(rel), baseline: r2(baseW[k]) });
    }
    // 7. corners: damaged contour length (white or missing) + overall roundness
    for (k = 0; k < 4; k++) {
      var z4 = 4 + k, ef = 0, efW = 0, sd = 0, si = 0, sn = 0, bad = 0, ms = 0, msAll = 0, tt = 0;
      for (i = 0; i < n; i++) {
        if (P.zone[i] !== z4) continue;
        tt++; if (meas[i] && uniform[i]) ms++; if (meas[i]) msAll++;
        if (flag[i]) { ef += dmg[i]; if (isWhite[i]) efW += dmg[i]; }
        if (P.arc[i]) { if (e[i] === e[i]) { sd += Math.abs(e[i] - base); si += Math.max(0, e[i] - base); sn++; } else bad++; }
      }
      var badFrac = (sn + bad) ? bad / (sn + bad) : 1, okShape = badFrac < 0.3 && sidePlain[(k + 3) % 4] && sidePlain[k];
      var shape = sn && okShape ? sd / sn / PPM : 0, inward = sn && okShape ? si / sn / PPM : 0;
      var lenMm = ef / PPM, whitening = clamp(lenMm / 4, 0, 1);
      var pLen = pw([[0.15, 0], [0.3, 0.5], [0.6, 1], [1.2, 2], [2.5, 3], [4, 4], [7, 5.5], [12, 7]], lenMm), pSh = pw([[0.1, 0], [0.18, 0.5], [0.3, 1.5], [0.6, 3], [1, 5]], shape);
      var pen = Math.max(pLen, pSh) + 0.3 * Math.min(pLen, pSh);
      var cx = (k === 0 || k === 3) ? 0 : CW - 120, cy = k < 2 ? 0 : CH - 120, relc = tt ? ms / tt : 0, nt = 'Angolo ' + IT_CORN[CORN[k]] + ': ';
      if (relc < 0.3 && pen < 0.5) nt += (msAll > 0.5 * tt ? 'l\'illustrazione arriva fino al bordo, l\'usura si giudica meglio dal retro.' : 'bordo troppo chiaro per misurare l\'usura da questa foto.');
      else if (pen < 0.25) nt += 'pulito.';
      else {
        var parts = [];
        if (lenMm >= 0.15) parts.push((efW * 2 >= ef ? 'bianco' : 'consumato') + ' per circa ' + itNum(lenMm) + ' mm');
        if (pSh >= 0.5) parts.push(inward > shape * 0.6 ? 'punta schiacciata o mancante' : 'forma non regolare');
        nt += (parts.length ? parts.join(', ') : 'piccolo segno') + '.';
      }
      corners.push({ name: CORN[k], score: r1(clamp(10 - pen, 1, 10)), whitening: r2(whitening), box: { x: cx, y: cy, w: 120, h: 120 }, note: nt,
        whiteMm: r2(lenMm), shapeMm: r2(shape), reliability: r2(relc * (1 - badFrac)) });
    }
    if (opts.debug) opts.debug({ ref: ref, gf: typeof gf === "undefined" ? null : gf, glareMm: glareMm, uniCount: uniCount, P: P, W: W, ex: ex, uniform: uniform, VL: VL, meas: meas, e: e, dmg: dmg, R: R, C: C, ND: ND, base: base, baseW: baseW, d0: d0, white: white });
    return { corners: corners, edges: edges, radiusMm: rad / PPM, radiusCost: rf.cost, base: base, uniformFrac: uniCount / n, measFrac: nMeas / n, lightBg: lightBg, d0: d0, glareMm: glareMm };
  }

  // ------------------------------------------------------------------ surface (conservative)
  function surfaceScan(HP, cen, side) {
    var w = HP.w, h = HP.h, n = w * h, R = HP.R, G = HP.G, B = HP.B, mg = 8, x, y, i, k;
    // printed border widths in half-res px (only when the centering step found a border)
    var bandOk = !!(cen && cen.method !== 'none' && cen._sides), bT = 0, bR = 0, bB = 0, bL = 0;
    if (bandOk) { bT = cen._sides[0].width / 2; bR = cen._sides[1].width / 2; bB = cen._sides[2].width / 2; bL = cen._sides[3].width / 2; }
    if (side !== 'back') {
      return { score: null, confidence: 0, marks: [], candFrac: 0, assessed: false,
        note: 'Superficie del fronte non valutata: con una sola foto i graffi non si distinguono dal disegno e dai riflessi della carta. Controlla a occhio inclinando la carta sotto la luce.' };
    }
    var cand = new Uint8Array(n), resp = new Uint8Array(n), list = [];
    var OF = [2, 2 * w, 2 * w + 2, 2 * w - 2];
    for (y = mg; y < h - mg; y++) for (x = mg; x < w - mg; x++) {
      i = y * w + x; var best = 0;
      for (k = 0; k < 4; k++) {
        var a = i - OF[k], b = i + OF[k];
        var dr = R[i] - (R[a] > R[b] ? R[a] : R[b]); if (dr <= best) continue;
        var dg = G[i] - (G[a] > G[b] ? G[a] : G[b]); if (dg <= best) continue;
        var db = B[i] - (B[a] > B[b] ? B[a] : B[b]); if (db <= best) continue;
        best = dr < dg ? (dr < db ? dr : db) : (dg < db ? dg : db);
      }
      if (best >= 7) { cand[i] = 1; resp[i] = best > 255 ? 255 : best; list.push(i); }
    }
    var marks = [], dense = list.length / n;
    if (list.length > 60 && dense < 0.12) {
      var NT = 180, diag = Math.ceil(Math.sqrt(w * w + h * h)), NR = 2 * diag + 1, acc = new Uint16Array(NT * NR), cs = new Float32Array(NT), sn = new Float32Array(NT), t;
      for (t = 0; t < NT; t++) { cs[t] = Math.cos(t * Math.PI / NT); sn[t] = Math.sin(t * Math.PI / NT); }
      var stepL = list.length > 40000 ? 2 : 1;
      for (k = 0; k < list.length; k += stepL) {
        i = list[k]; x = i % w; y = (i - x) / w;
        for (t = 0; t < NT; t++) acc[t * NR + Math.round(x * cs[t] + y * sn[t]) + diag]++;
      }
      var minV = 70 / stepL, pk = [];
      for (t = 0; t < NT; t++) for (var r = 1; r < NR - 1; r++) { var v = acc[t * NR + r]; if (v >= minV && v >= acc[t * NR + r - 1] && v >= acc[t * NR + r + 1]) pk.push([v, t, r]); }
      pk.sort(function (p, q) { return q[0] - p[0]; });
      var kept = [];
      for (k = 0; k < pk.length && kept.length < 30; k++) {
        var ok = true;
        for (var j = 0; j < kept.length; j++) { var dt = Math.abs(pk[k][1] - kept[j][1]); if (dt > 90) dt = 180 - dt; if (dt <= 3 && Math.abs(pk[k][2] - kept[j][2]) <= 6) { ok = false; break; } }
        if (ok) kept.push(pk[k]);
      }
      for (k = 0; k < kept.length; k++) {
        t = kept[k][1]; var rho = kept[k][2] - diag, c0 = cs[t], s0 = sn[t], px = rho * c0, py = rho * s0, dx = -s0, dy = c0;
        var bestRun = null, st = null, last = 0, hits = 0, sum = 0;
        for (var u = -diag; u <= diag; u++) {
          x = Math.round(px + dx * u); y = Math.round(py + dy * u);
          var hit = 0;
          if (x >= 1 && y >= 1 && x < w - 1 && y < h - 1) {
            i = y * w + x;
            hit = cand[i] ? resp[i] : (Math.abs(dx) > Math.abs(dy) ? Math.max(cand[i - w] ? resp[i - w] : 0, cand[i + w] ? resp[i + w] : 0) : Math.max(cand[i - 1] ? resp[i - 1] : 0, cand[i + 1] ? resp[i + 1] : 0));
          }
          if (hit) { if (st === null) { st = u; hits = 0; sum = 0; } hits++; sum += hit; last = u; }
          if (st !== null && ((!hit && u - last > 5) || u === diag)) {
            var len = last - st + 1;
            if (len >= 100 && hits / len >= 0.75 && (!bestRun || len > bestRun.len)) bestRun = { len: len, u0: st, u1: last, mean: sum / hits };
            st = null;
          }
        }
        if (!bestRun) continue;
        var ang = t, axis = (ang <= 2 || ang >= 178 || Math.abs(ang - 90) <= 2);
        var xa = px + dx * bestRun.u0, ya = py + dy * bestRun.u0, xb = px + dx * bestRun.u1, yb = py + dy * bestRun.u1, lenMm = bestRun.len / 10, type, strength;
        if (axis) {
          var vert = (ang <= 2 || ang >= 178), dim = vert ? h : w, lo2 = vert ? Math.min(ya, yb) : Math.min(xa, xb), hi2 = vert ? Math.max(ya, yb) : Math.max(xa, xb);
          if (side === 'back') {
            // the back has no straight printed line except its frame: a long straight axis-aligned line is a print line
            if (!bandOk || hi2 - lo2 < 0.6 * dim) continue;
            var pos = vert ? (xa + xb) / 2 : (ya + yb) / 2, f0 = vert ? bL : bT, f1 = vert ? w - bR : h - bB;
            if (pos < f0 + 15 || pos > f1 - 15) continue;                 // on / outside the printed frame
          } else if (!(lo2 < mg + 14 && hi2 > dim - mg - 14)) continue;   // front: only a line that runs edge to edge
          type = 'line'; strength = clamp(bestRun.mean / 30, 0.2, 0.8);
        } else {
          if (lenMm < (side === 'back' ? 10 : 14)) continue;
          if (side !== 'back') {
            // front: artwork is full of thin light lines, so a scratch only counts where it crosses the plain border
            if (!bandOk) continue;
            var inBand = 0;
            for (var u2 = bestRun.u0; u2 <= bestRun.u1; u2++) { var qx2 = px + dx * u2, qy2 = py + dy * u2; if (qx2 < bL - 3 || qx2 > w - bR + 3 || qy2 < bT - 3 || qy2 > h - bB + 3) inBand++; }
            if (inBand < 10) continue;
          }
          type = 'scratch'; strength = clamp((lenMm - 6) / 30, 0.15, 1) * clamp(bestRun.mean / 22, 0.4, 1);
        }
        var x0 = Math.min(xa, xb) * 2, y0 = Math.min(ya, yb) * 2, x1 = Math.max(xa, xb) * 2, y1 = Math.max(ya, yb) * 2;
        marks.push({ x: Math.round(Math.max(0, x0 - 6)), y: Math.round(Math.max(0, y0 - 6)), w: Math.round(x1 - x0 + 12), h: Math.round(y1 - y0 + 12), type: type, strength: r2(strength), lenMm: r1(lenMm) });
      }
    }
    // stains: dark blobs inside a uniform printed border
    if (cen && cen.method === 'border' && cen._sides) {
      var bwid = [cen._sides[0].width, cen._sides[1].width, cen._sides[2].width, cen._sides[3].width];
      for (var sd = 0; sd < 4; sd++) {
        var Ls = (sd === 0 || sd === 2) ? w : h, dA = 10, dB = Math.floor(bwid[sd] / 2) - 4, nd = dB - dA; if (nd < 4) continue;
        var sA = 70, sB = Ls - 70, ns = sB - sA, fl = new Uint8Array(ns * nd), row = new Float32Array(ns), tmp = new Float32Array(31), tm = 0, s, d;
        for (d = 0; d < nd; d++) {
          for (s = 0; s < ns; s++) { var qx, qy; if (sd === 0) { qx = sA + s; qy = dA + d; } else if (sd === 2) { qx = sA + s; qy = h - 1 - dA - d; } else if (sd === 3) { qx = dA + d; qy = sA + s; } else { qx = w - 1 - dA - d; qy = sA + s; } row[s] = HP.L[qy * w + qx]; }
          for (s = 0; s < ns; s++) {
            if (s % 8 === 0) { var m = 0; for (k = -15; k <= 15; k++) { var q = s + k * 8; if (q >= 0 && q < ns) tmp[m++] = row[q]; } var sb = tmp.subarray(0, m); sb.sort(); tm = sb[m >> 1]; }
            if (row[s] < tm - 22) fl[d * ns + s] = 1;
          }
        }
        var seen = new Uint8Array(ns * nd), stack = [];
        for (i = 0; i < ns * nd; i++) if (fl[i] && !seen[i]) {
          var area = 0, mnS = 1e9, mxS = -1, mnD = 1e9, mxD = -1; stack.push(i); seen[i] = 1;
          while (stack.length) {
            var p = stack.pop(), ps = p % ns, pd = (p - ps) / ns; area++;
            if (ps < mnS) mnS = ps; if (ps > mxS) mxS = ps; if (pd < mnD) mnD = pd; if (pd > mxD) mxD = pd;
            if (ps > 0 && fl[p - 1] && !seen[p - 1]) { seen[p - 1] = 1; stack.push(p - 1); }
            if (ps < ns - 1 && fl[p + 1] && !seen[p + 1]) { seen[p + 1] = 1; stack.push(p + 1); }
            if (pd > 0 && fl[p - ns] && !seen[p - ns]) { seen[p - ns] = 1; stack.push(p - ns); }
            if (pd < nd - 1 && fl[p + ns] && !seen[p + ns]) { seen[p + ns] = 1; stack.push(p + ns); }
          }
          if (area >= 120 && (mxS - mnS) < 400) {     // >= 1.2 mm2, not a shadow band along the whole side
            var a0 = sA + mnS, a1 = sA + mxS + 1, b0 = dA + mnD, b1 = dA + mxD + 1, bx;
            if (sd === 0) bx = [a0, b0, a1, b1]; else if (sd === 2) bx = [a0, h - b1, a1, h - b0]; else if (sd === 3) bx = [b0, a0, b1, a1]; else bx = [w - b1, a0, w - b0, a1];
            marks.push({ x: bx[0] * 2, y: bx[1] * 2, w: (bx[2] - bx[0]) * 2, h: (bx[3] - bx[1]) * 2, type: 'stain', strength: r2(clamp(area / 600, 0.2, 0.9)) });
          }
        }
      }
    }
    marks.sort(function (p, q) { return q.strength - p.strength; });
    // the same line is often found at two neighbouring angles: keep the strongest of overlapping boxes
    var uniq = [];
    marks.forEach(function (m) {
      for (var u = 0; u < uniq.length; u++) {
        var o = uniq[u], ix = Math.min(m.x + m.w, o.x + o.w) - Math.max(m.x, o.x), iy = Math.min(m.y + m.h, o.y + o.h) - Math.max(m.y, o.y);
        if (ix > 0 && iy > 0 && ix * iy > 0.4 * Math.min(m.w * m.h, o.w * o.h)) return;
      }
      uniq.push(m);
    });
    marks = uniq;
    if (marks.length > 8) marks.length = 8;
    var pen = 0;
    for (k = 0; k < marks.length; k++) pen += 0.4 + 1.6 * marks[k].strength;
    var ns2 = marks.filter(function (m) { return m.type !== 'stain'; }).length, nst = marks.length - ns2, note;
    if (!marks.length) note = side === 'back' ? 'Nessun graffio o macchia evidente in questa foto. I graffi leggeri si vedono solo inclinando la carta sotto la luce: questo controllo resta indicativo.' : 'Nessun segno evidente sui bordi del fronte. Dentro l’illustrazione i graffi non si distinguono dal disegno con una foto sola: controlla a occhio inclinando la carta sotto la luce.';
    else note = (ns2 ? ns2 + (ns2 === 1 ? ' possibile graffio o linea' : ' possibili graffi o linee') : '') + (ns2 && nst ? ', ' : '') + (nst ? nst + (nst === 1 ? ' possibile macchia' : ' possibili macchie') : '') + '. Controlla a occhio: una sola foto frontale non basta per esserne certi.';
    return { score: r1(clamp(10 - Math.min(4, pen), 1, 10)), confidence: side === 'back' ? 0.4 : 0.2, marks: marks, note: note, candFrac: dense };
  }

  // ------------------------------------------------------------------ one side, end to end (pure)
  // img: RGBA crop of the photo. quad0: coarse corners in img coords. opts: {side, offX, offY, srcW, srcH}
  function emptyResult(side) {
    return { side: side, ok: false, problems: [], quad: null, card: null, pxPerMm: 0,
      centering: { lr: null, tb: null, borders: { left: null, right: null, top: null, bottom: null }, inner: { x: 0, y: 0, w: CW, h: CH }, method: 'none', confidence: 0, worst: null },
      corners: [], edges: [], surface: { score: null, confidence: 0, marks: [], note: '' }, sub: { centering: null, corners: null, edges: null, surface: null } };
  }
  var MSG_CROPPED = 'La carta tocca il bordo della foto. Allontana un po\' il telefono: tutta la carta deve stare dentro, con un po\' di sfondo intorno.';
  var MSG_GLARE = 'C\'è un riflesso forte sulla carta, proprio su un bordo o un angolo. Cambia inclinazione della luce o spegni il flash e rifai la foto.';
  var MSG_SMALL = 'La carta è troppo piccola nella foto. Avvicinati finché la carta riempie quasi tutta l\'inquadratura.';
  function prob(res, code, sev, msg) { res.problems.push({ code: code, severity: sev, msg: msg }); }
  function analyzeImage(img, quad0, opts) {
    opts = opts || {};
    var side = opts.side === 'back' ? 'back' : 'front', res = emptyResult(side), T = { t0: now() }, i;
    var offX = opts.offX || 0, offY = opts.offY || 0, srcW = opts.srcW || img.width, srcH = opts.srcH || img.height;
    var rq = refineQuad(img, quad0), q = rq.quad; T.refine = now();
    res.quad = q.map(function (p) { return { x: p.x + offX, y: p.y + offY }; });
    var top = dist(q[0], q[1]), right = dist(q[1], q[2]), bottom = dist(q[2], q[3]), left = dist(q[3], q[0]);
    var ppm = ((top + bottom) / 2 / 63 + (left + right) / 2 / 88) / 2; res.pxPerMm = r2(ppm);
    var asp = ((top + bottom) / (left + right)) / (63 / 88);
    if (asp < 0.85 || asp > 1.18) { prob(res, 'nocard', 'block', 'Non riconosco bene la carta nella foto. Mettila da sola su un fondo scuro e tinta unita e rifai la foto.'); return res; }
    var mEdge = Math.max(3, ppm * 0.5), cropped = false;
    for (i = 0; i < 4; i++) { var p = res.quad[i]; if (p.x < mEdge || p.y < mEdge || p.x > srcW - mEdge || p.y > srcH - mEdge) cropped = true; }
    if (cropped) { prob(res, 'cropped', 'block', MSG_CROPPED); return res; }
    if (ppm < 12) { prob(res, 'small', 'block', MSG_SMALL); return res; }
    if (ppm < 16) prob(res, 'small', 'warn', 'La carta è un po\' piccola nella foto: avvicinati per una misura più precisa.');
    var tilt = Math.max(top / bottom, bottom / top, left / right, right / left);
    if (tilt > 1.22 || asp < 0.9 || asp > 1.12) prob(res, 'tilt', 'warn', 'La foto è presa molto di sbieco: la raddrizzo io, ma la misura è meno precisa. Meglio tenere il telefono sopra la carta.');
    var E = warpExt(img, q); T.warp = now();
    var HP = halfPlanes(E), Q = qualityStats(HP); T.quality = now();
    res.card = cropCard(E);
    res.cardExt = { data: E.data, width: EW, height: EH };
    // blur: width of the card's own silhouette (source px -> mm) plus Laplacian sharpness at 10 px/mm
    var wd = rq.sides.map(function (s) { return s.width; }), wv = wd.filter(function (v) { return v === v; });
    var hz = [wd[0], wd[2]].filter(function (v) { return v === v; }), vt = [wd[1], wd[3]].filter(function (v) { return v === v; });
    var ewPx = wv.length ? Math.max(hz.length ? Math.min.apply(null, hz) : 0, vt.length ? Math.min.apply(null, vt) : 0) : NaN, ewMm = ewPx / ppm;
    // (some cards have a soft printed outline, so a wide silhouette alone is not proof of blur)
    var crisp = Q.sharp >= 0.4 && Q.lapVar > 300, hasEw = ewMm === ewMm;
    var blurBlock = hasEw ? (ewMm > 0.5 && !crisp) : Q.lapVar < 20, blurWarn = hasEw ? (ewMm > 0.3 && !(Q.sharp >= 0.45 && Q.lapVar > 300)) : Q.lapVar < 35;
    if (!blurBlock && Q.lapVar < 40 && rq.sides.some(function (s) { return !s.ok; })) blurBlock = true;   // no edge found and no detail: blur
    if (blurBlock) prob(res, 'blur', 'block', 'La foto è mossa o sfocata. Appoggia i gomiti, tocca la carta sullo schermo per mettere a fuoco e scatta di nuovo.');
    else if (blurWarn) prob(res, 'blur', 'warn', 'La foto non è nitidissima: i segni piccoli potrebbero non vedersi. Meglio rifarla più ferma.');
    if (Q.p95 < 55) prob(res, 'dark', 'block', 'La foto è troppo scura. Spostati vicino a una finestra o accendi più luce (senza flash).');
    else if (Q.p95 < 90) prob(res, 'dark', 'warn', 'La foto è un po\' scura: con più luce la misura è più affidabile.');
    if (Q.blownFrac > 0.3) prob(res, 'glare', 'block', MSG_GLARE);
    else if (Q.blobMm2 > 150 || Q.blownFrac > 0.07) prob(res, 'glare', 'warn', 'C\'è un riflesso sulla carta: in quella zona non posso controllare la superficie.');
    var lowContrast = rq.sides.filter(function (s) { return !s.ok || s.weak; }).length;
    if (rq.sides.some(function (s) { return !s.ok; })) prob(res, 'nocard', 'block', 'Un lato della carta non si distingue dallo sfondo, quindi non posso misurarla bene. Mettila su un fondo scuro e tinta unita, senza ombre, e rifai la foto.');
    else if (lowContrast >= 2) prob(res, 'nocard', 'warn', 'Il bordo della carta si distingue poco dallo sfondo: controlla le linee rosse con "Regola centratura".');
    // measurements
    var cen = measureCentering(E); T.center = now();
    var per = perimeterScan(E, { white: Q.p99, blurPx: (ewMm === ewMm ? ewMm : 0.1) * PPM, debug: opts.debugPerimeter, borderOk: side === 'back' || cen.method !== 'none' }); T.perim = now();
    var sur = surfaceScan(HP, cen, side); T.surface = now();
    if (per.glareMm >= 12 && !res.problems.some(function (p) { return p.code === 'glare' && p.severity === 'block'; })) {
      res.problems = res.problems.filter(function (p) { return p.code !== 'glare'; });
      prob(res, 'glare', 'block', MSG_GLARE);
    }
    if (blurWarn || blurBlock) sur.confidence = Math.min(sur.confidence, 0.2);
    var cenOut = { lr: cen.lr, tb: cen.tb, borders: cen.borders, inner: cen.inner, method: cen.method, confidence: cen.confidence, worst: cen.worst };
    if (lowContrast >= 1) cenOut.confidence = r2(cenOut.confidence * 0.6);
    res.centering = cenOut; res.corners = per.corners; res.edges = per.edges;
    res.surface = { score: sur.score, confidence: sur.confidence, marks: sur.marks, note: sur.note };
    var cs = per.corners.map(function (c) { return c.score; }), es = per.edges.map(function (e) { return e.score; });
    function worstMix(a) { var mn = Math.min.apply(null, a), av = a.reduce(function (s, v) { return s + v; }, 0) / a.length; return r1(0.7 * mn + 0.3 * av); }
    res.reliability = { corners: r2(per.corners.reduce(function (s, c) { return s + c.reliability; }, 0) / 4), edges: r2(per.edges.reduce(function (s, e) { return s + e.reliability; }, 0) / 4) };
    // a sub-grade is null when this side cannot show it (full-art front: no plain border to judge wear on)
    res.sub = { centering: cen.method === 'none' ? null : centerScore(cen.worst, side),
      corners: res.reliability.corners < 0.15 && Math.min.apply(null, cs) >= 9.75 ? null : worstMix(cs),
      edges: res.reliability.edges < 0.15 && Math.min.apply(null, es) >= 9.75 ? null : worstMix(es), surface: sur.score };
    res.ok = !res.problems.some(function (p) { return p.severity === 'block'; });
    res._dbg = { edgeWidthPx: wd.map(r2), edgeWidthMm: r2(ewMm), quality: Q, glareMm: per.glareMm, radiusMm: per.radiusMm, radiusCost: r2(per.radiusCost), lightBg: per.lightBg, uniformFrac: r2(per.uniformFrac),
      sideFit: rq.sides, surfCand: sur.candFrac, cenSides: cen._sides.map(function (s) { return { width: r2(s.width), found: s.found, agree: s.agree, outer: r2(s.outer), uni: s.uni, valid: s.valid }; }),
      ms: { refine: Math.round(T.refine - T.t0), warp: Math.round(T.warp - T.refine), quality: Math.round(T.quality - T.warp), center: Math.round(T.center - T.quality), perim: Math.round(T.perim - T.center), surface: Math.round(T.surface - T.perim), total: Math.round(T.surface - T.t0) } };
    return res;
  }

  // ------------------------------------------------------------------ combine front + back
  function ratio(c, axis) { var p = axis === 'lr' ? c.lr : c.tb; return Math.round(Math.max(p[0], p[1])) + '/' + Math.round(Math.min(p[0], p[1])); }
  function mixWorse(f, b, rf, rb) {             // the worse value wins, unless it comes from an unreliable side
    if (f === null || f === undefined) return b; if (b === null || b === undefined) return f;
    var lo = Math.min(f, b), hi = Math.max(f, b), rlo = f <= b ? rf : rb, rhi = f <= b ? rb : rf;
    return r1(lo + (hi - lo) * clamp((1 - rlo) * rhi, 0, 0.8));
  }
  // Beckett (BGS) centering sub-grade from the two axes of one side (published BGS centering limits, simplified)
  function bgsCenter(c, side) {
    if (!c || !c.lr || !c.tb) return null;
    var a = Math.max(c.lr[0], c.lr[1]), b = Math.max(c.tb[0], c.tb[1]), w = Math.max(a, b), o = Math.min(a, b);
    if (side === 'back') return w <= 60.5 ? 10 : (w <= 70.5 ? 9 : (w <= 80.5 ? 8.5 : (w <= 90.5 ? 8 : (w <= 95.5 ? 7 : 6))));
    if (w <= 51) return 10;
    if (w <= 55.5 && o <= 51) return 9.5;
    return w <= 55.5 ? 9 : (w <= 60.5 ? 8.5 : (w <= 65.5 ? 8 : (w <= 70.5 ? 7 : (w <= 75.5 ? 6 : (w <= 80.5 ? 5 : 4)))));
  }
  // BGS: four sub-grades in half points; the final grade is the lowest one, or half a point more when the other three are all higher
  function bgsGrade(sub, F, B, cap) {
    var half = function (v) { return v === null || v === undefined ? null : Math.max(1, Math.floor(v * 2 + 1e-6) / 2); };
    var cf = F && F.centering.method !== 'none' ? bgsCenter(F.centering, 'front') : null, cb = B && B.centering.method !== 'none' ? bgsCenter(B.centering, 'back') : null;
    var s = { centering: cf !== null && cb !== null ? Math.min(cf, cb) : (cf !== null ? cf : cb), corners: half(sub.corners), edges: half(sub.edges), surface: half(sub.surface) };
    if (cap < 10 && s.surface !== null) s.surface = Math.min(s.surface, 9.5);
    var v = ['centering', 'corners', 'edges', 'surface'].map(function (k) { return s[k]; }).filter(function (x) { return x !== null; });
    if (!v.length) return { grade: null, sub: s };
    var low = Math.min.apply(null, v), higher = v.filter(function (x) { return x >= low + 0.5; }).length;
    var g = (v.length >= 4 && higher >= 3) ? low + 0.5 : low;
    g = Math.min(g, cap < 9.5 ? 9 : (cap < 10 ? 9.5 : 10));
    return { grade: g, sub: s };
  }
  function combine(front, back) {
    var F = front && front.ok ? front : null, B = back && back.ok ? back : null, reasons = [], conf = 0.85, k;
    function sideIt(s) { return s === 'front' ? 'fronte' : 'retro'; }
    if (!F) { conf *= 0.55; reasons.push({ area: 'photo', side: 'front', text: front ? 'La foto del fronte non è utilizzabile: il voto si basa solo sul retro.' : 'Manca la foto del fronte: il voto si basa solo sul retro.' }); }
    if (!B) { conf *= 0.55; reasons.push({ area: 'photo', side: 'back', text: back ? 'La foto del retro non è utilizzabile: il voto si basa solo sul fronte.' : 'Manca la foto del retro: il voto si basa solo sul fronte (angoli e bordi si vedono meglio dal retro).' }); }
    if (!F && !B) return { score: null, psa: null, psaRange: [1, 10], sub: { centering: null, corners: null, edges: null, surface: null }, limiting: null, confidence: 0, reasons: reasons };
    [F, B].forEach(function (s) { if (s) s.problems.forEach(function (p) { if (p.severity === 'warn') conf *= 0.88; }); });
    // centering
    var cf = F && F.centering.method !== 'none' ? F.sub.centering : null, cb = B && B.centering.method !== 'none' ? B.sub.centering : null, cen;
    if (cf !== null && cb !== null) cen = Math.min(cf, cb); else if (cf !== null) cen = cf; else if (cb !== null) cen = cb; else cen = null;
    if (F && cf === null) { conf *= 0.85; reasons.push({ area: 'centering', side: 'front', text: B && cb !== null ? 'Fronte senza cornice misurabile (carta full art o senza bordo): la centratura è stimata solo dal retro.' : 'Fronte senza cornice misurabile (carta full art o senza bordo): serve la foto del retro per stimare la centratura.' }); }
    if (B && cb === null) { conf *= 0.85; reasons.push({ area: 'centering', side: 'back', text: 'Sul retro non riesco a misurare la cornice blu: la centratura è stimata solo dal fronte.' }); }
    if (cen === null) { conf *= 0.7; reasons.push({ area: 'centering', side: F ? 'front' : 'back', text: 'Centratura non misurabile da queste foto: non è stata contata nel voto.' }); }
    [[F, cf, '55/45'], [B, cb, '75/25']].forEach(function (a) {
      var s = a[0]; if (!s || a[1] === null) return;
      conf *= 0.7 + 0.3 * s.centering.confidence;
      if (a[1] >= 10) return;
      var c = s.centering, lrW = Math.max(c.lr[0], c.lr[1]), tbW = Math.max(c.tb[0], c.tb[1]);
      var ax = lrW >= tbW ? 'lr' : 'tb', nm = ax === 'lr' ? (c.lr[0] > c.lr[1] ? 'bordo sinistro più largo' : 'bordo destro più largo') : (c.tb[0] > c.tb[1] ? 'bordo alto più largo' : 'bordo basso più largo');
      reasons.push({ area: 'centering', side: s.side, text: 'Centratura ' + sideIt(s.side) + ' ' + ratio(c, ax) + ' (' + nm + '): oltre il ' + a[2] + ' del PSA 10.' });
    });
    // corners / edges: worse side wins, weighted by how measurable that side was
    var rel = function (s, key) { return s && s.reliability ? s.reliability[key] : 0.5; };
    var cor = mixWorse(F ? F.sub.corners : null, B ? B.sub.corners : null, rel(F, 'corners') * 0.85, rel(B, 'corners'));
    var edg = mixWorse(F ? F.sub.edges : null, B ? B.sub.edges : null, rel(F, 'edges') * 0.85, rel(B, 'edges'));
    [F, B].forEach(function (s) {
      if (!s) return;
      s.corners.forEach(function (c) { if (c.score < 9.75) reasons.push({ area: 'corners', side: s.side, text: c.note.replace(':', ' (' + sideIt(s.side) + '):') }); });
      s.edges.forEach(function (e) { if (e.score < 9.75) reasons.push({ area: 'edges', side: s.side, text: e.note.replace(':', ' (' + sideIt(s.side) + '):') }); });
    });
    // surface: low-confidence measure, may not drag the grade more than 1 point below the rest unless a mark is strong
    var sf = F ? F.surface.score : null, sb = B ? B.surface.score : null, sur = sf === null ? sb : (sb === null ? sf : Math.min(sf, sb)), strong = false;
    [F, B].forEach(function (s) {
      if (!s) return;
      s.surface.marks.forEach(function (m) {
        if (m.strength >= 0.7) strong = true;
        var where = (m.y + m.h / 2 < CH / 3 ? 'in alto' : (m.y + m.h / 2 > 2 * CH / 3 ? 'in basso' : 'al centro')) + (m.x + m.w / 2 < CW / 3 ? ' a sinistra' : (m.x + m.w / 2 > 2 * CW / 3 ? ' a destra' : ''));
        var what = m.type === 'stain' ? 'Possibile macchia' : (m.type === 'line' ? 'Possibile linea di stampa' : 'Possibile graffio');
        reasons.push({ area: 'surface', side: s.side, text: what + ' ' + where + ' (' + sideIt(s.side) + '): da verificare a occhio.' });
      });
    });
    if (cor === undefined) cor = null; if (edg === undefined) edg = null;
    if (cor === null) { conf *= 0.75; reasons.push({ area: 'corners', side: F ? 'front' : 'back', text: 'Angoli non misurabili da queste foto (illustrazione fino al bordo): serve la foto del retro.' }); }
    if (edg === null) { conf *= 0.75; reasons.push({ area: 'edges', side: F ? 'front' : 'back', text: 'Bordi non misurabili da queste foto (illustrazione fino al bordo): serve la foto del retro.' }); }
    if (sur === null || sur === undefined) { sur = null; conf *= 0.9; reasons.push({ area: 'surface', side: 'front', text: 'Superficie non valutata: dal fronte i graffi non si distinguono dal disegno. Con la foto del retro si controlla almeno quel lato.' }); }
    var others = [cen, cor, edg].filter(function (v) { return v !== null && v !== undefined; }), minO = others.length ? Math.min.apply(null, others) : null;
    if (sur !== null && minO !== null && !strong && sur < minO - 1) sur = r1(minO - 1);
    var sub = { centering: cen, corners: cor, edges: edg, surface: sur };
    var keys = ['centering', 'corners', 'edges', 'surface'].filter(function (kk) { return sub[kk] !== null && sub[kk] !== undefined; });
    if (!keys.length) return { score: null, psa: null, psaRange: [1, 10], sub: sub, limiting: null, confidence: 0, reasons: reasons };
    var lim = keys[0];
    for (k = 1; k < keys.length; k++) if (sub[keys[k]] < sub[lim]) lim = keys[k];
    var mn = sub[lim], rest = keys.filter(function (kk) { return kk !== lim; }).map(function (kk) { return sub[kk]; });
    var minRest = rest.length ? Math.min.apply(null, rest) : mn;
    var score = r1(clamp(mn + 0.5 * clamp((minRest - mn - 0.5) / 1.5, 0, 1), 1, 10));
    // what the photos could not show cannot be certified: the estimate is capped, and the reason is said
    var cap = 10;
    if (F && sf === null) {
      cap = 9.5; conf *= 0.92;
      if (sb !== null) reasons.push({ area: 'surface', side: 'front', text: 'Superficie del fronte non valutata: da una foto i graffi non si distinguono dal disegno. Controllala a occhio in controluce.' });
    }
    if (!F || !B || cen === null || cor === null || edg === null) cap = 9;
    if (score > cap) { score = cap; reasons.push({ area: 'photo', side: F ? 'front' : 'back', text: 'Il voto si ferma a ' + String(cap).replace('.', ',') + ' perché una parte della carta non è stata verificata dalle foto.' + (cap === 9.5 ? ' Un PSA 10 è possibile solo se anche la superficie del fronte è perfetta.' : '') }); }
    // a 10 is never called "likely" while part of the card is unverified
    var psa = (score >= 9.5 && cap >= 10) ? 10 : (score >= 9 ? 9 : Math.max(1, Math.floor(score * 2) / 2));
    if (cap < 10) conf = Math.min(conf, 0.6);
    conf = r2(clamp(conf, 0.05, 0.85));
    var down = conf >= 0.55 ? 1 : (conf >= 0.4 ? 2 : 3);
    var lo = Math.max(1, Math.floor(psa) - down), hi = Math.min(10, Math.ceil(cap), Math.ceil(psa) + 1);
    return { score: score, psa: psa, psaRange: [lo, hi], bgs: bgsGrade(sub, F, B, cap), sub: sub, limiting: lim, confidence: conf, reasons: reasons };
  }

  // ------------------------------------------------------------------ browser wrapper
  function tick() { return new Promise(function (r) { setTimeout(r, 0); }); }
  var MSG_NOCARD = 'Non trovo la carta nella foto. Mettila da sola su un fondo scuro e tinta unita, tutta dentro l\'inquadratura.';
  async function analyze(source, opts) {
    opts = opts || {};
    var side = opts.side === 'back' ? 'back' : 'front', res = emptyResult(side);
    var CF = root.CardFind, found = null, coarse = null, i;
    try { found = CF ? CF.findCard(source) : null; } catch (e) { found = null; }
    if (found && (!found.corners || found.corners.length !== 4)) found = null;
    // small copy for the plain-background fallback / cropped check
    try {
      var sw = 320, sh = Math.max(8, Math.round(source.height * sw / source.width)), sc = document.createElement('canvas');
      sc.width = sw; sc.height = sh;
      var sx = sc.getContext('2d', { willReadFrequently: true }); sx.drawImage(source, 0, 0, sw, sh);
      coarse = coarseFind({ data: sx.getImageData(0, 0, sw, sh).data, width: sw, height: sh });
      if (coarse.quad) { var kx = source.width / sw, ky = source.height / sh; coarse.quad = coarse.quad.map(function (p) { return { x: p.x * kx, y: p.y * ky }; }); }
    } catch (e2) { coarse = null; }
    await tick();
    var ctx = source.getContext('2d', { willReadFrequently: true });
    function run(c) {
      var x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
      for (i = 0; i < 4; i++) { x0 = Math.min(x0, c[i].x); y0 = Math.min(y0, c[i].y); x1 = Math.max(x1, c[i].x); y1 = Math.max(y1, c[i].y); }
      var pad = Math.ceil((x1 - x0) * 0.16) + 8;
      var bx = Math.max(0, Math.floor(x0 - pad)), by = Math.max(0, Math.floor(y0 - pad));
      var bw = Math.min(source.width, Math.ceil(x1 + pad)) - bx, bh = Math.min(source.height, Math.ceil(y1 + pad)) - by;
      if (bw < 50 || bh < 50) return null;
      var id = ctx.getImageData(bx, by, bw, bh);
      return analyzeImage({ data: id.data, width: bw, height: bh }, c.map(function (p) { return { x: p.x - bx, y: p.y - by }; }), { side: side, offX: bx, offY: by, srcW: source.width, srcH: source.height });
    }
    function isNoCard(o) { return !o || o.problems.some(function (p) { return p.code === 'nocard' && p.severity === 'block'; }); }
    // a large blob that runs into the photo frame for a long stretch: part of the card is outside the picture
    if (coarse && coarse.plain && coarse.quad && coarse.touch >= 60) { prob(res, 'cropped', 'block', MSG_CROPPED); return res; }
    // CardFind needs the card to fill at least ~30 % of the width: when it finds nothing and the blob on the
    // plain background is small, the card is simply too far away (blob area -> rough px per mm)
    if (!found && coarse && coarse.plain && coarse.quad && Math.sqrt(coarse.areaFrac * source.width * source.height / 5544) < 13.5) { prob(res, 'small', 'block', MSG_SMALL); return res; }
    var out = found ? run(found.corners) : null;
    if (isNoCard(out) && coarse && coarse.quad) { var o2 = run(coarse.quad); if (o2 && (!isNoCard(o2) || !out)) out = o2; }
    if (isNoCard(out)) {
      // something small sits on a plain background: most likely the card, photographed from too far away
      if (coarse && coarse.plain && coarse.quad && coarse.areaFrac < 0.13) prob(res, 'small', 'block', MSG_SMALL);
      else prob(res, 'nocard', 'block', MSG_NOCARD);
      return res;
    }
    await tick();
    if (out.card && typeof document !== 'undefined') {
      var cv = document.createElement('canvas'); cv.width = CW; cv.height = CH;
      var cx = cv.getContext('2d'), od = cx.createImageData(CW, CH); od.data.set(out.card.data); cx.putImageData(od, 0, 0);
      out.card = cv;
      if (out.cardExt && out.cardExt.data) {
        var ce = document.createElement('canvas'); ce.width = EW; ce.height = EH;
        var cex = ce.getContext('2d'), oe = cex.createImageData(EW, EH); oe.data.set(out.cardExt.data); cex.putImageData(oe, 0, 0);
        out.cardExt = ce;
      }
    }
    out.findScore = found ? found.score : 0;
    return out;
  }

  root.CardGrade = {
    VERSION: '1', CARD_W: CW, CARD_H: CH,
    analyze: analyze, combine: combine,
    _core: { CW: CW, CH: CH, MARGIN: MG, refineQuad: refineQuad, fitSide: fitSide, robustLine: robustLine, homography: homography, warpExt: warpExt, cropCard: cropCard,
      coarseFind: coarseFind, fitSideWide: fitSideWide, halfPlanes: halfPlanes, qualityStats: qualityStats, measureSide: measureSide, measureCentering: measureCentering, centerScore: centerScore,
      buildPerimeter: buildPerimeter, edgeOffsets: edgeOffsets, fitRadius: fitRadius, perimeterScan: perimeterScan, surfaceScan: surfaceScan,
      analyzeImage: analyzeImage, combine: combine, pw: pw }
  };
})();
