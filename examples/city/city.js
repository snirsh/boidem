/*
  a living procedural city
  Raw WebGL2, no dependencies. One classic script.

  Layout of this file:
    1. math + seeded random
    2. city generator (instance tables for buildings, lights, cars)
    3. shaders
    4. GL plumbing (programs, buffers, render targets)
    5. simulation (time of day, weather state machine, camera)
    6. frame (passes, quality ladder, on-demand loop)
    7. UI, input, test hook, boot
*/
(function () {
  'use strict';

  // ---------------------------------------------------------------- 1. math

  function mulberry32(a) {
    return function () {
      a |= 0;
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
  const mix = (a, b, t) => a + (b - a) * t;
  const smooth = (a, b, x) => {
    const t = clamp((x - a) / (b - a), 0, 1);
    return t * t * (3 - 2 * t);
  };
  const mixV = (a, b, t) => [mix(a[0], b[0], t), mix(a[1], b[1], t), mix(a[2], b[2], t)];
  const scaleV = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
  const addV = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
  const subV = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const norm = (a) => scaleV(a, 1 / (Math.hypot(a[0], a[1], a[2]) || 1));

  // Piecewise-linear lookup over [[x, value], ...]; values are numbers or vec3.
  function table(keys, x) {
    if (x <= keys[0][0]) return keys[0][1];
    for (let i = 1; i < keys.length; i++) {
      if (x <= keys[i][0]) {
        const t = (x - keys[i - 1][0]) / (keys[i][0] - keys[i - 1][0]);
        const a = keys[i - 1][1];
        const b = keys[i][1];
        return typeof a === 'number' ? mix(a, b, t) : mixV(a, b, t);
      }
    }
    return keys[keys.length - 1][1];
  }

  const M4 = {
    mul(a, b) {
      const o = new Float32Array(16);
      for (let i = 0; i < 4; i++)
        for (let j = 0; j < 4; j++) {
          let s = 0;
          for (let k = 0; k < 4; k++) s += a[k * 4 + j] * b[i * 4 + k];
          o[i * 4 + j] = s;
        }
      return o;
    },
    perspective(fovy, aspect, near, far) {
      const f = 1 / Math.tan(fovy / 2);
      const nf = 1 / (near - far);
      return new Float32Array([f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) * nf, -1, 0, 0, 2 * far * near * nf, 0]);
    },
    ortho(l, r, b, t, n, f) {
      return new Float32Array([2 / (r - l), 0, 0, 0, 0, 2 / (t - b), 0, 0, 0, 0, -2 / (f - n), 0, -(r + l) / (r - l), -(t + b) / (t - b), -(f + n) / (f - n), 1]);
    },
    lookAt(eye, target, up) {
      const z = norm(subV(eye, target));
      const x = norm(cross(up, z));
      const y = cross(z, x);
      return new Float32Array([x[0], y[0], z[0], 0, x[1], y[1], z[1], 0, x[2], y[2], z[2], 0, -dot(x, eye), -dot(y, eye), -dot(z, eye), 1]);
    },
    mirrorY: new Float32Array([1, 0, 0, 0, 0, -1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
    invert(m) {
      const [a00, a01, a02, a03, a10, a11, a12, a13, a20, a21, a22, a23, a30, a31, a32, a33] = m;
      const b00 = a00 * a11 - a01 * a10, b01 = a00 * a12 - a02 * a10, b02 = a00 * a13 - a03 * a10;
      const b03 = a01 * a12 - a02 * a11, b04 = a01 * a13 - a03 * a11, b05 = a02 * a13 - a03 * a12;
      const b06 = a20 * a31 - a21 * a30, b07 = a20 * a32 - a22 * a30, b08 = a20 * a33 - a23 * a30;
      const b09 = a21 * a32 - a22 * a31, b10 = a21 * a33 - a23 * a31, b11 = a22 * a33 - a23 * a32;
      const det = 1 / (b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06);
      return new Float32Array([
        (a11 * b11 - a12 * b10 + a13 * b09) * det, (a02 * b10 - a01 * b11 - a03 * b09) * det,
        (a31 * b05 - a32 * b04 + a33 * b03) * det, (a22 * b04 - a21 * b05 - a23 * b03) * det,
        (a12 * b08 - a10 * b11 - a13 * b07) * det, (a00 * b11 - a02 * b08 + a03 * b07) * det,
        (a32 * b02 - a30 * b05 - a33 * b01) * det, (a20 * b05 - a22 * b02 + a23 * b01) * det,
        (a10 * b10 - a11 * b08 + a13 * b06) * det, (a01 * b08 - a00 * b10 - a03 * b06) * det,
        (a30 * b04 - a31 * b02 + a33 * b00) * det, (a21 * b02 - a20 * b04 - a23 * b00) * det,
        (a11 * b07 - a10 * b09 - a12 * b06) * det, (a00 * b09 - a01 * b07 + a02 * b06) * det,
        (a31 * b01 - a30 * b03 - a32 * b00) * det, (a20 * b03 - a21 * b01 + a22 * b00) * det,
      ]);
    },
  };

  // ------------------------------------------------------- 2. city generator
  //
  // The grid: street centre lines sit at -HALF + i*P on both axes. Every
  // fourth line is a wide avenue. A river runs east-west past the north edge
  // of the main grid; a smaller district continues on the far shore.

  const P = 100;
  const N = 22;
  const HALF = (N * P) / 2;
  const RIVER0 = HALF + 30;
  const RIVER1 = HALF + 462;
  const FAR0 = 27; // first street line on the far shore (z = 1600)
  const FAR1 = 32; // last street line on the far shore (z = 2100)
  const LAMP_STEP = 32;
  const LAMP_PHASE = 16;
  const isAvenue = (i) => ((i % 4) + 4) % 4 === 2;
  const streetW = (i) => (isAvenue(i) ? 30 : 16);
  const lineAt = (i) => -HALF + i * P;
  const inRiver = (z) => z > RIVER0 - 4 && z < RIVER1 + 4;

  const STYLE = { glass: 0, stone: 1, brick: 2, ribbon: 3, deco: 4, hero: 5 };
  const KIND = { body: 0, cap: 1, roof: 2, mast: 3, lantern: 4 };
  // Round towers and water tanks share one faceted prism; its perimeter per
  // unit width wraps the facade window grid.
  const CYL_SIDES = 10;
  const CYL_PERIM = CYL_SIDES * Math.sin(Math.PI / CYL_SIDES);
  const FLOATS_PER_PIECE = 12;
  const FLOATS_PER_GLOW = 8;
  const FLOATS_PER_CAR = 8;

  function pick(r, weighted) {
    let t = r * weighted.reduce((s, w) => s + w[1], 0);
    for (const [v, w] of weighted) {
      t -= w;
      if (t <= 0) return v;
    }
    return weighted[weighted.length - 1][0];
  }

  // A generator so the build can be sliced across tasks (no long tasks).
  function* cityBuilder(seed) {
    const rnd = mulberry32((seed * 2654435761) ^ 0x9e3779b9);
    const R = () => rnd();
    const boxes = [];
    const cyls = [];
    const glows = [];
    const footprints = [];
    const footprintCells = new Map();
    let windows = 0;
    let buildings = 0;

    const downtown = { x: (R() - 0.5) * 520, z: 600 + R() * 110 };
    const midtown = { x: -downtown.x * 0.7 + (R() - 0.5) * 500, z: -420 - R() * 360 };

    let park = null;
    for (let tries = 0; tries < 40 && !park; tries++) {
      const bx = 3 + Math.floor(R() * (N - 7));
      const bz = 3 + Math.floor(R() * (N - 7));
      const cx = lineAt(bx + 1);
      const cz = lineAt(bz + 1);
      const d = Math.hypot(cx - downtown.x, cz - downtown.z);
      if (d > 420 && d < 900) park = { bx, bz, x0: lineAt(bx), z0: lineAt(bz), x1: lineAt(bx + 2), z1: lineAt(bz + 2) };
    }
    const inPark = (bx, bz) => park && bx >= park.bx && bx < park.bx + 2 && bz >= park.bz && bz < park.bz + 2;

    function addFootprint(x0, z0, x1, z1, height) {
      const f = { x0, z0, x1, z1, height, stamp: 0 };
      footprints.push(f);
      for (let ix = Math.floor(x0 / 100); ix <= Math.floor(x1 / 100); ix++) {
        for (let iz = Math.floor(z0 / 100); iz <= Math.floor(z1 / 100); iz++) {
          const key = ix + ',' + iz;
          let cell = footprintCells.get(key);
          if (!cell) footprintCells.set(key, (cell = []));
          cell.push(f);
        }
      }
    }

    function piece(x, z, y0, h, w, d, taper, style, s, win, topY, kind) {
      boxes.push(x, z, y0, h, w, d, taper, style, s, win, topY, kind);
      if (win) windows += Math.round(((2 * (w + d)) / 2.6) * (h / 3.6));
    }
    function drum(x, z, y0, h, w, taper, style, s, win, topY, kind) {
      cyls.push(x, z, y0, h, w, w, taper, style, s, win, topY, kind);
      if (win) windows += Math.round(((CYL_PERIM * w) / 2.6) * (h / 3.6));
    }
    function light(x, y, z, size, col, type, phase) {
      glows.push(x, y, z, size, col[0], col[1], col[2], type + phase);
    }
    const aviation = (x, y, z) => light(x, y, z, 1.6, [9, 0.5, 0.25], 1, R() * 0.9);

    function roofClutter(x, z, top, w, d, style, s, allowTank) {
      const n = Math.floor(R() * 3);
      for (let i = 0; i < n; i++) {
        const bw = 3 + R() * Math.min(10, w * 0.35);
        const bd = 3 + R() * Math.min(10, d * 0.35);
        const bx = x + (R() - 0.5) * Math.max(0, w - bw - 2);
        const bz = z + (R() - 0.5) * Math.max(0, d - bd - 2);
        piece(bx, bz, top, 1.5 + R() * 3, bw, bd, 1, style, s + i, 0, top, KIND.roof);
      }
      if (allowTank && R() < 0.4 && w > 10 && d > 10) {
        const r = 2.2 + R() * 1.6;
        const tx = x + (R() - 0.5) * (w - 2 * r - 2);
        const tz = z + (R() - 0.5) * (d - 2 * r - 2);
        const th = 4 + R() * 2.5;
        piece(tx, tz, top, 2.5, r * 1.6, r * 1.6, 1, STYLE.stone, s + 7, 0, top, KIND.roof);
        cyls.push(tx, tz, top + 2.5, th, r * 2, r * 2, 1, 5, s + 9, 0, top, KIND.roof);
        cyls.push(tx, tz, top + 2.5 + th, r * 0.9, r * 2.05, r * 2.05, 0.05, 5, s + 9, 0, top, KIND.roof);
      }
    }

    // A glass crown of lit fins, topped by a short mast.
    function lantern(round, cx, cz, y, w, d, style, s) {
      const lh = clamp(Math.min(w, d) * 0.5, 10, 22);
      if (round) drum(cx, cz, y, lh, w * 0.82, 0.86, style, s, 0, y + lh, KIND.lantern);
      else piece(cx, cz, y, lh, w * 0.82, d * 0.82, 0.86, style, s, 0, y + lh, KIND.lantern);
      const mh = 10 + R() * 16;
      piece(cx, cz, y + lh, mh, 1.4, 1.4, 0.3, STYLE.stone, s, 0, y + lh + mh, KIND.mast);
      aviation(cx, y + lh + mh + 0.5, cz);
    }

    // Three forms: square shafts with setbacks, tapering obelisks, and
    // faceted round drums. Crowns follow the form.
    function tower(x0, z0, x1, z1, H, style) {
      // Keep facade hashes inside mediump's useful range on mobile GPUs.
      const s = R();
      const cx = (x0 + x1) / 2;
      const cz = (z0 + z1) / 2;
      let w = x1 - x0;
      let d = z1 - z0;
      buildings++;
      addFootprint(x0, z0, x1, z1, H + Math.min(90, H * 0.2));
      const form = H > 130 ? pick(R(), [['box', 5], ['round', 1.5], ['taper', 1.3]]) : H > 80 ? pick(R(), [['box', 6], ['taper', 1]]) : 'box';
      const round = form === 'round';
      if (round) w = d = Math.min(w, d) * 1.04;
      const taper = form === 'taper' ? 0.86 + R() * 0.05 : round ? 0.97 : 1;
      const setbacks = H > 80 && R() < (form === 'box' ? 0.75 : 0.6);
      let y = 0;
      let segs = setbacks ? 2 + Math.floor(R() * 2) : 1;
      if (H > 260) segs = Math.max(segs, 3);
      const fr = segs === 1 ? [1] : segs === 2 ? [0.55 + R() * 0.15, 1] : [0.3 + R() * 0.1, 0.65 + R() * 0.1, 1];
      for (let i = 0; i < segs; i++) {
        const top = H * fr[i];
        if (round) drum(cx, cz, y, top - y, w, taper, style, s, 1, H, KIND.body);
        else piece(cx, cz, y, top - y, w, d, taper, style, s, 1, H, KIND.body);
        y = top;
        w *= taper;
        d *= taper;
        const shrink = form === 'box' ? 0.72 + R() * 0.16 : 0.9 + R() * 0.05;
        if (i < segs - 1) {
          w *= shrink;
          d *= shrink;
        }
      }
      const crowns = round
        ? [['lantern', 3], ['spire', 2], ['flat', 1]]
        : [['flat', 2], ['pyramid', form === 'taper' ? 3 : 2], ['spire', 2], ['stepped', form === 'box' ? 2 : 0], ['masts', 1], ['lantern', Math.min(w, d) < 38 ? 1.5 : 0]];
      const crown = H < 110 ? 'flat' : pick(R(), crowns);
      if (crown === 'lantern') {
        lantern(round, cx, cz, H, w, d, style, s);
      } else if (crown === 'flat') {
        if (!round) roofClutter(cx, cz, H, w, d, style, s, H < 90);
        if (H > 140) {
          aviation(cx - w / 2 + 1, H + 1, cz - d / 2 + 1);
          aviation(cx + w / 2 - 1, H + 1, cz + d / 2 - 1);
        }
      } else if (crown === 'pyramid') {
        const ph = Math.min(w, d) * (0.5 + R() * 0.9);
        piece(cx, cz, H, ph, w, d, 0.04, style, s, 0, H + ph, KIND.cap);
        aviation(cx, H + ph + 1, cz);
      } else if (crown === 'spire') {
        const cw = w * 0.55;
        const cd = d * 0.55;
        const ch = H * 0.06;
        if (round) drum(cx, cz, H, ch, cw, 0.8, style, s, 1, H + ch, KIND.cap);
        else piece(cx, cz, H, ch, cw, cd, 0.8, style, s, 1, H + ch, KIND.cap);
        const sh = H * (0.12 + R() * 0.14);
        piece(cx, cz, H + ch, sh, 2.6, 2.6, 0.12, STYLE.stone, s, 0, H + ch + sh, KIND.mast);
        aviation(cx, H + ch + sh + 0.5, cz);
      } else if (crown === 'stepped') {
        let sw = w;
        let sd = d;
        let sy = H;
        for (let i = 0; i < 3; i++) {
          sw *= 0.74;
          sd *= 0.74;
          const sh = 6 + R() * 8;
          piece(cx, cz, sy, sh, sw, sd, 1, style, s, 1, sy + sh, KIND.cap);
          sy += sh;
        }
        piece(cx, cz, sy, Math.min(sw, sd) * 0.9, sw, sd, 0.05, style, s, 0, sy + Math.min(sw, sd) * 0.9, KIND.cap);
        aviation(cx, sy + Math.min(sw, sd) * 0.9 + 1, cz);
      } else {
        roofClutter(cx, cz, H, w, d, style, s, false);
        const m = 1 + Math.floor(R() * 2);
        for (let i = 0; i < m; i++) {
          const mh = 22 + R() * 40;
          const mx = cx + (m === 1 ? 0 : (i ? 1 : -1) * w * 0.22);
          piece(mx, cz, H, mh, 1.2, 1.2, 0.3, STYLE.stone, s, 0, H + mh, KIND.mast);
          aviation(mx, H + mh + 0.5, cz);
        }
      }
    }

    // The landmark: a stone podium, a faceted glass drum that narrows in
    // three breaths with a lit ring at each, a tall lantern and a needle.
    // It sits on the block nearest the downtown peak, and its body rises a
    // quarter above the tallest supertall, so the flyover has an anchor.
    const HERO_H = 450;
    function hero(x0, z0, x1, z1) {
      const s = R();
      const cx = (x0 + x1) / 2;
      const cz = (z0 + z1) / 2;
      buildings++;
      addFootprint(x0, z0, x1, z1, HERO_H + 95);
      const pod = 30;
      piece(cx, cz, 0, pod, x1 - x0, z1 - z0, 1, STYLE.stone, s, 1, pod, KIND.body);
      let w = Math.min(x1 - x0, z1 - z0) * 0.8;
      let y = pod;
      for (const top of [200, 320, 400]) {
        drum(cx, cz, y, top - y, w, 0.95, STYLE.hero, s, 1, top, KIND.body);
        w *= 0.95 * 0.88;
        y = top;
        aviation(cx + w * 0.55, top + 1, cz);
        aviation(cx - w * 0.55, top + 1, cz);
      }
      drum(cx, cz, y, HERO_H - y, w, 0.78, STYLE.hero, s, 0, HERO_H, KIND.lantern);
      const nh = 95;
      piece(cx, cz, HERO_H, nh, 3.4, 3.4, 0.08, STYLE.stone, s, 0, HERO_H + nh, KIND.mast);
      aviation(cx, HERO_H + nh + 0.5, cz);
    }
    const heroBlock = [Math.floor((downtown.x + HALF) / P), Math.floor((downtown.z + HALF) / P)];

    function lowRise(x0, z0, x1, z1, H, style) {
      const s = Math.floor(R() * 1e6);
      buildings++;
      const cx = (x0 + x1) / 2;
      const cz = (z0 + z1) / 2;
      const w = x1 - x0;
      const d = z1 - z0;
      addFootprint(x0, z0, x1, z1, H + 5);
      // Facade coordinates are world height, so stacked pieces share one
      // window grid: a stone base, a set-back top storey, a cornice or a
      // slate hip roof break up the box without breaking the facade.
      let y = 0;
      if (H > 13 && style !== STYLE.stone && R() < 0.4) {
        y = 7.9;
        piece(cx, cz, 0, y, w, d, 1, STYLE.stone, s, 1, H, KIND.body);
      }
      const narrow = Math.min(w, d) < 24;
      const form = R();
      if (H > 16 && form < 0.28) {
        const top = H - 3.4;
        piece(cx, cz, y, top - y, w, d, 1, style, s, 1, H, KIND.body);
        piece(cx, cz, top - 0.5, 1, w + 0.8, d + 0.8, 1, STYLE.stone, s, 0, H, KIND.cap);
        const sw = w * (0.6 + R() * 0.2);
        const sd = d * (0.6 + R() * 0.2);
        piece(cx + (R() - 0.5) * (w - sw), cz + (R() - 0.5) * (d - sd), top + 0.5, H - top - 0.5, sw, sd, 1, style, s, 1, H, KIND.body);
        roofClutter(cx, cz, H, sw, sd, style, s, false);
      } else if (narrow && style === STYLE.brick && form < 0.7) {
        piece(cx, cz, y, H - y, w, d, 1, style, s, 1, H, KIND.body);
        const rh = Math.min(w, d) * (0.3 + R() * 0.2);
        piece(cx, cz, H, rh, w + 0.6, d + 0.6, 0.2 + R() * 0.15, style, s, 0, H + rh, KIND.roof);
      } else {
        piece(cx, cz, y, H - y, w, d, 1, style, s, 1, H, KIND.body);
        if (R() < 0.55) piece(cx, cz, H - 0.5, 1.1, w + 0.9, d + 0.9, 1, STYLE.stone, s, 0, H + 0.6, KIND.cap);
        roofClutter(cx, cz, H + 0.6, w, d, style, s, true);
      }
    }

    // Splits [a, b] into pieces between minW and maxW wide.
    function split(a, b, minW, maxW) {
      const out = [];
      let p = a;
      while (b - p > minW * 1.5) {
        const w = Math.min(b - p, minW + R() * (maxW - minW));
        out.push([p, p + w]);
        p += w;
      }
      if (b - p > 1) out.push([p, b]);
      return out;
    }

    function block(bx, bz, far) {
      const x0 = lineAt(bx) + streetW(bx) / 2 + 3;
      const x1 = lineAt(bx + 1) - streetW(bx + 1) / 2 - 3;
      const z0 = lineAt(bz) + streetW(bz) / 2 + 3;
      const z1 = lineAt(bz + 1) - streetW(bz + 1) / 2 - 3;
      const cx = (x0 + x1) / 2;
      const cz = (z0 + z1) / 2;
      if (!far && bx === heroBlock[0] && bz === heroBlock[1]) return hero(x0, z0, x1, z1);
      const g1 = Math.exp(-((cx - downtown.x) ** 2 + (cz - downtown.z) ** 2) / (2 * 300 ** 2));
      const g2 = 0.5 * Math.exp(-((cx - midtown.x) ** 2 + (cz - midtown.z) ** 2) / (2 * 240 ** 2));
      let dens = far ? 0.1 + 0.22 * Math.exp(-((cx - downtown.x * 0.5) ** 2) / (2 * 500 ** 2)) : Math.max(g1, g2);
      dens = clamp(dens * (0.8 + R() * 0.4) + (far ? 0 : 0.06), 0, 1);

      if (dens > 0.42) {
        const lots = [];
        const sx = R() < 0.5 ? 1 : 2;
        const sz = R() < 0.5 ? 1 : 2;
        const mx = mix(x0, x1, 0.4 + R() * 0.2);
        const mz = mix(z0, z1, 0.4 + R() * 0.2);
        const xs = sx === 1 ? [[x0, x1]] : [[x0, mx - 3], [mx + 3, x1]];
        const zs = sz === 1 ? [[z0, z1]] : [[z0, mz - 3], [mz + 3, z1]];
        for (const a of xs) for (const b of zs) lots.push([a[0], b[0], a[1], b[1]]);
        for (const [lx0, lz0, lx1, lz1] of lots) {
          if (R() < 0.2) continue;
          const inset = R() * 5;
          const fx0 = lx0 + inset;
          const fx1 = lx1 - R() * 5;
          const fz0 = lz0 + R() * 5;
          const fz1 = lz1 - inset;
          const fp = Math.min(fx1 - fx0, fz1 - fz0);
          let H = 70 + 330 * Math.pow(dens, 1.6) * Math.pow(R(), 0.8);
          if (g1 > 0.82 && R() < 0.35) H = 280 + R() * 80;
          H = Math.min(H, fp * 9.5);
          const style = pick(R(), [[STYLE.glass, 4], [STYLE.ribbon, 1.5], [STYLE.deco, 2.5], [STYLE.stone, 2]]);
          tower(fx0, fz0, fx1, fz1, H, style);
        }
      } else if (dens > 0.16) {
        for (const [ax, bx2] of split(x0, x1, 18, 40))
          for (const [az, bz2] of split(z0, z1, 18, 40)) {
            if (R() < 0.12) continue;
            const H = 18 + 120 * Math.pow(dens, 1.3) * (0.4 + R() * 0.8);
            const style = pick(R(), [[STYLE.stone, 4], [STYLE.ribbon, 2], [STYLE.brick, 3], [STYLE.glass, 1.2]]);
            if (H > 60) tower(ax + 1, az + 1, bx2 - 1, bz2 - 1, H, style);
            else lowRise(ax + 1, az + 1, bx2 - 1, bz2 - 1, H, style);
          }
      } else {
        // Perimeter rows of narrow walk-ups around a courtyard.
        const depth = 14 + R() * 8;
        const style0 = R() < 0.65 ? STYLE.brick : STYLE.stone;
        const rows = [
          [x0, z0, x1, z0 + depth, 'x'],
          [x0, z1 - depth, x1, z1, 'x'],
          [x0, z0 + depth, x0 + depth, z1 - depth, 'z'],
          [x1 - depth, z0 + depth, x1, z1 - depth, 'z'],
        ];
        for (const [rx0, rz0, rx1, rz1, ax] of rows) {
          const parts = ax === 'x' ? split(rx0, rx1, 7, 16) : split(rz0, rz1, 7, 16);
          for (const [a, b] of parts) {
            if (R() < 0.05) continue;
            const H = 9 + R() * (8 + 26 * dens * 3);
            const style = R() < 0.8 ? style0 : pick(R(), [[STYLE.stone, 1], [STYLE.brick, 1], [STYLE.ribbon, 0.4]]);
            if (ax === 'x') lowRise(a + 0.3, rz0, b - 0.3, rz1, H, style);
            else lowRise(rx0, a + 0.3, rx1, b - 0.3, H, style);
          }
        }
      }
    }

    for (let bx = 0; bx < N; bx++) {
      for (let bz = 0; bz < N; bz++) if (!inPark(bx, bz)) block(bx, bz, false);
      for (let bz = FAR0; bz < FAR1; bz++) block(bx, bz, true);
      yield;
    }

    // Streetlamps: both kerbs of every street, skipping intersections and water.
    const SODIUM = [5.2, 2.2, 0.62];
    const LED = [4.4, 3.5, 2.6];
    function lampsAlong(axis, i, from, to) {
      const c = lineAt(i);
      const off = streetW(i) / 2 - 1.2;
      const col = isAvenue(i) ? LED : SODIUM;
      for (let t = from + LAMP_PHASE; t < to; t += LAMP_STEP) {
        const j = Math.round((t + HALF) / P);
        if (Math.abs(t - lineAt(j)) < streetW(j) / 2 + 1) continue;
        if (axis === 1 && inRiver(t)) continue;
        for (const sgn of [-1, 1]) {
          if (axis === 0) light(t, 7.5, c + sgn * off, 0.9, col, 0, 0);
          else light(c + sgn * off, 7.5, t, 0.9, col, 0, 0);
        }
      }
    }
    for (let i = 0; i <= N; i++) {
      lampsAlong(0, i, -HALF, HALF);
      lampsAlong(1, i, -HALF, lineAt(FAR1));
    }
    for (let i = FAR0; i <= FAR1; i++) lampsAlong(0, i, -HALF, HALF);

    yield;

    // Traffic: lanes in both directions on every street; cars are pure GPU
    // functions of (lane, phase, speed), so there is no per-frame CPU cost.
    const cars = [];
    function lanes(axis, i, start, len) {
      const c = lineAt(i);
      const av = isAvenue(i);
      const offs = av ? [2.0, 5.4, 8.8] : [3.0];
      for (const dir of [1, -1]) {
        offs.forEach((o, k) => {
          const speed = av ? 10 + (2 - k) * 2.2 + R() * 2 : 6.5 + R() * 3;
          const per100 = av ? 1.7 - k * 0.25 : 0.55;
          const gap = 100 / per100;
          let p = R() * gap;
          while (p < len) {
            cars.push(axis, c + dir * o, dir, start, p, speed, R(), len);
            p += Math.max(9, gap * (0.25 + R() * 1.5));
          }
        });
      }
    }
    for (let i = 0; i <= N; i++) {
      lanes(0, i, -HALF, N * P);
      lanes(1, i, -HALF, N * P);
      lanes(1, i, lineAt(FAR0), (FAR1 - FAR0) * P);
    }
    for (let i = FAR0; i <= FAR1; i++) lanes(0, i, -HALF, N * P);
    yield;
    // Shuffle so that drawing a prefix (lower quality tiers) thins traffic
    // evenly. This tail yields in bounded batches like the rest of the build.
    const nCars = cars.length / FLOATS_PER_CAR;
    for (let i = nCars - 1; i > 0; i--) {
      const j = Math.floor(R() * (i + 1));
      for (let k = 0; k < FLOATS_PER_CAR; k++) {
        const t = cars[i * FLOATS_PER_CAR + k];
        cars[i * FLOATS_PER_CAR + k] = cars[j * FLOATS_PER_CAR + k];
        cars[j * FLOATS_PER_CAR + k] = t;
      }
      if (i % 1500 === 0) yield;
    }
    const carArr = new Float32Array(cars);
    yield;

    // Core pieces first, roof clutter last, so low tiers can draw a prefix.
    const nPieces = boxes.length / FLOATS_PER_PIECE;
    let nCore = 0;
    for (let i = 0; i < nPieces; i++) if (boxes[i * FLOATS_PER_PIECE + 11] !== KIND.roof) nCore++;
    const boxArr = new Float32Array(boxes.length);
    let core = 0;
    let clutter = nCore;
    for (let i = 0; i < nPieces; i++) {
      const src = i * FLOATS_PER_PIECE;
      const dst = (boxes[src + 11] === KIND.roof ? clutter++ : core++) * FLOATS_PER_PIECE;
      for (let k = 0; k < FLOATS_PER_PIECE; k++) boxArr[dst + k] = boxes[src + k];
      if (i % 4000 === 3999) yield;
    }
    yield;
    // Round tower bodies first, water tanks last, for the same prefix draw.
    const cylArr = new Float32Array(cyls.length);
    let nCyl = 0;
    let nCylCore = 0;
    for (const roofPass of [false, true]) {
      for (let i = 0; i < cyls.length; i += FLOATS_PER_PIECE) {
        if ((cyls[i + 11] === KIND.roof) !== roofPass) continue;
        cylArr.set(cyls.slice(i, i + FLOATS_PER_PIECE), nCyl++ * FLOATS_PER_PIECE);
      }
      if (!roofPass) nCylCore = nCyl;
    }
    return {
      seed,
      downtown,
      footprints,
      footprintCells,
      nCore,
      nCylCore,
      park: park ? [park.x0, park.z0, park.x1, park.z1] : [0, 0, 0, 0],
      boxes: boxArr,
      cyls: cylArr,
      glows: new Float32Array(glows),
      cars: carArr,
      counts: {
        buildings,
        pieces: nPieces + cyls.length / FLOATS_PER_PIECE,
        windows,
        cars: nCars,
        lights: glows.length / FLOATS_PER_GLOW,
      },
    };
  }

  // Runs the builder in ~6 ms slices; a newer build cancels an older one.
  let buildToken = 0;
  function buildCity(seed, done) {
    const token = ++buildToken;
    const it = cityBuilder(seed);
    const step = () => {
      if (token !== buildToken) return;
      const t0 = performance.now();
      for (;;) {
        const r = it.next();
        if (r.done) return done(r.value);
        if (performance.now() - t0 > 6) return setTimeout(step, 0);
      }
    };
    // Start in a task of its own, not inside script evaluation or a click.
    setTimeout(step, 0);
  }

  // -------------------------------------------------------------- 3. shaders

  const COMMON = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2DShadow;
uniform mat4 uViewProj;
uniform vec3 uCamPos;
uniform float uTime;
uniform vec3 uSunDir, uSunCol, uMoonDir, uZen, uHor, uSunGlow, uAmb, uGlowCol;
uniform float uNight, uCloud, uRain, uWet, uFogD, uSnow, uSnowCover;
uniform float uOcc, uOffice, uWinVis, uLamp, uOutScale, uMirror, uFogK;
uniform vec2 uRes, uCityCenter;
uniform vec4 uCity;   // P, HALF, RIVER0, RIVER1
uniform vec4 uPark;   // x0 z0 x1 z1

float hash11(float p) { p = fract(p * .1031); p *= p + 33.33; p *= p + p; return fract(p); }
float hash12(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * .1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
vec2 hash22(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * vec3(.1031, .1030, .0973)); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.xx + p3.yz) * p3.zy); }
float hash13(vec3 p3) { p3 = fract(p3 * .1031); p3 += dot(p3, p3.zyx + 31.32); return fract((p3.x + p3.y) * p3.z); }
vec3 encodeTarget(vec3 col, vec2 pixel) {
  vec3 c = max(col * uOutScale, vec3(0.));
  float dither = (hash12(pixel) - .5) / 255.;
  return uOutScale < .5 ? clamp(sqrt(c) + dither, 0., 1.) : c;
}
vec3 decodeTarget(vec3 c) {
  return uOutScale < .5 ? c * c / uOutScale : c / uOutScale;
}
float vnoise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3. - 2. * f);
  return mix(mix(hash12(i), hash12(i + vec2(1, 0)), f.x), mix(hash12(i + vec2(0, 1)), hash12(i + vec2(1, 1)), f.x), f.y);
}
float fbm(vec2 p) {
  float a = .5, s = 0.;
  for (int i = 0; i < 5; i++) { s += a * vnoise(p); p = p * 2.03 + 17.1; a *= .5; }
  return s;
}

vec3 skyColor(vec3 d) {
  float y = d.y;
  float h = clamp(y, 0., 1.);
  vec3 col = mix(uHor, uZen, pow(h, .48));
  float sd = max(dot(d, uSunDir), 0.);
  float hz = exp(-abs(y) * 6.);
  col += uSunGlow * (pow(sd, 5.) * .5 * hz + pow(sd, 24.) * .5 + pow(sd, 400.) * 1.5) * (1. - .75 * uCloud);
  vec2 core = uCityCenter - uCamPos.xz;
  vec2 ray = d.xz;
  float towardCore = max(dot(ray * inversesqrt(max(dot(ray, ray), 1e-4)), core * inversesqrt(max(dot(core, core), 1e-4))), 0.);
  float cityDome = .1 + .9 * pow(towardCore, 4.);
  col += uGlowCol * (9. * exp(-max(y, 0.) * 30.) + .3 * exp(-max(y, 0.) * 10.)) * cityDome;
  return col;
}

// Exponential height fog with analytic integral; returns the fog amount.
float fogAmount(vec3 wp, out vec3 rd) {
  vec3 v = wp - uCamPos;
  float dist = length(v);
  rd = v / max(dist, 1e-3);
  float k = uFogK;
  float cy = abs(uCamPos.y);
  float ry = uMirror > .5 ? -rd.y : rd.y;
  float fy = k * ry * dist;
  float integ = abs(fy) > 1e-3 ? (1. - exp(-fy)) / fy : 1.;
  float a = uFogD * exp(-k * cy) * integ * dist;
  return 1. - exp(-a);
}
vec3 fogColor(vec3 rd) {
  vec3 d = normalize(vec3(rd.x, max(rd.y, 0.) * .25 + .02, rd.z));
  vec3 c = skyColor(d) * mix(1., .8, uCloud);
  c += uSunGlow * pow(max(dot(rd, uSunDir), 0.), 6.) * .6;
  float l = dot(c, vec3(.2126, .7152, .0722));
  return mix(c, l * vec3(.86, .95, 1.12), .35 * uNight + .3 * uCloud);
}
vec3 horizonColor(vec3 rd) {
  return fogColor(rd) + uLamp * vec3(.075, .042, .02) * min(1., uFogD * 120.);
}
// Aerial perspective: every surface converges on the sky's horizon colour by
// the far edge of the city, so no silhouette band survives at d.y = 0.
float farHaze(float dist) {
  float h = smoothstep(mix(700., 450., uNight), mix(3900., 2300., uNight), dist);
  return h * mix(.55 + .45 * h, 1., uNight);
}
vec3 applyFog(vec3 col, vec3 wp) {
  vec3 rd;
  float f = fogAmount(wp, rd);
  // Low fog is lit from below by sodium lamps; it cools toward the tops.
  vec3 fc = fogColor(rd) + uLamp * vec3(.075, .042, .02) * min(1., uFogD * 120.) * exp(-max(wp.y, 0.) / 60.);
  col = mix(col, fc, f);
  return mix(col, horizonColor(rd), farHaze(length(wp - uCamPos)));
}
`;

  // Buildings, crowns, roof clutter: one instanced program for boxes and cylinders.
  const BLD_VS = `${COMMON}
layout(location = 0) in vec3 aPos;
layout(location = 1) in vec3 aNor;
layout(location = 2) in vec4 iA;  // x z y0 h
layout(location = 3) in vec4 iB;  // w d taper style
layout(location = 4) in vec4 iC;  // seed windows topY kind
uniform float uCyl;  // 1 while drawing the faceted round prisms
out vec3 vW;
out vec3 vN;
out vec3 vF;
flat out vec4 vB;
flat out vec4 vC;
void main() {
  float tp = mix(1., iB.z, aPos.y);
  vec3 lp = vec3(aPos.x * iB.x * tp, aPos.y * iA.w, aPos.z * iB.y * tp);
  vec3 wp = vec3(iA.x + lp.x, iA.z + lp.y, iA.y + lp.z);
  vec3 n = aNor;
  if (abs(n.y) < .5 && iB.z < .999) {
    float he = abs(n.x) > abs(n.z) ? iB.x * .5 : iB.y * .5;
    n = normalize(vec3(n.x, (1. - iB.z) * he / iA.w * length(n.xz), n.z));
  }
  float u, fw;
  if (abs(aNor.x) > .5) { u = (aNor.x > 0. ? -lp.z : lp.z) + iB.y * .5; fw = iB.y; }
  else { u = (aNor.z > 0. ? lp.x : -lp.x) + iB.x * .5; fw = iB.x; }
  if (uCyl > .5 && abs(aNor.y) < .5) {
    // Wrap around the drum: face-centre angle plus the offset along the face.
    // Only the sides: a cap normal would hand atan(0, 0) a NaN.
    float a = atan(aNor.z, aNor.x);
    fw = ${CYL_PERIM.toFixed(5)} * iB.x;
    u = (a < 0. ? a + 6.2831853 : a) / 6.2831853 * fw + dot(lp.xz, vec2(-aNor.z, aNor.x));
  }
  vF = vec3(u, wp.y, fw);
  vW = wp;
  vN = n;
  vB = iB;
  vC = iC;
  gl_Position = uViewProj * vec4(wp, 1.);
}`;

  const SHADOW_FN = `
uniform sampler2DShadow uShadow;
uniform mat4 uShadowMat;
uniform float uShadowOn, uShadowTexel;
float shadowAt(vec3 wp, vec3 n) {
  if (uShadowOn < .5) return 1.;
  vec4 sp = uShadowMat * vec4(wp + n * 1.2, 1.);
  vec3 s = sp.xyz * .5 + .5;
  if (any(lessThan(s.xy, vec2(0))) || any(greaterThan(s.xy, vec2(1)))) return 1.;
  float t = uShadowTexel;
  float z = s.z - .0004;
  float sum = texture(uShadow, vec3(s.xy + vec2(-.6, -.2) * t, z))
            + texture(uShadow, vec3(s.xy + vec2(.2, -.6) * t, z))
            + texture(uShadow, vec3(s.xy + vec2(.6, .2) * t, z))
            + texture(uShadow, vec3(s.xy + vec2(-.2, .6) * t, z));
  return sum * .25;
}
`;

  const BLD_FS = `${COMMON}${SHADOW_FN}
in vec3 vW;
in vec3 vN;
in vec3 vF;
flat in vec4 vB;
flat in vec4 vC;
out vec4 outColor;

vec3 crownTint(float h) {
  if (h < .7) return vec3(1., .74, .44);
  if (h < .86) return vec3(.9, .94, 1.);
  if (h < .94) return vec3(1., .9, .78);
  return vec3(1., .5, .4);
}

void main() {
  vec3 n = normalize(vN);
  vec3 V = normalize(uCamPos - vW);
  float seed = vC.x;
  int style = int(vB.w + .5);
  int kind = int(vC.w + .5);
  float topY = vC.z;
  float h1 = hash11(seed * 1.37 + .3), h2 = hash11(seed * 7.13 + 1.1), h3 = hash11(seed * 3.71 + 2.7);

  vec3 alb; vec2 cell; vec2 win; float glassy; bool office;
  if (style == 0)      { alb = mix(vec3(.045, .06, .07), vec3(.07, .075, .085), h1); cell = vec2(1.6 + h2 * .7, 3.9 + h3 * .4); win = vec2(.82, .72); glassy = 1.; office = h3 > .4; }
  else if (style == 1) { alb = mix(vec3(.3, .27, .24), vec3(.55, .48, .4), h1) * mix(vec3(1.), vec3(.8, .85, .95), step(.6, h2));   cell = vec2(2.9 + h2 * .9, 3.3); win = vec2(.46, .56); glassy = 0.; office = h3 > .7; }
  else if (style == 2) { alb = mix(vec3(.3, .14, .09), vec3(.42, .25, .17), h1);   cell = vec2(3. + h2 * .7, 3.15); win = vec2(.42, .58); glassy = 0.; office = false; }
  else if (style == 3) { alb = mix(vec3(.5, .5, .48), vec3(.66, .64, .6), h1);     cell = vec2(2.3 + h2, 3.7); win = vec2(.97, .44); glassy = .55; office = true; }
  else if (style == 4) { alb = mix(vec3(.46, .41, .33), vec3(.6, .54, .44), h1);   cell = vec2(2.5 + h2 * .5, 3.6); win = vec2(.48, .7); glassy = .15; office = h3 > .45; }
  else if (style == 5) { alb = vec3(.1, .12, .14); cell = vec2(1.45, 4.2); win = vec2(.9, .8); glassy = 1.; office = true; }
  else                 { alb = vec3(.24, .17, .12); cell = vec2(1.); win = vec2(0.); glassy = 0.; office = false; }

  // Hip roofs count as roof down to a 63 degree pitch, so slate and snow reach them.
  bool roof = n.y > (kind == 2 ? .45 : .7);
  bool hasWin = vC.y > .5 && !roof;
  float cols = max(1., floor(vF.z / cell.x + .5));
  cell.x = vF.z / cols;
  float y = vF.y - 4.6;
  vec2 g = vec2(vF.x / cell.x, y / cell.y);
  vec2 id = floor(g);
  vec2 f = fract(g);
  vec2 fw = fwidth(g);
  float far = smoothstep(.4, 1.1, max(fw.x, fw.y));

  // Window rectangle inside the cell, antialiased by the cell footprint.
  vec2 lo = .5 - win * .5, hi = .5 + win * .5;
  vec2 e = max(fw, vec2(1e-4)) * .9;
  vec2 m2 = smoothstep(lo - e, lo + e, f) * (1. - smoothstep(hi - e, hi + e, f));
  float wm = mix(m2.x * m2.y, win.x * win.y, far);
  float ground = 1. - step(0., y);
  if (!hasWin || ground > .5) wm = 0.;

  // Who is home. Apartments light window by window; offices light floors in
  // tenancy runs of a few bays, never as one clean stripe.
  float act = .35 + .85 * hash11(seed * 5.3);
  float r = hash12(id + seed * 13.1);
  float fr = hash12(vec2(id.y, seed * 3.3));
  float fw2 = hash12(vec2(id.y * 3.7 + 1.3, seed * 2.1));
  float occ = min(uOcc * act, .72);
  float offc = clamp(uOffice * act, 0., 1.);
  float run = floor((id.x + fw2 * 9.) / mix(2., 7., hash12(vec2(id.y, seed * 6.1))));
  float runOn = step(hash12(vec2(run, id.y) + seed * 3.1), .68);
  float lit = office ? step(fr, offc) * runOn * step(.1, r) + step(r, .05) * step(.4, uOcc) : step(r, occ);
  float rowR = hash12(vec2(id.y * 1.7, seed * 1.9));
  float litFar = office ? mix(step(fr, offc) * .5, offc * .5, smoothstep(.5, 1.2, fw.y)) : occ * mix(.4, 1.5, rowR) * .8;
  lit = clamp(mix(lit, litFar, far), 0., 1.);
  float fl = hash12(id + seed * 7.7);
  if (fl < .02) lit *= step(.4, hash11(floor(uTime * (.15 + fl * 25.)) + r * 91.));

  float c = hash12(id * 1.31 + seed * 2.9);
  vec3 wc;
  // Most offices burn warm white; about one building in four runs cold tubes.
  float coldOffice = step(.74, h2);
  if (office) wc = mix(mix(vec3(1., .78, .52), vec3(1., .88, .7), fw2), vec3(.74, .87, 1.), coldOffice * (.5 + .5 * fr));
  else wc = c < .5 ? vec3(1., .55, .24) : c < .76 ? vec3(1., .72, .44) : c < .9 ? vec3(.82, .88, 1.) : vec3(.42, .55, 1.) * (.65 + .35 * sin(uTime * 4. + c * 60.));
  wc = mix(wc, office ? vec3(1., .84, .66) : vec3(1., .63, .34), far);
  float hb = hash12(id + seed * 4.1);
  float br = mix(.3 + 1.6 * hb * hb * (3. - 2. * hb), 1., far) * mix(.75, 1.15, h3);

  // A room behind every pane: ray-box interior mapping in facade space.
  // Windowless pieces have win = 0; divide by a floor so no pixel goes NaN
  // (a single NaN blooms into a black octagon).
  vec2 winS = max(win, vec2(.05));
  vec2 wf = clamp((f - lo) / winS, 0., 1.);
  float paneEdge = min(min(wf.x, 1. - wf.x), min(wf.y, 1. - wf.y));
  float paneFrame = wm * (1. - smoothstep(.035, .09, paneEdge)) * (1. - far);
  float interior = .9;
#ifndef LITE
  if (far < .99) {
    vec3 T = abs(n.x) > abs(n.z) ? vec3(0., 0., n.x > 0. ? -1. : 1.) : vec3(n.z > 0. ? 1. : -1., 0., 0.);
    vec3 Nf = abs(n.x) > abs(n.z) ? vec3(sign(n.x), 0., 0.) : vec3(0., 0., sign(n.z));
    vec3 vd = -V;
    vec3 rd = vec3(dot(vd, T), vd.y, -dot(vd, Nf)) / vec3(cell * winS, mix(3., 7., hash12(id + seed * 2.3)));
    rd.z = max(rd.z, 1e-3);
    rd.xy += step(abs(rd.xy), vec2(1e-5)) * 1e-5;
    vec3 tt = (step(0., rd) - vec3(wf, 0.)) / rd;
    float th = min(tt.x, min(tt.y, tt.z));
    vec3 hp = vec3(wf, 0.) + rd * th;
    float room = th == tt.z ? (.62 + .33 * c) * mix(.62, 1., smoothstep(.22, .42, hp.y + .2 * r))
               : th == tt.y ? (rd.y > 0. ? 1.3 * (.75 + .5 * step(.5, fract(hp.z * 2.5 + r))) : .45)
               : .6;
    room *= mix(1., .6, hp.z);
    interior = mix(room * 1.3, .9, far);
  }
#endif
  // Blinds from the top, curtains from the sides.
  float cur = hash12(id + seed * 9.7);
  float blind = smoothstep(1. - r * r * (office ? .45 : .95) - .02, 1. - r * r * (office ? .45 : .95) + .02, wf.y);
  float curt = office ? 0. : step(cur, .45) * (step(wf.x, .1 + .25 * cur) + step(.9 - .25 * c, wf.x));
  float cover = clamp(blind + curt, 0., 1.) * (1. - far);
  interior = mix(interior, .5, cover);
  wc = mix(wc, wc * vec3(1., .82, .62), cover * (office ? .3 : 1.));
  vec3 emis = wc * lit * br * interior * wm * (office ? 1.5 : 2.2) * uWinVis * (1. - paneFrame * .62);

  // Street-level shopfronts: bright glass under the first floor slab.
  if (hasWin && kind == 0 && vF.y < 4.6 && vW.y < 5.) {
    float sid = floor(vF.x / 7.);
    float sh = hash12(vec2(sid, seed));
    float band = smoothstep(.5, .8, vF.y) * (1. - smoothstep(3.4, 3.7, vF.y));
    float gap = smoothstep(.04, .1, fract(vF.x / 7.)) * (1. - smoothstep(.9, .96, fract(vF.x / 7.)));
    vec3 shop = sh < .62 ? vec3(1., .68, .38) : sh < .78 ? vec3(.95, .95, 1.) : sh < .9 ? vec3(1., .25, .55) : vec3(.2, .85, 1.);
    float on = step(.2, sh) * mix(.35, 1., uLamp);
    emis += shop * band * gap * on * 2.6 * uWinVis;
    wm = max(wm, band * gap * .9);
  }

  // Facade material: slab bands, vertical staining, ground-level grime.
  float stain = .78 + .22 * vnoise(vec2(vF.x * .12, vF.y * .025) + seed);
  vec3 wall = alb * stain;
  wall = mix(wall, alb * .42, paneFrame * .72);
  float floorBand = smoothstep(.86, .94, fract(g.y)) * (1. - far);
  if (hasWin) wall *= 1. - .42 * floorBand;
  if (hasWin) {
    float bayEdge = 1. - smoothstep(.012, .045, min(f.x, 1. - f.x));
    wall *= 1. - bayEdge * .12 * (1. - far);
  }
  if (style == 4) wall *= .85 + .15 * step(.5, fract(g.x + .5));
  // Snow settles on every floor ledge.
  if (hasWin) wall = mix(wall, vec3(1.), uSnowCover * smoothstep(.86, .92, fract(g.y)) * (1. - smoothstep(.985, 1., fract(g.y))) * .95 * (1. - far * .4));
  wall *= 1. - .35 * uWet;
  bool ledge = roof && vW.y < topY - 1.;
  if (ledge) {
    // A concrete parapet: never darker than stone, even on dark glass towers.
    wall = max(alb, vec3(.34, .33, .31)) * stain;
    wall = mix(wall, vec3(1.), uSnowCover * .92);
  } else if (roof) {
    float roofGrazing = 1. - smoothstep(.08, .42, max(dot(n, V), 0.));
    vec3 roofAlbedo = mix(vec3(.13, .12, .115), max(alb, vec3(.34, .33, .31)), roofGrazing * .82);
    wall = roofAlbedo * (.75 + .5 * vnoise(vW.xz * .3));
    // Settled snow: near-total cover with a few wind-scoured patches.
    wall = mix(wall, vec3(1.), uSnowCover * (.86 + .14 * smoothstep(.25, .55, vnoise(vW.xz * .5 + 3.))));
  }
  if (kind == 3) wall = vec3(.25, .24, .23);

  // Light: sun with shadows, sky ambient, streetlight uplight at the base, AO.
  float ndl = max(dot(n, uSunDir), 0.);
  float sh = ndl > 0. ? shadowAt(vW, n) : 0.;
  float ao = mix(.22, 1., smoothstep(0., 55., vW.y));
  ao *= mix(.64, 1., smoothstep(0., 3., vW.y));
  vec3 amb = (uAmb + uGlowCol * (.35 + (roof ? 2.5 : .6) * uSnowCover)
            + uSnowCover * vec3(.2, .22, .26) * (roof ? 8. : 1.2)) * (.62 + .38 * n.y) * ao;
  vec3 bounce = uSunCol * .06 * max(uSunDir.y, 0.) * (1. - abs(n.y)) * ao;
  vec3 uplight = vec3(1., .5, .2) * uLamp * .55 * exp(-vW.y / 16.) * (1. - abs(n.y));
  vec3 diffuse = wall * (uSunCol * ndl * sh + amb + bounce + uplight);

  vec3 R = reflect(-V, n);
  float fres = .04 + .96 * pow(max(1. - clamp(dot(n, V), 0., 1.), 0.), 5.);
  vec3 env = skyColor(normalize(vec3(R.x, max(R.y, .02), R.z)));
  env = mix(env, env * .2 + uGlowCol * .55 + vec3(.012, .02, .045) * uNight,
            1. - smoothstep(-.2, .15, R.y));
  vec3 spec = uSunCol * pow(max(dot(R, uSunDir), 0.), 220.) * sh * (kind == 0 ? 4. : .6);
  float glassAmt = roof ? 0. : max(wm * (1. - lit * .0), glassy * .85) * (kind == 3 ? 0. : 1.);
  vec3 glass = vec3(.015, .02, .025) * amb + (env * mix(.1 + .22 * glassy, 1., fres) * mix(.6, 1., uWet) + spec) * mix(.55, 1., glassy);
  vec3 col = mix(diffuse, glass, glassAmt) + emis;
  float nightRim = pow(max(1. - max(dot(n, V), 0.), 0.), 2.) * uNight;
  col += vec3(.035, .055, .11) * nightRim;

  // Floodlit crowns on the tall towers; the landmark always burns, in its
  // own cold white that no other tower uses.
  bool hero = style == 5;
  if (topY > 120. && !roof && kind != 4) {
    float ht = hash11(seed * 9.1);
    float span = hero ? 16. : max(14., topY * .09);
    float band = smoothstep(topY - span, topY, vW.y);
    float capLit = (kind == 1 || kind == 3) ? .55 * exp(-max(vW.y - (topY - 70.), 0.) / 18.) : band * band;
    vec3 tint = hero ? vec3(.72, .9, 1.) : crownTint(ht);
    float onAt = hero ? 1.6 : step(.45, ht);
    col += (alb * 1.4 + .02) * tint * capLit * uWinVis * uLamp * onAt * 1.2;
    if ((style == 0 || hero) && kind == 0) col += tint * band * smoothstep(.97, 1., fract(g.y)) * 2.5 * uLamp * onAt;
  }

  // Lantern crowns: a glass drum or box of vertical lit fins that brightens
  // toward the top. Faintly lit by day, a beacon at night.
  if (kind == 4 && !roof) {
    float fin = 1. - smoothstep(.05, .2 + fw.x * .5, abs(fract(vF.x / 2.2) - .5));
    fin = mix(fin, .3, far);
    float rise = smoothstep(topY - 70., topY, vW.y);
    vec3 tint = hero ? vec3(.72, .9, 1.) : crownTint(hash11(seed * 9.1));
    float on = hero ? 2.4 : step(.2, hash11(seed * 9.1)) * .8;
    col += tint * ((hero ? .18 : .05) + fin) * mix(.35, 1.2, rise) * on * mix(.06, 1., uLamp) * uWinVis;
  }

  col = applyFog(col, vW);
  outColor = vec4(encodeTarget(col, gl_FragCoord.xy), 1.);
}`;

  const DEPTH_FS = `#version 300 es
precision mediump float;
out vec4 o;
void main() { o = vec4(1.); }`;

  // Ground: streets, kerbs, crossings, plazas, park, river and the far city
  // beyond the modelled grid, all procedural from the same grid constants.
  const GROUND_VS = `${COMMON}
layout(location = 0) in vec2 aPos;
out vec3 vW;
void main() {
  vW = vec3(aPos.x, 0., aPos.y);
  gl_Position = uViewProj * vec4(vW, 1.);
}`;

  const GROUND_FS = `${COMMON}${SHADOW_FN}
uniform sampler2D uRefl;
uniform float uReflOn;
in vec3 vW;
out vec4 outColor;

float sw(float i) { return mod(i, 4.) == 2. ? 30. : 16.; }

// Nearest lamp on the street whose centre line is at 'c' along this axis.
float lampPool(float across, float along, float c, float w, float spread) {
  float side = sign(across - c);
  float lx = c + side * (w * .5 - 1.2);
  float k = floor((along - (-uCity.y + 16.)) / 32. + .5);
  float lz = -uCity.y + 16. + k * 32.;
  float j = floor((lz + uCity.y) / uCity.x + .5);
  float cj = -uCity.y + j * uCity.x;
  float skip = step(abs(lz - cj), sw(j) * .5 + 1.);
  float dx = across - lx, dz = along - lz;
  return exp(-(dx * dx + dz * dz) / (2. * spread * spread)) * (1. - skip);
}

// Mirror images of nearby streetlamps smear toward the eye across wet asphalt.
vec3 lampStreaks(vec2 p, float len, float pix) {
  float H = uCity.y, Pp = uCity.x;
  float t = 7.5 / (7.5 + uCamPos.y);
  vec2 gp = (p - uCamPos.xz * t) / (1. - t);
  vec3 sum = vec3(0.);
  for (int ax = 0; ax < 2; ax++) {
    vec2 q = ax == 0 ? gp : gp.yx;
    float li = floor((q.x + H) / Pp + .5);
    float c = -H + li * Pp;
    float w = sw(li);
    float lx = c + (q.x > c ? 1. : -1.) * (w * .5 - 1.2);
    float lz = -H + 16. + floor((q.y + H - 16.) / 32. + .5) * 32.;
    float j = floor((lz + H) / Pp + .5);
    float ok = 1. - step(abs(lz - (-H + j * Pp)), sw(j) * .5 + 1.);
    vec2 L = ax == 0 ? vec2(lx, lz) : vec2(lz, lx);
    ok *= 1. - step(uCity.z - 2., L.y) * step(L.y, uCity.w + 2.);
    vec2 e = uCamPos.xz - L + vec2(1e-3, 0.);
    vec2 vd = normalize(e);
    vec2 d = p - (L + e * t);
    float al = dot(d, vd), ac = dot(d, vec2(-vd.y, vd.x));
    vec3 lc = w > 20. ? vec3(1., .72, .45) : vec3(1., .46, .16);
    sum += lc * ok * exp(-ac * ac / (.5 + pix * pix)) * exp(-al * al / (al > 0. ? len : 10.));
  }
  return sum;
}

void main() {
  vec2 p = vW.xz;
  float Pp = uCity.x, H = uCity.y;
  vec3 V = normalize(uCamPos - vW);
  float dist = length(uCamPos - vW);
  vec2 fwp = fwidth(p);
  float pix = max(fwp.x, fwp.y);

  vec2 li = floor((p + H) / Pp + .5);
  vec2 lc = -H + li * Pp;
  vec2 d = p - lc;
  vec2 w = vec2(sw(li.x), sw(li.y));
  vec2 ad = abs(d);
  float shore0 = uCity.z + sin(p.x * .011) * 20. + sin(p.x * .027 + 1.1) * 8. + sin(p.x * .004 + 2.) * 7.;
  float shore1 = uCity.w + sin(p.x * .009 + 2.3) * 13. + sin(p.x * .021) * 6.;
  bool water = p.y > shore0 && p.y < shore1;
  bool modelled = abs(p.x) < H + 4. && p.y > -H - 4. && p.y < H + 1004.;

  // Distance-based simplification so the grid never shimmers.
  float detail = 1. - smoothstep(1.2, 4., pix);

  vec2 road = step(ad, w * .5 - 3.5);
  vec2 walk = step(ad, w * .5) - road;
  float isRoad = max(road.x, road.y);
  float isWalk = max(walk.x, walk.y) * (1. - isRoad);
  vec3 alb = vec3(.11, .105, .1);
  float rough = 1.;
  if (isRoad > .5) {
    alb = vec3(.045, .045, .05) * (.8 + .4 * vnoise(p * .35));
    // Lane markings on whichever street we're on.
    float along = road.x > .5 && road.y < .5 ? d.x : road.y > .5 && road.x < .5 ? d.y : 99.;
    float other = road.x > .5 && road.y < .5 ? p.y : p.x;
    float wl = road.x > .5 && road.y < .5 ? w.x : w.y;
    float aa = max(pix, .05);
    float paint = 0.;
    vec3 paintCol = vec3(.75);
    if (along < 90.) {
      float a = abs(along);
      if (wl > 20.) {
        paint += 1. - smoothstep(.12, .12 + aa, abs(a - .3));
        paintCol = vec3(.8, .6, .2);
        float dash = step(.5, fract(other / 9.));
        paint += (1. - smoothstep(.08, .08 + aa, abs(a - 3.7))) * dash;
        paint += (1. - smoothstep(.08, .08 + aa, abs(a - 7.1))) * dash;
      } else {
        paint += (1. - smoothstep(.07, .07 + aa, a)) * step(.55, fract(other / 8.));
      }
    }
    // Zebra crossings where the road meets an intersection.
    vec2 ex = ad - w * .5;
    if (road.x > .5 && ex.y > .5 && ex.y < 4.5) paint += step(.5, fract(p.x / 1.4)) * .9;
    if (road.y > .5 && ex.x > .5 && ex.x < 4.5) paint += step(.5, fract(p.y / 1.4)) * .9;
    alb = mix(alb, paintCol * .45, clamp(paint, 0., 1.) * (1. - smoothstep(.45, 1.5, pix)) * .8);
    rough = .9;
  } else if (isWalk > .5) {
    alb = vec3(.2, .195, .19) * (.85 + .15 * step(.06, fract(p.x / 1.5)) * step(.06, fract(p.y / 1.5)));
  } else {
    alb = vec3(.09, .088, .085) * (.7 + .5 * vnoise(p * .15));
    if (p.x > uPark.x && p.x < uPark.z && p.y > uPark.y && p.y < uPark.w) {
      float tree = smoothstep(.45, .75, fbm(p * .08));
      alb = mix(vec3(.04, .065, .03), vec3(.02, .04, .018), tree);
    }
  }

  // Beyond the modelled city: rooftops by day, lit houses by night.
  float houses = 0.;
  if (!modelled && isRoad < .5 && isWalk < .5) {
    vec2 rc = floor(p / 11.);
    float rh = hash12(rc + 7.);
    vec3 roofs = mix(vec3(.16, .15, .14), rh < .3 ? vec3(.34, .2, .15) : vec3(.3, .29, .27), rh);
    roofs *= .75 + .5 * step(.18, fract(p.x / 11.)) * step(.18, fract(p.y / 11.));
    alb = mix(roofs, vec3(.2, .18, .17), smoothstep(.2, .9, pix / 11.));
  }
  if (!modelled && isRoad < .5 && isWalk < .5) {
    vec2 hc = floor(p / 14.);
    float hh = hash12(hc);
    vec2 hp = fract(p / 14.) - .5;
    float dot1 = (1. - smoothstep(.06, .2, length(hp))) * step(.76, hh);
    float district = mix(.12, 1., smoothstep(.18, .78, hash12(floor(p / 140.) + 83.)));
    float blockActivity = mix(.55, 1., hash12(floor(p / 42.) + 19.));
    houses = mix(dot1, .24 * .08, smoothstep(.15, .9, pix / 14.))
      * mix(.4, 1., smoothstep(.3, .7, fbm(p * .004 + 4.))) * district * blockActivity;
  }

  // Snow and slush.
  float snowAmt = uSnowCover * (isRoad > .5 ? .5 * (.55 + .45 * vnoise(p * .8)) : .95);
  alb = mix(alb, vec3(.9, .92, .95), snowAmt);

  // Wet: darker albedo, puddles, rain ripples.
  float puddle = smoothstep(.42, .7, fbm(p * .045 + 3.1));
  float wet = uWet * mix(.55, 1., puddle) * (1. - snowAmt * .7);
  alb *= 1. - .55 * wet;

  vec2 nrm = (vec2(vnoise(p * 1.7), vnoise(p * 1.7 + 9.)) - .5) * .18 * (1. - wet * .7);
  if (uRain > .01 && detail > .01) {
    vec2 rp = p * .9;
    vec2 ci = floor(rp);
    vec2 fp = fract(rp) - .5 - (hash22(ci) - .5) * .5;
    float t = fract(uTime * 1.3 + hash12(ci));
    float rr = length(fp);
    float ring = sin((rr - t * .5) * 60.) * exp(-rr * 7.) * (1. - t) * step(rr, t * .5 + .05);
    nrm += fp / max(rr, 1e-3) * ring * .25 * uRain * detail;
  }

  // Lighting.
  float sh = shadowAt(vW, vec3(0, 1, 0));
  vec3 lightIn = uSunCol * max(uSunDir.y, 0.) * sh + uAmb + uGlowCol * (.6 + 2. * uSnowCover)
               + uSnowCover * vec3(.22, .25, .3);
  // Streetlamps: real pools up close; far away, an emissive lattice of
  // street light that averages out before it can alias.
  vec3 lampCol = (abs(d.x) < abs(d.y) ? sw(li.x) : sw(li.y)) > 20. ? vec3(1., .72, .45) : vec3(1., .46, .16);
  vec3 lampLight = vec3(0.);
  if (!water) {
    float spread = 8.5;
    float pools = lampPool(p.x, p.y, lc.x, w.x, spread) + lampPool(p.y, p.x, lc.y, w.y, spread);
    float street = max(isRoad, isWalk);
    float hood = modelled ? 1. : mix(.5, 1.2, smoothstep(.2, .8, fbm(p * .004 + 4.)));
    float lattice = mix(street, .36, smoothstep(6., 16., pix));
    vec3 nearL = alb * lampCol * pools * mix(.12, 1., street) * 4.5;
    vec3 farL = lampCol * .075 * lattice * hood;
    lampLight = mix(nearL, farL, smoothstep(2., 9., pix)) * uLamp;
  }
  float houseTint = hash12(floor(p / 14.) + 11.);
  vec3 houseGlow = houseTint < .46 ? vec3(1., .48, .2) : houseTint < .72 ? vec3(1., .76, .48) : houseTint < .9 ? vec3(.58, .72, 1.) : vec3(.34, .5, 1.);
  float houseBrightness = mix(.32, 1.25, hash12(floor(p / 14.) + 49.));
  vec3 col = alb * lightIn + lampLight + houseGlow * houses * houseBrightness * .8 * uLamp;

  // Reflections: the planar mirror pass, stretched into streaks on wet asphalt.
  float fres = .02 + .98 * pow(max(1. - clamp(V.y, 0., 1.), 0.), 5.);
  float refl = water ? mix(.08, 1., fres) : wet * mix(.48, 1., fres) * 1.35;
  vec3 rc;
  vec2 suv = gl_FragCoord.xy / uRes;
  if (water) {
    // Long horizontal swell bands; amplitude fades where they'd alias.
    float t = uTime;
    float fz = fwp.y;
    float calm = 1. - smoothstep(1.5, 9., fz);
    vec2 wq = vec2(p.x * .012, p.y * .16);
    float w1 = vnoise(wq + vec2(t * .05, -t * .3)) - .5;
    float w2 = vnoise(wq * vec2(2.3, 2.1) + vec2(-t * .08, t * .45) + 11.) - .5;
    nrm = vec2(w1 * .35 + w2 * .2, w1 + w2 * .6) * mix(.25, 1., calm) * (1. + uRain * .6);
  }
  if (uReflOn > .5) {
    vec2 o = water ? vec2(nrm.x * .012, nrm.y * .03) : nrm * .025;
    float streak = water ? .006 : .009;
    rc = decodeTarget(texture(uRefl, suv + o).rgb) * .34
       + decodeTarget(texture(uRefl, suv + o + vec2(0., -streak)).rgb) * .26
       + decodeTarget(texture(uRefl, suv + o + vec2(0., -streak * 2.2)).rgb) * .22
       + decodeTarget(texture(uRefl, suv + o + vec2(0., -streak * 3.6)).rgb) * .18;
  } else {
    rc = fogColor(reflect(-V, vec3(0, 1, 0))) * .6 + uGlowCol * .5;
  }

  if (water) {
    vec3 deep = vec3(.006, .012, .016) * (uAmb * 4. + .2) + uSunCol * max(uSunDir.y, 0.) * .015;
    deep = mix(deep, fogColor(V) * .58 + vec3(.014, .018, .024), smoothstep(.0012, .008, uFogD));
    float edge = smoothstep(shore0, shore0 + 6., p.y) * (1. - smoothstep(shore1 - 6., shore1, p.y));
    col = mix(vec3(.12, .11, .1) * lightIn, deep, edge);
    refl *= edge;
  } else if (p.y > shore0 - 22. && p.y < shore1 + 30. && isRoad < .5) {
    col = vec3(.15, .14, .13) * (lightIn + vec3(1., .5, .2) * uLamp * .5);
  }
  col = mix(col, rc, clamp(refl, 0., 1.));
#ifndef LITE
  if (!water && modelled && uLamp * wet > .01) {
    float street = max(isRoad, isWalk * .6);
    col += lampStreaks(p + nrm * 3., 260., pix) * uLamp * wet * street * mix(.7, 1.6, fres) * mix(1.2, 2.6, puddle) * (1. - smoothstep(2., 6., pix));
  }
#endif

  col = applyFog(col, vW);
  // Let a little of the planar image survive the dense fog on water. A full
  // height-fog blend erases the river into the same flat color as the sky.
  float fogWater = smoothstep(.002, .008, uFogD);
  if (water && uReflOn > .5) col = mix(col, rc, fogWater * .25);
  outColor = vec4(encodeTarget(col, gl_FragCoord.xy), 1.);
}`;

  // Cars: a box body and a glass cabin, placed entirely on the GPU.
  const CAR_FN = `
layout(location = 3) in vec4 iL;  // axis coord dir start
layout(location = 4) in vec4 iM;  // phase speed colour length
vec3 carPlace(float t, out vec2 fwd, out float fade) {
  float s = iM.x + iM.y * t;
  float along = mod(s, iM.w);
  float k = 6.2831853 / uCity.x;
  const float stopLead = 10.;
  float a2 = along - .62 * (sin(k * (along + stopLead)) - sin(k * stopLead)) / k;
  float pos = iL.z > 0. ? iL.w + a2 : iL.w + iM.w - a2;
  fwd = iL.x < .5 ? vec2(iL.z, 0.) : vec2(0., iL.z);
  fade = smoothstep(0., 40., a2) * (1. - smoothstep(iM.w - 40., iM.w, a2));
  return iL.x < .5 ? vec3(pos, 0., iL.y) : vec3(iL.y, 0., pos);
}
`;

  const CAR_VS = `${COMMON}
layout(location = 0) in vec3 aPos;
layout(location = 1) in vec3 aNor;
layout(location = 2) in float aPart;
${CAR_FN}
out vec3 vW;
out vec3 vN;
flat out float vPart;
flat out float vSeed;
void main() {
  vec2 fwd; float fade;
  vec3 base = carPlace(uTime, fwd, fade);
  vec2 side = vec2(-fwd.y, fwd.x);
  float len = iM.z > .93 ? 2.6 : 1.;
  vec3 lp = aPos * fade;
  lp.x *= len;
  if (iM.z > .93) lp.y *= 1.9;
  vec3 wp = base + vec3(fwd.x * lp.x + side.x * lp.z, lp.y, fwd.y * lp.x + side.y * lp.z);
  vN = vec3(fwd.x * aNor.x + side.x * aNor.z, aNor.y, fwd.y * aNor.x + side.y * aNor.z);
  vW = wp;
  vPart = aPart;
  vSeed = iM.z;
  gl_Position = uViewProj * vec4(wp, 1.);
}`;

  const CAR_FS = `${COMMON}
in vec3 vW;
in vec3 vN;
flat in float vPart;
flat in float vSeed;
out vec4 outColor;
void main() {
  vec3 n = normalize(vN);
  vec3 V = normalize(uCamPos - vW);
  float h = vSeed;
  vec3 paint = h < .25 ? vec3(.7) : h < .45 ? vec3(.02) : h < .6 ? vec3(.3, .31, .33) : h < .7 ? vec3(.4, .03, .03) : h < .8 ? vec3(.04, .08, .2) : h < .88 ? vec3(.75, .5, .05) : vec3(.12, .14, .1);
  if (h > .93) paint = vec3(.5, .52, .5);
  vec3 lightIn = uSunCol * max(dot(n, uSunDir), 0.) + uAmb * (.6 + .4 * n.y) + vec3(1., .5, .2) * uLamp * .7;
  vec3 col = paint * lightIn;
  vec3 R = reflect(-V, n);
  float fres = .04 + .96 * pow(max(1. - clamp(dot(n, V), 0., 1.), 0.), 5.);
  vec3 env = skyColor(normalize(vec3(R.x, abs(R.y), R.z)));
  col += env * fres * (vPart > .5 ? .9 : .35);
  if (vPart > .5) col = col * .15 + env * .2;
  col = applyFog(col, vW);
  outColor = vec4(encodeTarget(col, gl_FragCoord.xy), 1.);
}`;

  // Shared glow fragment: a soft capsule, used for lamps, aviation lights,
  // headlights and taillights (stretched into light trails).
  const GLOW_FS = `${COMMON}
in vec3 vCol;
in vec2 vQ;
in float vLen;
out vec4 outColor;
void main() {
  float x = vQ.x - clamp(vQ.x, 0., vLen);
  float r2 = x * x + vQ.y * vQ.y;
  float core = exp(-r2 * 3.2);
  float trail = vLen > 0. ? mix(1., .25, clamp(vQ.x / max(vLen, 1e-3), 0., 1.)) : 1.;
  outColor = vec4(encodeTarget(vCol * core * trail, gl_FragCoord.xy), 1.);
}`;

  // Projects a light segment A->B into a camera-facing capsule with a minimum
  // pixel radius; intensity is scaled down when the radius is clamped up so
  // distant lights keep their energy instead of shimmering.
  const CAPSULE_FN = `
uniform float uProjY;
uniform float uEnergyFloor;
out vec3 vCol;
out vec2 vQ;
out float vLen;
const vec2 CORNERS[6] = vec2[6](vec2(0, -1), vec2(1, -1), vec2(1, 1), vec2(0, -1), vec2(1, 1), vec2(0, 1));
void capsule(vec3 A, vec3 B, float radius, vec3 col, float minPx) {
  vec2 c = CORNERS[gl_VertexID % 6];
  vec4 ca = uViewProj * vec4(A, 1.);
  vec4 cb = uViewProj * vec4(B, 1.);
  if (ca.w < 1. || cb.w < 1.) { gl_Position = vec4(2., 2., 2., 1.); vCol = vec3(0); vQ = vec2(9.); vLen = 0.; return; }
  vec2 sa = ca.xy / ca.w * uRes * .5;
  vec2 sb = cb.xy / cb.w * uRes * .5;
  float rpx = radius * uProjY * uRes.y * .5 / ca.w;
  float r = max(rpx, minPx);
  float energy = max((rpx * rpx) / (r * r), uEnergyFloor);
  vec2 dir = sb - sa;
  float L = length(dir);
  dir = L > 1e-3 ? dir / L : vec2(1., 0.);
  vec2 nrm = vec2(-dir.y, dir.x);
  vec2 base = mix(sa, sb, c.x);
  vec2 off = nrm * r * c.y + dir * r * (c.x * 2. - 1.);
  vec2 s = (base + off) / (uRes * .5);
  float w = mix(ca.w, cb.w, c.x);
  float z = mix(ca.z / ca.w, cb.z / cb.w, c.x);
  gl_Position = vec4(s * w, z * w, w);
  vLen = L / r;
  vQ = vec2(c.x * vLen + (c.x * 2. - 1.), c.y);
  vec3 rd;
  float f = fogAmount(A, rd);
  vCol = col * energy * (1. - f * .85);
}
`;

  const GLOW_VS = `${COMMON}${CAPSULE_FN}
layout(location = 0) in vec4 iP;  // xyz size
layout(location = 1) in vec4 iK;  // rgb type+phase
void main() {
  float type = floor(iK.w);
  float phase = fract(iK.w);
  vec3 col = iK.rgb;
  float halo = 1. + min(uFogD * 400., 1.4);
  float on = 1.;
  if (type < .5) on = uLamp;
  else on = mix(.15, 1., uLamp * .6 + .4) * smoothstep(.0, .05, fract(uTime * .55 + phase)) * (1. - smoothstep(.12, .2, fract(uTime * .55 + phase)));
  capsule(iP.xyz, iP.xyz, iP.w * halo, col * on / (halo * .7 + .3), type < .5 ? 1.1 : 1.4);
}`;

  const CARLIGHT_VS = `${COMMON}${CAPSULE_FN}
${CAR_FN}
uniform float uHeadOn;
void main() {
  int li = gl_VertexID / 6;
  vec2 fwd; float fade;
  vec3 base = carPlace(uTime, fwd, fade);
  vec2 side = vec2(-fwd.y, fwd.x);
  bool head = li < 2;
  float sx = (li % 2 == 0) ? -.68 : .68;
  float len = iM.z > .93 ? 2.6 : 1.;
  float lx = (head ? 2.32 : -2.32) * len;
  vec3 A = base + vec3(fwd.x * lx + side.x * sx, .72, fwd.y * lx + side.y * sx);
  vec2 trailDir = -fwd;
  float trail = iM.y * 1.65 * smoothstep(.15, .85, uLamp);
  vec3 B = A + vec3(trailDir.x, 0., trailDir.y) * trail;
  vec3 toCam = normalize(uCamPos - A);
  float facing = dot(vec3(fwd.x, 0., fwd.y), toCam);
  vec3 col;
  float halo = 1. + min(uFogD * 300., 1.6);
  if (head) col = vec3(6., 5., 3.7) * mix(.25, 1.3, smoothstep(-.3, .6, facing));
  else col = vec3(5.5, .3, .1) * mix(.35, 1.1, (1. - smoothstep(-.6, .3, facing)));
  col *= uHeadOn * fade * (head ? mix(.08, 1., uLamp) : uLamp * uLamp) / (halo * .7 + .3);
  capsule(A, B, .43 * halo, col, 1.15);
}`;

  const PARTICLE_VS = `${COMMON}${CAPSULE_FN}
uniform float uSnowMode;
uniform float uCount;
void main() {
  float id = float(gl_InstanceID);
  vec3 h = vec3(hash11(id * .717), hash11(id * 1.31 + 4.), hash11(id * 2.17 + 9.));
  float box = uSnowMode > .5 ? 55. : 70.;
  vec3 c = uCamPos;
  float fall = uSnowMode > .5 ? 1.4 + h.x * .8 : 11. + h.x * 4.;
  vec3 wind = uSnowMode > .5 ? vec3(1.2, 0., .6) : vec3(2.5, 0., 1.);
  vec3 p = h * box + wind * uTime - vec3(0., fall * uTime, 0.);
  if (uSnowMode > .5) p.xz += vec2(sin(uTime * .7 + id), cos(uTime * .6 + id * 1.7)) * 1.2;
  p = c + (fract((p - c) / box) - .5) * box;
  vec3 vel = wind - vec3(0., fall, 0.);
  vec3 B = p + vel * (uSnowMode > .5 ? .0 : .085);
  float amt = uSnowMode > .5 ? uSnow : uRain;
  vec3 lightCol = uSunCol * .06 + uAmb * 2.5 + vec3(dot(uGlowCol, vec3(.3, .55, .15))) * 2.5 + vec3(.014, .016, .02);
  // Rain catches the sodium glow from below; nearer the street it burns brighter.
  lightCol += uGlowCol * 6. * (uSnowMode > .5 ? 0. : 1.) * exp(-max(p.y, 0.) / 90.);
  vec3 col = lightCol * amt * (uSnowMode > .5 ? 2.8 : 2.);
  if (id > uCount) col = vec3(0.);
  capsule(p, B, uSnowMode > .5 ? .045 : .01, col, uSnowMode > .5 ? .9 : .45);
}`;

  const SKY_VS = `#version 300 es
out vec2 vNdc;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2)) * 2. - 1.;
  vNdc = p;
  gl_Position = vec4(p, 1., 1.);
}`;

  const SKY_FS = `${COMMON}
uniform mat4 uInvViewProj;
in vec2 vNdc;
out vec4 outColor;
void main() {
  vec4 q = uInvViewProj * vec4(vNdc, 1., 1.);
  vec3 d = normalize(q.xyz / q.w - uCamPos);
  vec3 col = skyColor(d);
  float clear = 1. - uCloud;

  if (d.y > 0.) {
    // Stars: jittered points in a direction-space grid, hidden by day and cloud.
    vec3 sd = d * 360.;
    vec3 cid = floor(sd);
    float sh = hash13(cid);
    vec3 jit = vec3(hash13(cid + 1.7), hash13(cid + 3.1), hash13(cid + 5.9)) * .6 + .2;
    float sr = length(fract(sd) - jit);
    float star = step(.978, sh) * exp(-sr * sr * 40.) * (.7 + .3 * sin(uTime * (1. + sh * 3.) + sh * 90.));
    star *= max(sh - .978, 0.) * 700.;
    float glowL = dot(col, vec3(.2126, .7152, .0722));
    col += vec3(.78, .85, 1.) * star * .3 * uNight * clear * clear * smoothstep(.03, .22, d.y) * exp(-glowL * 60.);

    // Moon: a long-lens disc with maria and limb darkening, amber when low.
    float md = dot(d, uMoonDir);
    const float MOON_COS = .99989;
    vec3 mx = normalize(cross(uMoonDir, vec3(0., 1., 0.)));
    vec2 mp = vec2(dot(d, mx), dot(d, cross(mx, uMoonDir))) / sqrt(2. * (1. - MOON_COS));
    float disc = smoothstep(MOON_COS, MOON_COS + .00002, md);
    float maria = disc > 0. ? .62 + .38 * smoothstep(.35, .65, fbm(mp * 1.7 + 3.) * .7 + vnoise(mp * 4.1) * .3) : 0.;
    float limb = sqrt(max(1. - dot(mp, mp), 0.));
    vec3 moonCol = mix(vec3(1., .74, .46), vec3(.95, .97, 1.), smoothstep(.04, .2, uMoonDir.y));
    float mclear = (1. - uCloud * .9) * exp(-uFogD * 600.);
    col += moonCol * disc * maria * (.55 + .45 * limb) * .9 * uNight * mclear;
    col += moonCol * vec3(.7, .8, 1.) * (pow(max(md, 0.), 2200.) * .14 + pow(max(md, 0.), 90.) * .022 + pow(max(md, 0.), 6.) * .006) * uNight * mclear;
  }
  // Sun disc.
  float sdd = dot(d, uSunDir);
  col += uSunCol * smoothstep(.99965, .9999, sdd) * 25. * (1. - uCloud * .95);

#ifndef LITE
  // Clouds: a drifting fbm deck, lit by the sun by day and by the city at night.
  if (d.y > -.02) {
    vec2 uv = d.xz / (d.y + .12) * .9 + vec2(uTime * .004, uTime * .0015);
    float n = fbm(uv * 1.3);
    float n2 = fbm(uv * 3.1 + 7.);
    float cov = mix(.76, .2, uCloud) - .07 * uNight;
    float cl = smoothstep(cov, cov + .28, n * .8 + n2 * .3);
    float thick = smoothstep(cov, cov + .6, n);
    cl *= exp(-uFogD * 170.);
    vec3 lit = uSunCol * (.25 + .25 * pow(max(sdd, 0.), 4.)) * (1. - thick * .5) + uAmb * 1.6;
    float moonSide = pow(max(dot(d, uMoonDir), 0.), 5.);
    vec3 under = uGlowCol * (1.1 + 2.2 * exp(-max(d.y, 0.) * 5.)) * (1. + thick * .5) + uAmb * .8 + vec3(.05, .06, .08) * (.12 + moonSide) * (1. - thick * .6) * (1. - uCloud * .7);
    // After sunset, the cloud undersides keep a soft afterglow.
    vec3 cc = mix(lit, mix(lit, under, .8), uNight) + uSunGlow * pow(max(sdd, 0.), 3.) * .4 * (1. - thick)
            + uSunGlow * (.18 + .5 * pow(max(sdd, 0.), 2.)) * (1. - thick * .5) * (1. - uNight * .7);
    cc = mix(cc, skyColor(vec3(d.x, .02, d.z)), (1. - smoothstep(.0, .25, d.y)) * .7);
    col = mix(col, cc, cl * smoothstep(-.02, .08, d.y) * mix(.85, 1., uCloud));
  }
#endif
  // Meet the ground fog at the horizon with the same lamp-lit colour.
  float hz = 1. - smoothstep(0., .06, d.y);
  col = mix(col, horizonColor(d), hz);
  outColor = vec4(encodeTarget(col, gl_FragCoord.xy), 1.);
}`;

  const POST_VS = `#version 300 es
out vec2 vUv;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  vUv = p;
  gl_Position = vec4(p * 2. - 1., 0., 1.);
}`;

  // Dual-Kawase down with a Karis-weighted first level against fireflies.
  const DOWN_FS = `#version 300 es
precision highp float;
uniform sampler2D uSrc;
uniform vec2 uTexel;
uniform float uFirst;
uniform float uOutScale;
in vec2 vUv;
out vec4 o;
// A non-finite HDR texel (NaN, or a half-float overflow) would spread through
// the bloom kernels into a black octagon; drop it at the boundary.
vec3 finite(vec3 c) {
  uvec3 e = floatBitsToUint(c) & 0x7f800000u;
  bvec3 bad = equal(e, uvec3(0x7f800000u));
  return vec3(bad.x ? 0. : c.x, bad.y ? 0. : c.y, bad.z ? 0. : c.z);
}
vec3 decodeTarget(vec3 c) { return uOutScale < .5 ? c * c / uOutScale : c; }
float dither(vec2 p) { return fract(52.9829189 * fract(dot(p, vec2(.06711056, .00583715)))) - .5; }
vec3 encodeTarget(vec3 c, vec2 p) {
  vec3 e = uOutScale < .5 ? sqrt(max(c * uOutScale, vec3(0.))) : c;
  return uOutScale < .5 ? clamp(e + dither(p) / 255., 0., 1.) : e;
}
vec3 tap(vec2 uv) {
  vec3 c = decodeTarget(finite(texture(uSrc, uv).rgb));
  if (uFirst > .5) c = min(c, vec3(60.)) / (1. + dot(c, vec3(.2126, .7152, .0722)) * .25);
  return c;
}
void main() {
  vec2 h = uTexel;
  vec3 s = tap(vUv) * 4. + tap(vUv - h) + tap(vUv + h) + tap(vUv + vec2(h.x, -h.y)) + tap(vUv - vec2(h.x, -h.y));
  o = vec4(encodeTarget(s / 8., gl_FragCoord.xy), 1.);
}`;

  const UP_FS = `#version 300 es
precision highp float;
uniform sampler2D uSrc;
uniform sampler2D uSrc2;
uniform vec2 uTexel;
uniform float uOutScale;
in vec2 vUv;
out vec4 o;
vec3 decodeTarget(vec3 c) { return uOutScale < .5 ? c * c / uOutScale : c; }
float dither(vec2 p) { return fract(52.9829189 * fract(dot(p, vec2(.06711056, .00583715)))) - .5; }
vec3 encodeTarget(vec3 c, vec2 p) {
  vec3 e = uOutScale < .5 ? sqrt(max(c * uOutScale, vec3(0.))) : c;
  return uOutScale < .5 ? clamp(e + dither(p) / 255., 0., 1.) : e;
}
void main() {
  vec2 h = uTexel;
  vec3 s = decodeTarget(texture(uSrc, vUv + vec2(-h.x * 2., 0.)).rgb) + decodeTarget(texture(uSrc, vUv + vec2(-h.x, h.y)).rgb) * 2.
         + decodeTarget(texture(uSrc, vUv + vec2(0., h.y * 2.)).rgb) + decodeTarget(texture(uSrc, vUv + vec2(h.x, h.y)).rgb) * 2.
         + decodeTarget(texture(uSrc, vUv + vec2(h.x * 2., 0.)).rgb) + decodeTarget(texture(uSrc, vUv + vec2(h.x, -h.y)).rgb) * 2.
         + decodeTarget(texture(uSrc, vUv + vec2(0., -h.y * 2.)).rgb) + decodeTarget(texture(uSrc, vUv + vec2(-h.x, -h.y)).rgb) * 2.;
  o = vec4(encodeTarget(s / 12. + decodeTarget(texture(uSrc2, vUv).rgb), gl_FragCoord.xy), 1.);
}`;

  // Composite: bloom, anamorphic streak, exposure, ACES, grade, vignette, grain.
  const COMPOSITE_FS = `#version 300 es
precision highp float;
uniform sampler2D uScene;
uniform sampler2D uBloom;
uniform sampler2D uStreak;
uniform vec2 uStreakTexel;
uniform float uExposure, uBloomK, uStreakK, uInScale, uGrainT, uBloomOn;
uniform vec2 uRes;
in vec2 vUv;
out vec4 o;

vec3 aces(vec3 v) {
  const mat3 i = mat3(.59719, .07600, .02840, .35458, .90834, .13383, .04823, .01566, .83777);
  const mat3 o = mat3(1.60475, -.10208, -.00327, -.53108, 1.10813, -.07276, -.07367, -.00605, 1.07602);
  v = i * v;
  vec3 a = v * (v + .0245786) - .000090537;
  vec3 b = v * (.983729 * v + .4329510) + .238081;
  return pow(clamp(o * (a / b), 0., 1.), vec3(1. / 2.2));
}
float ign(vec2 p) { return fract(52.9829189 * fract(dot(p, vec2(.06711056, .00583715)))); }
// A non-finite HDR texel (NaN, or a half-float overflow) would spread through
// the bloom kernels into a black octagon; drop it at the boundary.
vec3 finite(vec3 c) {
  uvec3 e = floatBitsToUint(c) & 0x7f800000u;
  bvec3 bad = equal(e, uvec3(0x7f800000u));
  return vec3(bad.x ? 0. : c.x, bad.y ? 0. : c.y, bad.z ? 0. : c.z);
}
vec3 decodeTarget(vec3 c) { return uInScale > 2. ? c * c * uInScale : c; }

void main() {
  vec3 c = finite(decodeTarget(texture(uScene, vUv).rgb));
  if (uBloomOn > .5) {
    vec3 b = decodeTarget(texture(uBloom, vUv).rgb);
    vec3 st = vec3(0.);
    for (int i = -7; i <= 7; i++) {
      float w = exp(-float(i * i) / 18.);
      st += decodeTarget(texture(uStreak, vUv + vec2(float(i) * uStreakTexel.x * 2.5, 0.)).rgb) * w;
    }
    st /= 7.5;
    c = c + b * uBloomK + st * uStreakK * vec3(.55, .7, 1.);
  }
  c *= uExposure;
  c = aces(c);
  c = clamp(c, 0., 1.);
  // Grade: cool shadows, warm highlights.
  float l = dot(c, vec3(.2126, .7152, .0722));
  c += vec3(-.012, .0, .02) * (1. - smoothstep(0., .4, l)) + vec3(.02, .008, -.016) * smoothstep(.5, 1., l);
  vec2 q = vUv - .5;
  q.x *= uRes.x / uRes.y;
  c *= mix(1., (1. - smoothstep(.25, 1.25, length(q))), .38);
  float g = ign(gl_FragCoord.xy + uGrainT * 1.618) - .5;
  c += g * (.028 * (1. - l * .6) + 1. / 255.);
  o = vec4(clamp(c, 0., 1.), 1.);
}`;

  // ---------------------------------------------------------- 4. GL plumbing

  const canvas = document.getElementById('gl');
  const SAMPLERS = { uShadow: 0, uRefl: 1, uSrc: 2, uSrc2: 3, uScene: 4, uBloom: 5, uStreak: 6 };
  const reduceMQ = matchMedia('(prefers-reduced-motion: reduce)');

  let gl = null;
  const SOFTWARE_RE = /swiftshader|llvmpipe|software|microsoft basic render driver/i;
  let G = null; // every GL object lives here so context restore can rebuild it
  let glGeneration = 0;
  let city = null;

  function compile(type, src) {
    const s = gl.createShader(type);
    // Software rasterisers get a LITE define that strips the costliest detail.
    gl.shaderSource(s, G.software ? src.replace('\n', '\n#define LITE\n') : src);
    gl.compileShader(s);
    return s;
  }

  function createProgram(name, vs, fs) {
    const p = gl.createProgram();
    const v = compile(gl.VERTEX_SHADER, vs);
    const f = compile(gl.FRAGMENT_SHADER, fs);
    gl.attachShader(p, v);
    gl.attachShader(p, f);
    gl.linkProgram(p);
    return { name, p, v, f, uniforms: null };
  }

  function finishProgram(prog) {
    if (prog.uniforms) return; // a restore mid-boot can finalize twice
    if (!gl.getProgramParameter(prog.p, gl.LINK_STATUS)) {
      const log = gl.getShaderInfoLog(prog.v) + '\n' + gl.getShaderInfoLog(prog.f) + '\n' + gl.getProgramInfoLog(prog.p);
      gl.detachShader(prog.p, prog.v);
      gl.detachShader(prog.p, prog.f);
      gl.deleteShader(prog.v);
      gl.deleteShader(prog.f);
      prog.v = prog.f = null;
      throw new Error(`shader ${prog.name} failed:\n${log}`);
    }
    const list = [];
    const n = gl.getProgramParameter(prog.p, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < n; i++) {
      const info = gl.getActiveUniform(prog.p, i);
      const name = info.name.replace(/\[0\]$/, '');
      list.push({ name, type: info.type, loc: gl.getUniformLocation(prog.p, info.name) });
    }
    prog.uniforms = list;
    prog.cylLoc = gl.getUniformLocation(prog.p, 'uCyl');
    gl.detachShader(prog.p, prog.v);
    gl.detachShader(prog.p, prog.f);
    gl.deleteShader(prog.v);
    gl.deleteShader(prog.f);
    prog.v = prog.f = null;
  }

  function useProgram(prog, U) {
    gl.useProgram(prog.p);
    for (const u of prog.uniforms) {
      if (u.name in SAMPLERS) {
        gl.uniform1i(u.loc, SAMPLERS[u.name]);
        continue;
      }
      const v = U[u.name];
      if (v === undefined) continue;
      switch (u.type) {
        case gl.FLOAT: gl.uniform1f(u.loc, v); break;
        case gl.FLOAT_VEC2: gl.uniform2fv(u.loc, v); break;
        case gl.FLOAT_VEC3: gl.uniform3fv(u.loc, v); break;
        case gl.FLOAT_VEC4: gl.uniform4fv(u.loc, v); break;
        case gl.FLOAT_MAT4: gl.uniformMatrix4fv(u.loc, false, v); break;
        case gl.INT: gl.uniform1i(u.loc, v); break;
      }
    }
  }

  function boxMesh() {
    // Unit box: x,z in [-.5,.5], y in [0,1]. No bottom face.
    const v = [];
    const quad = (a, b, c, d, n) => v.push(...a, ...n, ...b, ...n, ...c, ...n, ...a, ...n, ...c, ...n, ...d, ...n);
    const x0 = -0.5, x1 = 0.5, z0 = -0.5, z1 = 0.5;
    quad([x0, 0, z1], [x1, 0, z1], [x1, 1, z1], [x0, 1, z1], [0, 0, 1]);
    quad([x1, 0, z0], [x0, 0, z0], [x0, 1, z0], [x1, 1, z0], [0, 0, -1]);
    quad([x1, 0, z1], [x1, 0, z0], [x1, 1, z0], [x1, 1, z1], [1, 0, 0]);
    quad([x0, 0, z0], [x0, 0, z1], [x0, 1, z1], [x0, 1, z0], [-1, 0, 0]);
    quad([x0, 1, z1], [x1, 1, z1], [x1, 1, z0], [x0, 1, z0], [0, 1, 0]);
    return new Float32Array(v);
  }

  function cylMesh(sides) {
    const v = [];
    for (let i = 0; i < sides; i++) {
      const a0 = (i / sides) * Math.PI * 2;
      const a1 = ((i + 1) / sides) * Math.PI * 2;
      const c0 = [Math.cos(a0) * 0.5, Math.sin(a0) * 0.5];
      const c1 = [Math.cos(a1) * 0.5, Math.sin(a1) * 0.5];
      const am = (a0 + a1) / 2;
      const n = [Math.cos(am), 0, Math.sin(am)];
      const p = (c, y) => [c[0], y, c[1]];
      v.push(...p(c0, 0), ...n, ...p(c0, 1), ...n, ...p(c1, 1), ...n, ...p(c0, 0), ...n, ...p(c1, 1), ...n, ...p(c1, 0), ...n);
      v.push(0, 1, 0, 0, 1, 0, ...p(c1, 1), 0, 1, 0, ...p(c0, 1), 0, 1, 0);
    }
    return new Float32Array(v);
  }

  function carMesh() {
    // Metres; x forward. Body + cabin, attribute 'part' marks glass.
    const v = [];
    const box = (x0, x1, y0, y1, z0, z1, part) => {
      const q = (a, b, c, d, n) => v.push(...a, ...n, part, ...b, ...n, part, ...c, ...n, part, ...a, ...n, part, ...c, ...n, part, ...d, ...n, part);
      q([x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], [0, 0, 1]);
      q([x1, y0, z0], [x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [0, 0, -1]);
      q([x1, y0, z1], [x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [1, 0, 0]);
      q([x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0], [-1, 0, 0]);
      q([x0, y1, z1], [x1, y1, z1], [x1, y1, z0], [x0, y1, z0], [0, 1, 0]);
    };
    box(-2.25, 2.25, 0.28, 1.0, -0.9, 0.9, 0);
    box(-1.25, 0.95, 1.0, 1.48, -0.8, 0.8, 1);
    return new Float32Array(v);
  }

  function vertexBuffer(data, layout, stride) {
    const b = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, b);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
    for (const [loc, size, offset, divisor] of layout) {
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, size, gl.FLOAT, false, stride * 4, offset * 4);
      gl.vertexAttribDivisor(loc, divisor);
    }
    return b;
  }

  function meshVAO(mesh, meshLayout, meshStride, instances, instLayout, instStride, owned) {
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    const mb = vertexBuffer(mesh, meshLayout, meshStride);
    if (owned) owned.push(mb);
    if (instances) {
      const ib = vertexBuffer(instances, instLayout, instStride);
      if (owned) owned.push(ib);
    }
    gl.bindVertexArray(null);
    return vao;
  }

  const PIECE_LAYOUT = [[2, 4, 0, 1], [3, 4, 4, 1], [4, 4, 8, 1]];
  const CAR_LAYOUT = [[3, 4, 0, 1], [4, 4, 4, 1]];

  function buildCityBuffers() {
    if (G.city) {
      for (const vao of Object.values(G.city.vaos)) gl.deleteVertexArray(vao);
      for (const b of G.city.buffers) gl.deleteBuffer(b);
    }
    const buffers = [];
    const box = boxMesh();
    const cyl = cylMesh(CYL_SIDES);
    const car = carMesh();
    const meshL = [[0, 3, 0, 0], [1, 3, 3, 0]];
    G.city = {
      vaos: {
        boxes: meshVAO(box, meshL, 6, city.boxes, PIECE_LAYOUT, FLOATS_PER_PIECE, buffers),
        cyls: meshVAO(cyl, meshL, 6, city.cyls, PIECE_LAYOUT, FLOATS_PER_PIECE, buffers),
        cars: meshVAO(car, [[0, 3, 0, 0], [1, 3, 3, 0], [2, 1, 6, 0]], 7, city.cars, CAR_LAYOUT, FLOATS_PER_CAR, buffers),
        carLights: meshVAO(new Float32Array(0), [], 0, city.cars, CAR_LAYOUT, FLOATS_PER_CAR, buffers),
        glows: meshVAO(new Float32Array(0), [], 0, city.glows, [[0, 4, 0, 1], [1, 4, 4, 1]], FLOATS_PER_GLOW, buffers),
      },
      buffers,
      boxVerts: box.length / 6,
      carVerts: car.length / 7,
      nBoxes: city.boxes.length / FLOATS_PER_PIECE,
      nCore: city.nCore,
      nCyls: city.cyls.length / FLOATS_PER_PIECE,
      nCylCore: city.nCylCore,
      nCars: city.cars.length / FLOATS_PER_CAR,
      nGlows: city.glows.length / FLOATS_PER_GLOW,
    };
  }

  function texture(w, h, internal, format, type, filter) {
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texImage2D(gl.TEXTURE_2D, 0, internal, w, h, 0, format, type, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return t;
  }

  function requireCompleteFramebuffer(label) {
    const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    if (status !== gl.FRAMEBUFFER_COMPLETE) {
      throw new Error(`${label} framebuffer incomplete (0x${status.toString(16)})`);
    }
  }

  function colorTarget(w, h, depth) {
    const tex = texture(w, h, G.hdr.internal, gl.RGBA, G.hdr.type, gl.LINEAR);
    const fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    let rb = null;
    if (depth) {
      rb = gl.createRenderbuffer();
      gl.bindRenderbuffer(gl.RENDERBUFFER, rb);
      gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, w, h);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, rb);
    }
    try {
      requireCompleteFramebuffer('color');
    } catch (error) {
      if (rb) gl.deleteRenderbuffer(rb);
      gl.deleteFramebuffer(fbo);
      gl.deleteTexture(tex);
      throw error;
    }
    return { tex, fbo, rb, w, h };
  }

  function freeTarget(t) {
    if (!t) return;
    if (t.tex) gl.deleteTexture(t.tex);
    if (t.fbo) gl.deleteFramebuffer(t.fbo);
    if (t.rb) gl.deleteRenderbuffer(t.rb);
    if (t.rbColor) gl.deleteRenderbuffer(t.rbColor);
  }

  function msaaTarget(w, h, samples) {
    const fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    const rbColor = gl.createRenderbuffer();
    gl.bindRenderbuffer(gl.RENDERBUFFER, rbColor);
    gl.renderbufferStorageMultisample(gl.RENDERBUFFER, samples, G.hdr.internal, w, h);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, rbColor);
    const rb = gl.createRenderbuffer();
    gl.bindRenderbuffer(gl.RENDERBUFFER, rb);
    gl.renderbufferStorageMultisample(gl.RENDERBUFFER, samples, gl.DEPTH_COMPONENT24, w, h);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, rb);
    try {
      requireCompleteFramebuffer('multisample');
    } catch (error) {
      gl.deleteRenderbuffer(rb);
      gl.deleteRenderbuffer(rbColor);
      gl.deleteFramebuffer(fbo);
      throw error;
    }
    return { fbo, rb, rbColor, w, h };
  }

  function shadowTarget(size) {
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.DEPTH_COMPONENT24, size, size);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_MODE, gl.COMPARE_REF_TO_TEXTURE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_FUNC, gl.LEQUAL);
    const fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, tex, 0);
    gl.drawBuffers([gl.NONE]);
    gl.readBuffer(gl.NONE);
    try {
      requireCompleteFramebuffer('shadow');
    } catch (error) {
      gl.deleteFramebuffer(fbo);
      gl.deleteTexture(tex);
      throw error;
    }
    return { tex, fbo, w: size, h: size };
  }

  // Quality ladder: measured frame times walk this table with hysteresis.
  const TIERS = [
    { name: 'ultra', scale: 1, msaa: 4, shadow: 2048, refl: 0.5, bloom: 5, cars: 1, rain: 12000, clutter: true },
    { name: 'high', scale: 0.82, msaa: 0, shadow: 2048, refl: 0.5, bloom: 5, cars: 1, rain: 9000, clutter: true },
    { name: 'medium', scale: 0.65, msaa: 0, shadow: 1024, refl: 0.4, bloom: 4, cars: 0.75, rain: 3000, clutter: true },
    { name: 'low', scale: 0.5, msaa: 0, shadow: 0, refl: 0, bloom: 4, cars: 0.5, rain: 1800 },
    { name: 'minimal', scale: 0.36, msaa: 0, shadow: 0, refl: 0, bloom: 3, cars: 0.18, rain: 700, canvas: 0.36 },
  ];

  function clearTargets(targets) {
    for (const k of Object.keys(targets)) {
      if (Array.isArray(targets[k])) targets[k].forEach(freeTarget);
      else freeTarget(targets[k]);
      delete targets[k];
    }
  }

  // Resizing the drawing buffer waits for the GPU process, so the canvas is
  // sized before any program links are queued and only touched on change.
  function sizeCanvas() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const tier = TIERS[state.tier];
    // The canvas keeps a sharper backbuffer than the scene except on the
    // lowest tier, where even the composite pass has to get cheaper.
    const canvasScale = dpr * (tier.canvas || Math.max(state.dynScale, 0.75));
    const w = Math.round(Math.max(1, canvas.clientWidth) * canvasScale);
    const h = Math.round(Math.max(1, canvas.clientHeight) * canvasScale);
    if (canvas.width !== w) canvas.width = w;
    if (canvas.height !== h) canvas.height = h;
  }

  function allocTargets() {
    clearTargets(G.targets);
    const T = G.targets;
    const tier = TIERS[state.tier];
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const cssW = Math.max(1, canvas.clientWidth);
    const cssH = Math.max(1, canvas.clientHeight);
    const s = dpr * state.dynScale;
    const w = Math.max(16, Math.round(cssW * s));
    const h = Math.max(16, Math.round(cssH * s));
    sizeCanvas();
    try {
      const samples = Math.min(tier.msaa, G.maxSamples);
      const useMsaa = samples > 1 && G.hdr.msaaOk;
      T.scene = colorTarget(w, h, !useMsaa);
      if (useMsaa) T.msaa = msaaTarget(w, h, samples);
      if (tier.refl > 0) T.refl = colorTarget(Math.round(w * tier.refl), Math.round(h * tier.refl), true);
      if (tier.shadow > 0) T.shadow = shadowTarget(tier.shadow);
      T.down = [];
      T.up = [];
      let bw = w;
      let bh = h;
      for (let i = 0; i < tier.bloom; i++) {
        bw = Math.max(2, bw >> 1);
        bh = Math.max(2, bh >> 1);
        T.down.push(colorTarget(bw, bh, false));
        T.up.push(colorTarget(bw, bh, false));
      }
      state.renderW = w;
      state.renderH = h;
    } catch (error) {
      clearTargets(T);
      if (gl.isContextLost()) {
        state.contextLost = true;
        return false;
      }
      if (G.hdr.name !== 'RGBA8') {
        G.hdr = { internal: gl.RGBA8, type: gl.UNSIGNED_BYTE, outScale: 0.125, msaaOk: true, name: 'RGBA8' };
        return allocTargets();
      }
      console.error(error);
      showFallback();
      return false;
    }
    return true;
  }

  function initGL() {
    gl = canvas.getContext('webgl2', { antialias: false, alpha: false, depth: false, stencil: false, premultipliedAlpha: false, powerPreference: 'high-performance', preserveDrawingBuffer: false });
    if (!gl) return false;
    glGeneration++;
    G = { targets: {}, city: null };
    const cbf = gl.getExtension('EXT_color_buffer_float');
    const cbhf = gl.getExtension('EXT_color_buffer_half_float');
    G.hdr = cbf || cbhf
      ? { internal: gl.RGBA16F, type: gl.HALF_FLOAT, outScale: 1, msaaOk: !!cbf, name: 'RGBA16F' }
      : { internal: gl.RGBA8, type: gl.UNSIGNED_BYTE, outScale: 0.125, msaaOk: true, name: 'RGBA8' };
    G.maxSamples = gl.getParameter(gl.MAX_SAMPLES) || 0;
    G.parallel = gl.getExtension('KHR_parallel_shader_compile');
    const dbg = gl.getExtension('WEBGL_debug_renderer_info');
    G.renderer = dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
    G.vendor = dbg ? gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR);
    G.software = SOFTWARE_RE.test(G.renderer);
    // Software rasterisers (SwiftShader, llvmpipe) start on the bottom rung
    // and measure themselves before the city is shown for good.
    if (G.software) {
      state.tier = TIERS.length - 1;
      state.dynScale = TIERS[state.tier].scale;
    }
    sizeCanvas();

    G.progs = {
      bld: createProgram('buildings', BLD_VS, BLD_FS),
      depth: createProgram('depth', BLD_VS, DEPTH_FS),
      ground: createProgram('ground', GROUND_VS, GROUND_FS),
      car: createProgram('cars', CAR_VS, CAR_FS),
      carLight: createProgram('car lights', CARLIGHT_VS, GLOW_FS),
      glow: createProgram('glows', GLOW_VS, GLOW_FS),
      particle: createProgram('particles', PARTICLE_VS, GLOW_FS),
      sky: createProgram('sky', SKY_VS, SKY_FS),
      down: createProgram('down', POST_VS, DOWN_FS),
      up: createProgram('up', POST_VS, UP_FS),
      composite: createProgram('composite', POST_VS, COMPOSITE_FS),
    };
    G.ready = false;

    const S = 30000;
    G.groundVAO = meshVAO(new Float32Array([-S, -S, S, S, S, -S, -S, -S, -S, S, S, S]), [[0, 2, 0, 0]], 2, null);
    G.emptyVAO = gl.createVertexArray();
    if (city) buildCityBuffers();
    return true;
  }

  // Calls cb once the GPU process has executed every command queued so far,
  // so a synchronous call (LINK_STATUS, checkFramebufferStatus) made then does
  // not wait behind earlier uploads and clears. getSyncParameter never blocks.
  function afterGpu(cb) {
    const generation = glGeneration;
    const context = gl;
    const fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    gl.flush();
    const poll = () => {
      if (generation !== glGeneration || context.isContextLost()) return;
      if (gl.getSyncParameter(fence, gl.SYNC_STATUS) !== gl.SIGNALED) return setTimeout(poll, 8);
      gl.deleteSync(fence);
      cb();
    };
    setTimeout(poll, 0);
  }

  // Resolves once every program has linked, finalizing one program per task,
  // each only once the driver can answer without blocking.
  function whenProgramsReady(cb) {
    const generation = glGeneration;
    const context = gl;
    const progs = Object.values(G.progs);
    let i = 0;
    const step = () => {
      if (generation !== glGeneration || context.isContextLost()) return;
      if (G.parallel && !gl.getProgramParameter(progs[i].p, G.parallel.COMPLETION_STATUS_KHR)) return setTimeout(step, 16);
      try {
        finishProgram(progs[i++]);
      } catch (e) {
        if (context.isContextLost()) state.contextLost = true;
        else {
          console.error(e);
          showFallback();
        }
        return;
      }
      if (i < progs.length) return G.parallel ? setTimeout(step, 0) : afterGpu(step);
      G.ready = true;
      cb();
    };
    if (G.parallel) setTimeout(step, 0);
    else afterGpu(step);
  }

  // ------------------------------------------------------------ 5. simulation

  const DAY_SECONDS = 150;
  const WEATHER = {
    clear: { cloud: 0.12, rain: 0, snow: 0, fog: 0.00014, wet: 0, cover: 0, fogK: 0.0038 },
    overcast: { cloud: 0.88, rain: 0, snow: 0, fog: 0.0005, wet: 0, cover: 0, fogK: 0.004 },
    rain: { cloud: 1, rain: 1, snow: 0, fog: 0.0017, wet: 1, cover: 0, fogK: 0.0035 },
    fog: { cloud: 0.5, rain: 0, snow: 0, fog: 0.008, wet: 0.4, cover: 0, fogK: 0.024 },
    snow: { cloud: 0.94, rain: 0, snow: 1, fog: 0.0013, wet: 0.15, cover: 1, fogK: 0.004 },
  };
  const NEXT_WEATHER = {
    clear: [['overcast', 0.4], ['fog', 0.2], ['clear', 0.2], ['rain', 0.2]],
    overcast: [['rain', 0.45], ['snow', 0.25], ['clear', 0.3]],
    rain: [['overcast', 0.5], ['fog', 0.25], ['clear', 0.25]],
    fog: [['clear', 0.6], ['overcast', 0.4]],
    snow: [['overcast', 0.6], ['clear', 0.4]],
  };

  // Hour -> occupancy of homes and offices. Each window has a fixed random
  // threshold, so as these fall through the night lights go out one by one.
  const HOME = [[0, 0.34], [2, 0.17], [4, 0.08], [6, 0.18], [7.5, 0.32], [9, 0.1], [16, 0.1], [17.5, 0.3], [19, 0.52], [21, 0.6], [22.5, 0.48], [24, 0.34]];
  const OFFICE = [[0, 0.12], [4, 0.06], [6.5, 0.25], [8.5, 0.85], [17, 0.85], [19, 0.55], [21, 0.32], [23, 0.18], [24, 0.12]];

  // Sun elevation (deg) -> sky. Art-directed rather than physically solved.
  const SKY = [
    [-20, { zen: [0.0011, 0.0032, 0.024], hor: [0.006, 0.01, 0.034], glow: [0, 0, 0] }],
    [-11, { zen: [0.0014, 0.0045, 0.03], hor: [0.009, 0.014, 0.048], glow: [0.006, 0.004, 0.008] }],
    [-6, { zen: [0.004, 0.012, 0.055], hor: [0.07, 0.045, 0.11], glow: [0.2, 0.06, 0.05] }],
    [-4, { zen: [0.006, 0.014, 0.055], hor: [0.16, 0.062, 0.09], glow: [0.55, 0.17, 0.06] }],
    [-1, { zen: [0.018, 0.032, 0.12], hor: [0.43, 0.17, 0.13], glow: [1.25, 0.39, 0.1] }],
    [1, { zen: [0.045, 0.088, 0.24], hor: [0.78, 0.31, 0.11], glow: [1.8, 0.42, 0.06] }],
    [2, { zen: [0.07, 0.13, 0.3], hor: [1.02, 0.42, 0.12], glow: [1.7, 0.46, 0.07] }],
    [8, { zen: [0.09, 0.2, 0.46], hor: [1.05, 0.56, 0.28], glow: [1.25, 0.58, 0.17] }],
    [25, { zen: [0.03, 0.13, 0.5], hor: [0.4, 0.53, 0.72], glow: [0.45, 0.36, 0.26] }],
    [70, { zen: [0.025, 0.12, 0.48], hor: [0.36, 0.5, 0.72], glow: [0.35, 0.3, 0.25] }],
  ];
  const SUN = [[-3, [0, 0, 0]], [0, [1.2, 0.18, 0.025]], [3, [4.2, 1.3, 0.18]], [10, [4.8, 2.45, 0.72]], [25, [4.6, 3.7, 2.95]], [70, [4.9, 4.5, 4.0]]];

  const state = {
    seed: 1,
    hour: 18.4,
    autoTime: true,
    timeScale: 1,
    paused: false,
    pausedBeforeReduced: false,
    reduced: reduceMQ.matches,
    autoTimeBeforeReduced: true,
    weatherBeforeReduced: 'auto',
    timeDragging: false,
    weatherMode: 'auto',
    weather: 'clear',
    weatherTimer: 40,
    W: { ...WEATHER.clear },
    simTime: 0,
    camT: 0,
    camFrozen: false,
    camMode: 'flyover',
    yaw: 0,
    pitch: 0,
    zoom: 1,
    lastInput: -1e9,
    tier: 1,
    dynScale: 1,
    renderW: 1,
    renderH: 1,
    frames: 0,
    fps: 60,
    contextLost: false,
  };

  function setWeatherTarget(name, immediate) {
    state.weather = name;
    state.weatherTimer = 30 + Math.random() * 35;
    // Nothing eases while paused or under reduced motion, so apply it now.
    if (immediate || !animating()) state.W = { ...WEATHER[name] };
    updateCaption(true);
  }

  function stepWeather(dt) {
    if (state.weatherMode === 'auto') {
      state.weatherTimer -= dt;
      if (state.weatherTimer <= 0) setWeatherTarget(pick(Math.random(), NEXT_WEATHER[state.weather]), false);
    }
    const T = WEATHER[state.weather];
    const W = state.W;
    const ease = (k, tau) => {
      W[k] += (T[k] - W[k]) * (1 - Math.exp(-dt / tau));
    };
    ease('cloud', 7);
    ease('rain', T.rain > W.rain ? 5 : 3);
    ease('snow', 5);
    W.fog = Math.exp(mix(Math.log(W.fog), Math.log(T.fog), 1 - Math.exp(-dt / 6)));
    ease('wet', T.wet > W.wet ? 7 : 45);
    ease('cover', T.cover > W.cover ? 22 : 70);
    ease('fogK', 6);
  }

  function sunDirection(hour) {
    // Sunrise 07:00, sunset 19:00. A low midday sun stands about 60 degrees
    // behind-right of the hero camera, so lit facades carry raking shadows
    // across the avenues; the sunset still crosses the hero frame.
    const th = ((hour - 7) / 24) * Math.PI * 2;
    const e = Math.asin(Math.sin(th) * 0.52);
    const phi = (181 - (1.533 * 180 * th) / Math.PI) * (Math.PI / 180);
    return [Math.cos(phi) * Math.cos(e), Math.sin(e), Math.sin(phi) * Math.cos(e)];
  }

  // Camera: a closed Catmull-Rom flyover around the downtown core.
  function cameraKeys() {
    const c = city.downtown;
    const k = (x, y, z, tx, ty, tz) => ({ p: [c.x + x, y, c.z + z], t: [c.x + tx, ty, c.z + tz] });
    const nearestLine = (x, avenueOnly = false) => {
      let best = Infinity;
      let line = 0;
      for (let i = 0; i <= N; i++) {
        if (avenueOnly && !isAvenue(i)) continue;
        const d = Math.abs(lineAt(i) - x);
        if (d < best) { best = d; line = lineAt(i); }
      }
      return line;
    };
    const riverZ = RIVER1 + 70 - c.z;
    const avenueX = nearestLine(c.x - 100, true);
    return {
      loop: [
        k(-340, 140, riverZ + 230, 80, 165, 0),
        k(-80, 120, 900, 20, 150, -60),
        k(520, 190, 760, 0, 140, -40),
        k(900, 330, 120, 0, 90, -80),
        k(620, 430, -800, -60, 40, 60),
        k(-300, 300, -980, 30, 60, 0),
        k(-900, 240, -300, 40, 120, 0),
        k(-980, 190, 500, 0, 130, -20),
      ],
      // A dedicated avenue shot for rain, kept out of the closed flyover.
      rain: { p: [avenueX, 62, c.z + 60], t: [avenueX, 16, c.z - 390] },
    };
  }
  const SEG_SECONDS = 15;
  function catmull(a, b, c, d, t) {
    const t2 = t * t;
    const t3 = t2 * t;
    return a.map((_, i) => 0.5 * (2 * b[i] + (-a[i] + c[i]) * t + (2 * a[i] - 5 * b[i] + 4 * c[i] - d[i]) * t2 + (-a[i] + 3 * b[i] - 3 * c[i] + d[i]) * t3));
  }
  function flyover(t) {
    const keys = state.keys.loop;
    const n = keys.length;
    const u = (((t / SEG_SECONDS) % n) + n) % n;
    const i = Math.floor(u);
    const f = u - i;
    const K = (j) => keys[(j + n) % n];
    return {
      pos: catmull(K(i - 1).p, K(i).p, K(i + 1).p, K(i + 2).p, f),
      target: catmull(K(i - 1).t, K(i).t, K(i + 1).t, K(i + 2).t, f),
    };
  }

  let cameraCollisionStamp = 0;
  function pushCameraOutside(eye) {
    const cells = city && city.footprintCells;
    if (!cells) return;
    const margin = 11;
    for (let pass = 0; pass < 4; pass++) {
      const stamp = ++cameraCollisionStamp;
      let pushed = false;
      const ix0 = Math.floor((eye[0] - margin) / 100);
      const ix1 = Math.floor((eye[0] + margin) / 100);
      const iz0 = Math.floor((eye[2] - margin) / 100);
      const iz1 = Math.floor((eye[2] + margin) / 100);
      for (let ix = ix0; ix <= ix1; ix++) for (let iz = iz0; iz <= iz1; iz++) {
        const nearby = cells.get(ix + ',' + iz);
        if (!nearby) continue;
        for (const f of nearby) {
          if (f.stamp === stamp) continue;
          f.stamp = stamp;
          if (eye[1] >= f.height + margin) continue;
          const x0 = f.x0 - margin, x1 = f.x1 + margin;
          const z0 = f.z0 - margin, z1 = f.z1 + margin;
          if (eye[0] <= x0 || eye[0] >= x1 || eye[2] <= z0 || eye[2] >= z1) continue;
          const exits = [eye[0] - x0, x1 - eye[0], eye[2] - z0, z1 - eye[2]];
          const side = exits.indexOf(Math.min(...exits));
          if (side === 0) eye[0] = x0;
          else if (side === 1) eye[0] = x1;
          else if (side === 2) eye[2] = z0;
          else eye[2] = z1;
          pushed = true;
        }
      }
      if (!pushed) break;
    }
  }

  function cameraPose() {
    const pose = state.camFrozen && state.camMode === 'rain' ? state.keys.rain : flyover(state.camT);
    const pos = pose.p || pose.pos;
    const target = pose.t || pose.target;
    let off = subV(pos, target);
    const horiz = Math.hypot(off[0], off[2]);
    let dist = Math.hypot(horiz, off[1]);
    let el = Math.atan2(off[1], horiz) + state.pitch;
    el = clamp(el, 0.03, 1.35);
    const az = Math.atan2(off[2], off[0]) + state.yaw;
    const aspect = canvas.clientWidth / Math.max(1, canvas.clientHeight);
    dist *= state.zoom * (aspect < 1 ? 0.92 : 1);
    off = [Math.cos(az) * Math.cos(el) * dist, Math.sin(el) * dist, Math.sin(az) * Math.cos(el) * dist];
    const eye = addV(target, off);
    eye[1] = clamp(eye[1], 12, 1800);
    pushCameraOutside(eye);
    return { eye, target };
  }

  // --------------------------------------------------------------- 6. frame

  function frameUniforms(eye, target) {
    const W = state.W;
    const sun = sunDirection(state.hour);
    const elev = (Math.asin(sun[1]) * 180) / Math.PI;
    const skyA = SKY.find((s, i) => i === SKY.length - 1 || SKY[i + 1][0] >= elev) || SKY[0];
    const idx = SKY.indexOf(skyA);
    const skyB = SKY[Math.min(idx + 1, SKY.length - 1)];
    const t = skyB === skyA ? 0 : clamp((elev - skyA[0]) / (skyB[0] - skyA[0]), 0, 1);
    let zen = mixV(skyA[1].zen, skyB[1].zen, t);
    let hor = mixV(skyA[1].hor, skyB[1].hor, t);
    let glow = mixV(skyA[1].glow, skyB[1].glow, t);
    const night = smooth(3, -9, elev);
    const lamp = clamp(smooth(5, -3, elev) + W.cloud * 0.35 * smooth(20, 5, elev) + smooth(.0012, .003, W.fog) * .3, 0, 1);
    // Overcast flattens the sky toward a luminous grey.
    const grey = (v, k) => {
      const l = 0.3 * v[0] + 0.55 * v[1] + 0.15 * v[2];
      return mixV(v, [l * 0.95, l, l * 1.05], k);
    };
    zen = grey(scaleV(zen, mix(1, 0.75, W.cloud)), W.cloud * 0.85);
    hor = grey(hor, W.cloud * 0.7);
    const clearDay = smooth(6, 24, elev) * (1. - W.cloud * .65);
    zen = mixV(zen, [0.008, 0.07, 0.62], clearDay);
    hor = mixV(hor, [0.3, 0.47, 0.8], clearDay);
    glow = scaleV(glow, 1 - 0.6 * W.cloud);
    let sunCol = table(SUN, elev);
    sunCol = scaleV(sunCol, 1 - 0.82 * W.cloud - 0.1 * Math.min(1, W.fog * 300));
    // City glow: sodium light scattered back down by haze and cloud.
    const glowK = night * (0.55 + 0.9 * W.cloud + Math.min(1.2, W.fog * 120));
    const cityGlow = scaleV(mixV([0.042, 0.017, 0.0045], [0.024, 0.015, 0.012], W.cloud), glowK);
    hor = addV(hor, scaleV(cityGlow, 0.25 * (1 - night)));
    const amb = scaleV(addV(addV(addV(scaleV(zen, 0.5), scaleV(hor, 0.18)), scaleV(glow, 0.12 * smooth(25, 4, elev) * smooth(-4, 2, elev))), scaleV([0.012, 0.007, 0.004], night)), mix(0.42, 1, night));
    // Art-directed moon: it rises at 18:30 just right of the hero camera's
    // axis and climbs slowly through the night, so it sits in the frame.
    const mh = (state.hour - 18.5 + 24) % 24;
    const me = ((-3 + 17 * Math.sin((Math.PI * mh) / 11)) * Math.PI) / 180;
    const maz = ((-66 + 1.2 * mh) * Math.PI) / 180;
    const moon = [Math.cos(maz) * Math.cos(me), Math.sin(me), Math.sin(maz) * Math.cos(me)];
    const winVis = mix(0.2, 1, smooth(6, -5, elev));
    const tier = TIERS[state.tier];

    const aspect = canvas.clientWidth / Math.max(1, canvas.clientHeight);
    const hfov = 2 * Math.atan(18 / 35);
    let fovy = 2 * Math.atan(Math.tan(hfov / 2) / aspect);
    fovy = clamp(fovy, (28 * Math.PI) / 180, (50 * Math.PI) / 180);
    const proj = M4.perspective(fovy, aspect, 3, 16000);
    const view = M4.lookAt(eye, target, [0, 1, 0]);
    const viewProj = M4.mul(proj, view);

    return {
      proj,
      view,
      viewProj,
      fovy,
      sun,
      elev,
      U: {
        uViewProj: viewProj,
        uCamPos: eye,
        uTime: state.simTime,
        uSunDir: sun,
        uSunCol: sunCol,
        uMoonDir: moon,
        uZen: zen,
        uHor: hor,
        uSunGlow: glow,
        uAmb: amb,
        uGlowCol: cityGlow,
        uNight: night,
        uCloud: W.cloud,
        uRain: W.rain,
        uWet: W.wet,
        // Clear days carry about half the haze of the night air.
        uFogD: W.fog * mix(0.5, 1, Math.max(night, smooth(0.0005, 0.002, W.fog))),
        uFogK: W.fogK,
        uSnow: W.snow,
        uSnowCover: W.cover,
        uOcc: table(HOME, state.hour),
        uOffice: table(OFFICE, state.hour),
        uWinVis: winVis,
        uLamp: lamp,
        uOutScale: G.hdr.outScale,
        uMirror: 0,
        uRes: [state.renderW, state.renderH],
        uCityCenter: [city.downtown.x, city.downtown.z],
        uCity: [P, HALF, RIVER0, RIVER1],
        uPark: city.park,
        uProjY: proj[5],
        uEnergyFloor: 0.18,
        uHeadOn: mix(0.25, 1, Math.max(lamp, W.rain, Math.min(1, W.fog * 400))),
        uShadowOn: 0,
        uShadowTexel: 1 / 2048,
        uReflOn: 0,
        uCount: tier.rain,
        uExposure: mix(1.1, 1.2, night) * mix(1, 1.18, W.cloud * (1 - night)),
        uBloomK: mix(0.05, 0.14, night) + Math.min(0.12, W.fog * 30) + W.rain * 0.03,
        uStreakK: mix(0.01, 0.05, night),
      },
    };
  }

  function shadowMatrix(sun, focus) {
    const R = 1150;
    const up = Math.abs(sun[1]) > 0.98 ? [0, 0, 1] : [0, 1, 0];
    const eye = addV(focus, scaleV(sun, 3000));
    const view = M4.lookAt(eye, focus, up);
    return M4.mul(M4.ortho(-R, R, -R, R, 100, 6000), view);
  }

  function drawWorld(U, mirror, withGround, withParticles) {
    const C = G.city;
    const tier = TIERS[state.tier];
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.depthMask(true);
    gl.disable(gl.BLEND);
    gl.enable(gl.CULL_FACE);
    gl.frontFace(mirror ? gl.CW : gl.CCW);

    useProgram(G.progs.bld, U);
    gl.bindVertexArray(C.vaos.boxes);
    gl.drawArraysInstanced(gl.TRIANGLES, 0, 30, tier.clutter ? C.nBoxes : C.nCore);
    gl.uniform1f(G.progs.bld.cylLoc, 1);
    gl.bindVertexArray(C.vaos.cyls);
    gl.drawArraysInstanced(gl.TRIANGLES, 0, CYL_SIDES * 9, tier.clutter ? C.nCyls : C.nCylCore);
    gl.uniform1f(G.progs.bld.cylLoc, 0);

    const nCars = Math.floor(C.nCars * tier.cars);
    useProgram(G.progs.car, U);
    gl.bindVertexArray(C.vaos.cars);
    gl.drawArraysInstanced(gl.TRIANGLES, 0, C.carVerts, nCars);

    gl.disable(gl.CULL_FACE);
    if (withGround) {
      useProgram(G.progs.ground, U);
      gl.bindVertexArray(G.groundVAO);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
    }
    useProgram(G.progs.sky, U);
    gl.bindVertexArray(G.emptyVAO);
    gl.depthMask(false);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    // Emissive passes: additive, depth-tested, no depth writes.
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE);
    useProgram(G.progs.glow, U);
    gl.bindVertexArray(C.vaos.glows);
    gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, C.nGlows);
    useProgram(G.progs.carLight, U);
    gl.bindVertexArray(C.vaos.carLights);
    gl.drawArraysInstanced(gl.TRIANGLES, 0, 24, nCars);
    if (withParticles && (U.uRain > 0.01 || U.uSnow > 0.01)) {
      useProgram(G.progs.particle, { ...U, uSnowMode: U.uSnow > U.uRain ? 1 : 0 });
      gl.bindVertexArray(G.emptyVAO);
      gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, tier.rain);
    }
    gl.disable(gl.BLEND);
    gl.depthMask(true);
    gl.bindVertexArray(null);
  }

  function fullscreen(prog, U, target) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, target ? target.fbo : null);
    gl.viewport(0, 0, target ? target.w : canvas.width, target ? target.h : canvas.height);
    useProgram(prog, U);
    gl.bindVertexArray(G.emptyVAO);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  function bindTex(unit, tex) {
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, tex);
  }

  function render() {
    if (!G || state.contextLost || !G.targets || !G.targets.scene) return false;
    const T = G.targets;
    const tier = TIERS[state.tier];
    const { eye, target } = cameraPose();
    const F = frameUniforms(eye, target);
    const U = F.U;
    // Unbind everything that might alias a render target this frame.
    for (let i = 0; i < 7; i++) bindTex(i, null);

    // 1. Sun shadows (only while the sun is up).
    if (T.shadow && F.sun[1] > -0.02) {
      const focus = [target[0] * 0.7 + city.downtown.x * 0.3, 0, target[2] * 0.7 + city.downtown.z * 0.3];
      const sm = shadowMatrix(F.sun, focus);
      gl.bindFramebuffer(gl.FRAMEBUFFER, T.shadow.fbo);
      gl.viewport(0, 0, T.shadow.w, T.shadow.h);
      gl.clear(gl.DEPTH_BUFFER_BIT);
      gl.enable(gl.DEPTH_TEST);
      gl.depthMask(true);
      gl.disable(gl.BLEND);
      gl.disable(gl.CULL_FACE);
      gl.enable(gl.POLYGON_OFFSET_FILL);
      gl.polygonOffset(2, 4);
      useProgram(G.progs.depth, { ...U, uViewProj: sm });
      gl.bindVertexArray(G.city.vaos.boxes);
      gl.drawArraysInstanced(gl.TRIANGLES, 0, 30, G.city.nBoxes);
      gl.bindVertexArray(G.city.vaos.cyls);
      gl.drawArraysInstanced(gl.TRIANGLES, 0, CYL_SIDES * 9, G.city.nCyls);
      gl.disable(gl.POLYGON_OFFSET_FILL);
      U.uShadowMat = sm;
      U.uShadowOn = 1;
      U.uShadowTexel = 1 / T.shadow.w;
    }
    if (T.shadow) bindTex(SAMPLERS.uShadow, T.shadow.tex);
    else bindTex(SAMPLERS.uShadow, G.dummyShadow);

    // 2. Planar reflection for wet streets and the river.
    if (T.refl) {
      const mEye = [eye[0], -eye[1], eye[2]];
      const mVP = M4.mul(F.viewProj, M4.mirrorY);
      const RU = { ...U, uViewProj: mVP, uCamPos: mEye, uMirror: 1, uRes: [T.refl.w, T.refl.h], uInvViewProj: M4.invert(mVP) };
      gl.bindFramebuffer(gl.FRAMEBUFFER, T.refl.fbo);
      gl.viewport(0, 0, T.refl.w, T.refl.h);
      gl.clearColor(0, 0, 0, 1);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      drawWorld(RU, true, false, false);
      U.uReflOn = 1;
    }

    // 3. Main HDR pass.
    const main = T.msaa || T.scene;
    gl.bindFramebuffer(gl.FRAMEBUFFER, main.fbo);
    gl.viewport(0, 0, main.w, main.h);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    if (T.refl) bindTex(SAMPLERS.uRefl, T.refl.tex);
    U.uInvViewProj = M4.invert(F.viewProj);
    drawWorld(U, false, true, true);
    bindTex(SAMPLERS.uRefl, null);
    if (T.msaa) {
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, T.msaa.fbo);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, T.scene.fbo);
      gl.blitFramebuffer(0, 0, T.msaa.w, T.msaa.h, 0, 0, T.scene.w, T.scene.h, gl.COLOR_BUFFER_BIT, gl.NEAREST);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
    }

    // 4. Bloom: dual-Kawase down and up.
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.BLEND);
    let src = T.scene;
    T.down.forEach((dst, i) => {
      bindTex(SAMPLERS.uSrc, src.tex);
      fullscreen(G.progs.down, { uTexel: [0.5 / src.w, 0.5 / src.h], uFirst: i === 0 ? 1 : 0, uOutScale: G.hdr.outScale }, dst);
      bindTex(SAMPLERS.uSrc, null);
      src = dst;
    });
    for (let i = T.down.length - 2; i >= 0; i--) {
      const lower = i === T.down.length - 2 ? T.down[i + 1] : T.up[i + 1];
      bindTex(SAMPLERS.uSrc, lower.tex);
      bindTex(SAMPLERS.uSrc2, T.down[i].tex);
      fullscreen(G.progs.up, { uTexel: [0.5 / lower.w, 0.5 / lower.h], uOutScale: G.hdr.outScale }, T.up[i]);
      bindTex(SAMPLERS.uSrc, null);
      bindTex(SAMPLERS.uSrc2, null);
    }

    // 5. Composite to the canvas.
    bindTex(SAMPLERS.uScene, T.scene.tex);
    bindTex(SAMPLERS.uBloom, T.up[0].tex);
    const streak = T.down[Math.min(2, T.down.length - 1)];
    bindTex(SAMPLERS.uStreak, streak.tex);
    fullscreen(G.progs.composite, {
      uExposure: U.uExposure,
      uBloomK: U.uBloomK,
      uStreakK: U.uStreakK,
      uStreakTexel: [1 / streak.w, 1 / streak.h],
      uInScale: 1 / G.hdr.outScale,
      uGrainT: state.frames % 64,
      uBloomOn: 1,
      uRes: [canvas.width, canvas.height],
    }, null);
    state.frames++;
    return true;
  }

  // Frame pacing and the quality ladder. A brief half-resolution probe
  // separates a real GPU bottleneck from a refresh-rate cap.
  const pacer = {
    samples: [], windowStart: 0, lastChange: 0, probe: null, capProbe: null,
    failedTier: -1, failedScale: -1, failures: 0, lockUntil: 0,
    capChecked: false, capped: false,
  };
  function tierForScale(scale) {
    for (let i = 0; i < TIERS.length - 1; i++) if (scale > TIERS[i + 1].scale) return i;
    return TIERS.length - 1;
  }
  function setRenderScale(scale) {
    state.dynScale = clamp(scale, TIERS[TIERS.length - 1].scale, 1);
    state.tier = tierForScale(state.dynScale);
  }
  function adaptQuality(dt, now) {
    // Software rendering is offered as an explicit opt-in and starts at the
    // minimal rung. Keep it there: promoting on rAF timestamps is misleading
    // when SwiftShader has occasional very expensive frames, and rebuilding
    // the shadow map/targets can freeze the page for seconds.
    if (G.software) {
      state.fps = 1000 / dt;
      return true;
    }
    if (!pacer.samples.length) pacer.windowStart = now;
    pacer.samples.push(dt);
    const capProbeReady = pacer.capProbe && now >= pacer.capProbe.until && pacer.samples.length >= 12;
    if (pacer.samples.length < 40 && (now - pacer.windowStart < 1000 || pacer.samples.length < 3) && !capProbeReady) return true;
    const sorted = pacer.samples.slice().sort((a, b) => a - b);
    const med = sorted[sorted.length >> 1];
    pacer.samples.length = 0;
    state.fps = 1000 / med;

    if (pacer.capProbe && now >= pacer.capProbe.until) {
      const before = pacer.capProbe;
      pacer.capProbe = null;
      pacer.capChecked = true;
      if (Math.abs(med - before.median) < Math.max(2.5, before.median * .08)) {
        setRenderScale(before.baseScale);
        pacer.capped = true;
        pacer.lastChange = now;
        return allocTargets();
      }
      // The renderer responded to the probe. Keep the lower scale and
      // continue down only if the median still exceeds the 21 ms budget.
      pacer.lastChange = now - 1500;
    }
    if (pacer.capProbe) return true;

    if (pacer.probe && now <= pacer.probe.until && med > 21) {
      const failed = pacer.probe;
      pacer.failures++;
      pacer.failedTier = failed.tier;
      pacer.failedScale = failed.scale;
      pacer.lockUntil = now + Math.min(160000, 20000 * 2 ** Math.min(pacer.failures - 1, 3));
      setRenderScale(failed.baseScale);
      pacer.probe = null;
      pacer.lastChange = now;
      return allocTargets();
    }
    if (pacer.probe && now > pacer.probe.until) pacer.probe = null;
    if (pacer.capped || now - pacer.lastChange < 1500) return true;

    const minScale = TIERS[TIERS.length - 1].scale;
    if (med > 21 && state.dynScale > minScale) {
      if (!pacer.capChecked && !pacer.capProbe) {
        const baseScale = state.dynScale;
        const probeScale = baseScale > .5 ? .5 : minScale;
        pacer.capProbe = { baseScale, median: med, scale: probeScale, until: now + 650 };
        setRenderScale(probeScale);
        pacer.lastChange = now;
        return allocTargets();
      }
      setRenderScale(Math.max(minScale, state.dynScale * .9));
      pacer.probe = null;
      pacer.lastChange = now;
      return allocTargets();
    } else if (med < 17.6 && now - pacer.lastChange > 8000) {
      const baseScale = state.dynScale;
      const scale = Math.min(1, baseScale / .9);
      if (scale === baseScale) return true;
      const tier = tierForScale(scale);

      const repeatsFailure = tier === pacer.failedTier && scale >= pacer.failedScale;
      if (repeatsFailure && now < pacer.lockUntil) return true;
      setRenderScale(scale);
      pacer.probe = { baseScale, tier, scale, until: now + 6500 };
      pacer.lastChange = now;
      return allocTargets();
    }
    return true;
  }

  let rafId = 0;
  let bootPart = null;
  let lastT = 0;

  const animating = () => !state.paused && !state.reduced && !state.contextLost;

  function tick(now) {
    rafId = 0;
    if (!G || !G.ready || !G.city || !G.targets.scene || state.contextLost) return;
    const dt = lastT ? Math.min(0.1, (now - lastT) / 1000) : 0.016;
    if (state.stillShown) return;
    if (lastT && animating() && G.software && !measureSoftware(now - lastT, now)) return;
    if (lastT && animating() && !adaptQuality(now - lastT, now)) {
      lastT = 0;
      return;
    }
    if (state.contextLost || !G.targets.scene) {
      lastT = 0;
      return;
    }
    lastT = now;
    if (animating()) {
      state.simTime += dt;
      if (!state.camFrozen) state.camT += dt;
      if (state.autoTime) state.hour = (state.hour + (dt * 24 * state.timeScale) / DAY_SECONDS) % 24;
      stepWeather(dt * Math.max(1, state.timeScale * 0.5));
      const idle = performance.now() - state.lastInput;
      if (idle > 5000) {
        const k = 1 - Math.exp(-dt / 2.2);
        state.yaw *= 1 - k;
        state.pitch *= 1 - k;
        state.zoom += (1 - state.zoom) * k;
      }
    }
    if (!render()) {
      lastT = 0;
      return;
    }
    if (state.frames === 1) document.documentElement.dataset.ready = '1';
    updateCaption(false);
    if (animating()) rafId = requestAnimationFrame(tick);
    else lastT = 0;
  }

  // Draw one frame on demand (paused, reduced motion, input).
  function requestFrame() {
    if (rafId || !G || !G.ready || !G.city || !G.targets.scene || state.contextLost) return;
    rafId = requestAnimationFrame(tick);
  }
  function startLoop() {
    if (!rafId && G && G.ready && G.city && G.targets.scene && !state.contextLost) rafId = requestAnimationFrame(tick);
  }

  // -------------------------------------------------- 7. UI, input, boot

  const $ = (id) => document.getElementById(id);
  const ui = {
    canvas: $('gl'),
    time: $('time'),
    timeOut: $('time-out'),
    auto: $('auto'),
    pause: $('pause'),
    pauseIcon: $('pause-icon'),
    newCity: $('newcity'),
    seedOut: $('seed-out'),
    toggle: $('toggle'),
    panel: $('panel'),
    mSeed: $('m-seed'),
    mTime: $('m-time'),
    mWx: $('m-wx'),
    announce: $('announce'),
    sceneDescription: $('scene-description'),
    runLive: $('run-live'),
  };
  const fmtHour = (h) => {
    const m = Math.floor((((h % 24) + 24) % 24) * 60);
    return String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');
  };
  let lastCaption = 0;
  function updateCaption(force) {
    const now = performance.now();
    if (!force && now - lastCaption < 250) return;
    lastCaption = now;
    const t = fmtHour(state.hour);
    ui.mTime.textContent = t;
    ui.timeOut.textContent = t;
    if (!state.timeDragging) {
      ui.time.value = state.hour.toFixed(2);
      ui.time.setAttribute('aria-valuetext', t);
    }
    const wx = state.weatherMode === 'auto' ? state.weather : state.weatherMode;
    ui.mWx.textContent = wx;
    ui.mSeed.textContent = 'seed ' + state.seed;
    ui.seedOut.textContent = state.seed;
    ui.sceneDescription.textContent = `A generated metropolis with a faceted glass landmark, varied towers, a river in the foreground, and moving avenue traffic. Seed ${state.seed}; ${t}; ${wx}. Drag or use arrow keys to orbit. Scroll or pinch, or use plus and minus, to zoom. The controls set time and weather or generate another city.`;
  }

  function setSeed(seed) {
    state.seed = seed >>> 0 || 1;
    updateCaption(true);
    ui.canvas.setAttribute('aria-busy', 'true');
    ui.announce.textContent = 'Generating city for seed ' + state.seed + '.';
    return new Promise((resolve) => buildCity(state.seed, (c) => {
      city = c;
      state.keys = cameraKeys();
      if (G && gl && !state.contextLost) buildCityBuffers();
      ui.canvas.removeAttribute('aria-busy');
      ui.announce.textContent = 'City seed ' + state.seed + ' is ready.';
      requestFrame();
      resolve();
    })).then(() => {
      try {
        history.replaceState(null, '', '#seed=' + state.seed);
      } catch (e) {
        /* sandboxed documents may refuse history writes; the seed stays on screen */
      }
    });
  }

  function paintPauseControl() {
    ui.pause.disabled = state.reduced;
    ui.pause.setAttribute('aria-label', state.reduced ? 'Motion paused by reduced motion preference' : state.paused ? 'Play motion' : 'Pause motion');
    ui.pauseIcon.innerHTML = state.paused
      ? '<path d="M5 3.2v9.6a.6.6 0 0 0 .9.5l7.6-4.8a.6.6 0 0 0 0-1L5.9 2.7a.6.6 0 0 0-.9.5z"/>'
      : '<rect x="4" y="3" width="2.6" height="10" rx="1"/><rect x="9.4" y="3" width="2.6" height="10" rx="1"/>';
  }

  function setPaused(p) {
    if (state.reduced) return;
    state.paused = p;
    paintPauseControl();
    if (animating()) startLoop();
    else requestFrame();
  }

  function setAuto(a) {
    if (state.reduced && a) return;
    state.autoTime = a;
    ui.auto.setAttribute('aria-pressed', String(a));
    requestFrame();
  }

  function setTime(h) {
    state.hour = ((h % 24) + 24) % 24;
    setAuto(false);
    updateCaption(true);
    requestFrame();
  }

  function setWeatherMode(mode, immediate) {
    if (state.reduced && mode === 'auto') return;
    state.weatherMode = mode;
    const radio = document.querySelector(`input[name="wx"][value="${mode}"]`);
    if (radio) radio.checked = true;
    if (mode !== 'auto') setWeatherTarget(mode, immediate);
    else updateCaption(true);
    ui.announce.textContent = 'Weather: ' + mode;
    requestFrame();
  }

  function setPanelOpen(open) {
    ui.panel.dataset.open = String(open);
    ui.toggle.setAttribute('aria-expanded', String(open));
    ui.toggle.setAttribute('aria-label', open ? 'Hide controls' : 'Show controls');
    if (!open) closeKeys();
  }

  const keysBtn = $('keys-btn');
  const keysPop = $('keys');
  function closeKeys() {
    keysPop.hidden = true;
    keysBtn.setAttribute('aria-expanded', 'false');
  }

  function wireUI() {
    keysBtn.addEventListener('click', () => {
      const open = keysPop.hidden;
      keysPop.hidden = !open;
      keysBtn.setAttribute('aria-expanded', String(open));
    });
    ui.time.addEventListener('pointerdown', () => { state.timeDragging = true; });
    const releaseTimeDrag = () => {
      state.timeDragging = false;
      ui.time.value = state.hour.toFixed(2);
    };
    ui.time.addEventListener('pointerup', releaseTimeDrag);
    ui.time.addEventListener('pointercancel', releaseTimeDrag);
    ui.time.addEventListener('lostpointercapture', releaseTimeDrag);
    ui.time.addEventListener('input', () => {
      setTime(parseFloat(ui.time.value));
      ui.time.setAttribute('aria-valuetext', fmtHour(state.hour));
    });
    ui.auto.addEventListener('click', () => setAuto(!state.autoTime));
    ui.pause.addEventListener('click', () => setPaused(!state.paused));
    ui.newCity.addEventListener('click', () => {
      setSeed(Math.floor(Math.random() * 99999) + 1);
    });
    ui.runLive.addEventListener('click', runLiveAnyway);
    ui.toggle.addEventListener('click', () => setPanelOpen(ui.panel.dataset.open !== 'true'));
    document.querySelectorAll('input[name="wx"]').forEach((r) => r.addEventListener('change', () => setWeatherMode(r.value, false)));

    window.addEventListener('keydown', (e) => {
      if (document.documentElement.dataset.fallback === '1' || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === 'Escape' && !keysPop.hidden) {
        closeKeys();
        keysBtn.focus();
        return;
      }
      if (e.target !== canvas) return;
      const k = e.key.toLowerCase();
      if (k === ' ' ) { e.preventDefault(); setPaused(!state.paused); }
      else if (k === '[') setTime(state.hour - 0.5);
      else if (k === ']') setTime(state.hour + 0.5);
      else if (k === 't') setAuto(!state.autoTime);
      else if (k === 'w') {
        const order = ['auto', 'clear', 'rain', 'fog', 'snow'];
        setWeatherMode(order[(order.indexOf(state.weatherMode) + 1) % order.length], false);
      } else if (k === 'n') ui.newCity.click();
      else if (k === 'h') setPanelOpen(ui.panel.dataset.open !== 'true');
      else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'ArrowUp' || e.key === 'ArrowDown') {
        e.preventDefault();
        if (e.key === 'ArrowLeft') state.yaw -= .08;
        if (e.key === 'ArrowRight') state.yaw += .08;
        if (e.key === 'ArrowUp') state.pitch = clamp(state.pitch + .06, -.9, .9);
        if (e.key === 'ArrowDown') state.pitch = clamp(state.pitch - .06, -.9, .9);
        touchInput();
      } else if (e.key === '+' || e.key === '=') {
        state.zoom = clamp(state.zoom / 1.12, .35, 2.2);
        touchInput();
      } else if (e.key === '-' || e.key === '_') {
        state.zoom = clamp(state.zoom * 1.12, .35, 2.2);
        touchInput();
      }
    });

    // Orbit and zoom on top of the flyover; idles back after a few seconds.
    const pointers = new Map();
    let pinch0 = 0;
    const touchInput = () => {
      state.lastInput = performance.now();
      requestFrame();
    };
    canvas.addEventListener('pointerdown', (e) => {
      canvas.setPointerCapture(e.pointerId);
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pointers.size === 2) {
        const [a, b] = [...pointers.values()];
        pinch0 = Math.hypot(a.x - b.x, a.y - b.y);
      }
      touchInput();
    });
    canvas.addEventListener('pointermove', (e) => {
      const p = pointers.get(e.pointerId);
      if (!p) return;
      if (pointers.size === 1) {
        state.yaw += (e.clientX - p.x) * 0.005;
        state.pitch = clamp(state.pitch + (e.clientY - p.y) * 0.004, -0.9, 0.9);
      }
      p.x = e.clientX;
      p.y = e.clientY;
      if (pointers.size === 2) {
        const [a, b] = [...pointers.values()];
        const d = Math.hypot(a.x - b.x, a.y - b.y);
        if (pinch0 > 0) state.zoom = clamp(state.zoom * (pinch0 / d), 0.35, 2.2);
        pinch0 = d;
      }
      touchInput();
    });
    const up = (e) => {
      pointers.delete(e.pointerId);
      pinch0 = 0;
    };
    canvas.addEventListener('pointerup', up);
    canvas.addEventListener('pointercancel', up);
    canvas.addEventListener('lostpointercapture', up);
    canvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      state.zoom = clamp(state.zoom * Math.exp(e.deltaY * 0.001), 0.35, 2.2);
      touchInput();
    }, { passive: false });

    let resizeTimer = 0;
    window.addEventListener('resize', () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        if (G && !state.contextLost) {
          allocTargets();
          requestFrame();
        }
      }, 120);
    });
    reduceMQ.addEventListener('change', () => {
      state.reduced = reduceMQ.matches;
      applyReduced();
    });
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && animating()) {
        lastT = 0;
        startLoop();
      }
    });

    canvas.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
      state.contextLost = true;
      if (rafId) cancelAnimationFrame(rafId);
      rafId = 0;
    });
    canvas.addEventListener('webglcontextrestored', () => {
      state.contextLost = false;
      if (!initGL()) return;
      makeDummyShadow();
      afterGpu(() => {
        if (!allocTargets()) return;
        whenProgramsReady(() => {
          if (!state.booted && bootPart) {
            bootPart('programs');
            bootPart('targets');
          } else if (state.reduced) {
            state.hour = 20.6;
            applyReduced();
          } else if (animating()) startLoop();
          else requestFrame();
        });
      });
    });
    window.addEventListener('hashchange', () => {
      const m = /(?:^|[&#])seed=(\d+)/.exec(location.hash);
      if (m && document.documentElement.dataset.fallback !== '1') setSeed(parseInt(m[1], 10));
    });
  }

  function applyReduced() {
    if (state.reduced) {
      if (!state.reducedApplied) {
        state.pausedBeforeReduced = state.paused;
        state.autoTimeBeforeReduced = state.autoTime;
        state.weatherBeforeReduced = state.weatherMode;
        state.reducedApplied = true;
      }
      state.paused = true;
      state.autoTime = false;
      state.camFrozen = true;
      state.camT = 0;
      ui.auto.disabled = true;
      ui.auto.setAttribute('aria-pressed', 'false');
      const autoWeather = document.querySelector('input[name="wx"][value="auto"]');
      if (autoWeather) autoWeather.disabled = true;
      state.weatherMode = state.weatherMode === 'auto' ? 'clear' : state.weatherMode;
      if (state.weatherMode !== 'auto') {
        const radio = document.querySelector(`input[name="wx"][value="${state.weatherMode}"]`);
        if (radio) radio.checked = true;
        setWeatherTarget(state.weatherMode, true);
      }
      paintPauseControl();
      updateCaption(true);
      requestFrame();
    } else {
      state.reducedApplied = false;
      ui.auto.disabled = false;
      const autoWeather = document.querySelector('input[name="wx"][value="auto"]');
      if (autoWeather) autoWeather.disabled = false;
      state.paused = state.pausedBeforeReduced;
      state.autoTime = state.autoTimeBeforeReduced;
      state.weatherMode = state.weatherBeforeReduced;
      ui.auto.setAttribute('aria-pressed', String(state.autoTime));
      const radio = document.querySelector(`input[name="wx"][value="${state.weatherMode}"]`);
      if (radio) radio.checked = true;
      state.camFrozen = false;
      paintPauseControl();
      updateCaption(true);
      if (animating()) startLoop();
      else requestFrame();
    }
  }

  function makeDummyShadow() {
    G.dummyShadow = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, G.dummyShadow);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.DEPTH_COMPONENT24, 1, 1);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_MODE, gl.COMPARE_REF_TO_TEXTURE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  }

  function showFallback(reason) {
    const active = document.activeElement;
    const focusInside = canvas.contains(active) || ui.panel.contains(active);
    state.softwareFallback = reason === 'software';
    state.stillShown = true;
    if (rafId) cancelAnimationFrame(rafId);
    rafId = 0;
    ui.runLive.hidden = !state.softwareFallback;
    ui.runLive.disabled = false;
    ui.runLive.textContent = 'Run live anyway';
    if (reason === 'software') {
      $('fallback').querySelector('figcaption').textContent =
        `Your browser draws WebGL in software and the live city ran at ${Math.round(state.softwareProbe.medianFps)} fps here. This still is from the live renderer.`;
    }
    // The caption describes the still, not a live state.
    ui.mSeed.textContent = 'seed ' + state.seed;
    ui.mTime.textContent = '22:00';
    ui.mWx.textContent = 'clear';
    ui.sceneDescription.textContent = `A still of the generated city at night. Seed ${state.seed}; 22:00; clear weather. This image is not interactive.`;
    const image = $('fallback').querySelector('img');
    const source = $('fallback').querySelector('source');
    if (source?.dataset.srcset && !source.srcset) source.srcset = source.dataset.srcset;
    if (!image.getAttribute('src')) image.setAttribute('src', image.dataset.src);
    $('fallback').hidden = false;
    if (focusInside && state.softwareFallback) ui.runLive.focus();
    canvas.hidden = true;
    ui.panel.hidden = true;
    ui.announce.textContent = state.softwareFallback
      ? `Switched to a still image: this browser draws WebGL in software at ${Math.round(state.softwareProbe.medianFps)} fps. Run live anyway is available.`
      : 'Switched to a still image: this browser cannot run the live city.';
    document.documentElement.dataset.fallback = '1';
    document.documentElement.dataset.ready = '1';
  }

  // The software renderer already runs behind the still; opting in shows it.
  function runLiveAnyway() {
    if (!state.softwareFallback) return false;
    state.softwareFallback = false;
    state.stillShown = false;
    state.softwarePath = 'live-opt-in';
    canvas.hidden = false;
    ui.panel.hidden = false;
    ui.runLive.hidden = true;
    $('fallback').hidden = true;
    delete document.documentElement.dataset.fallback;
    updateCaption(true);
    if (animating()) startLoop();
    else requestFrame();
    return true;
  }

  // Software rasterisers run live on the minimal rung for two seconds; below
  // 20 fps the page settles on the still instead.
  function measureSoftware(dt, now) {
    const m = state.softwareMeasure;
    if (!m) return true;
    if (!m.start) m.start = now;
    m.dts.push(dt);
    if (now - m.start < 2000 || m.dts.length < 4) return true;
    const fps = m.dts.map((x) => 1000 / x).sort((a, b) => a - b);
    state.softwareMeasure = null;
    state.softwareProbe = { medianFps: fps[fps.length >> 1], p5Fps: fps[Math.floor(fps.length * 0.05)], seconds: (now - m.start) / 1000, frames: fps.length };
    if (state.softwareProbe.medianFps >= 20) {
      state.softwarePath = 'live';
      return true;
    }
    state.softwarePath = 'still';
    showFallback('software');
    return false;
  }

  // Test hook used by the proof harness and handy from the console.
  window.__city = {
    setTime,
    setWeather(name, immediate = true) {
      setWeatherMode(name, immediate);
    },
    setSeed,
    runLiveAnyway,
    setTier(name) {
      const tier = TIERS.findIndex((candidate) => candidate.name === name);
      if (tier < 0) throw new Error(`unknown quality tier: ${name}`);
      state.tier = tier;
      state.dynScale = TIERS[tier].scale;
      if (G && !state.contextLost) {
        allocTargets();
        requestFrame();
      }
    },
    setPaused,
    setAuto,
    setTimeScale(x) {
      state.timeScale = x;
    },
    freezeCamera(on, t = 0, mode = 'flyover') {
      state.camFrozen = !!on;
      state.camMode = on ? mode : 'flyover';
      if (on) {
        state.camT = t;
        state.yaw = state.pitch = 0;
        state.zoom = 1;
      }
      requestFrame();
    },
    stats() {
      return {
        frames: state.frames,
        tier: state.tier,
        tierName: TIERS[state.tier].name,
        dynScale: state.dynScale,
        rafCapped: pacer.capped,
        capChecked: pacer.capChecked,
        fps: Math.round(state.fps),
        paused: state.paused,
        reduced: state.reduced,
        autoTime: state.autoTime,
        contextLost: state.contextLost,
        seed: state.seed,
        yaw: state.yaw,
        pitch: state.pitch,
        zoom: state.zoom,
        renderer: G && G.renderer,
        vendor: G && G.vendor,
        hdr: G && G.hdr.name,
        cars: city && city.counts.cars,
        buildings: city && city.counts.buildings,
        pieces: city && city.counts.pieces,
        windows: city && city.counts.windows,
        lights: city && city.counts.lights,
        w: state.renderW,
        h: state.renderH,
        hour: state.hour,
        weather: state.weather,
        settled: !!(G && G.ready && G.city),
        canvasW: canvas.width,
        canvasH: canvas.height,
        software: !!(G && G.software),
        softwarePath: state.softwarePath || null,
        softwareProbe: state.softwareProbe || null,
      };
    },
  };

  function boot() {
    const m = /seed=(\d+)/.exec(location.hash);
    const seed = m ? parseInt(m[1], 10) : 1 + Math.floor(Math.random() * 99999);
    const mobile = matchMedia('(pointer: coarse)').matches || Math.min(screen.width, screen.height) < 700;
    state.tier = mobile ? 2 : matchMedia('(pointer: fine)').matches ? 0 : 1;
    state.dynScale = TIERS[state.tier].scale;
    setPanelOpen(false);
    state.seed = seed >>> 0 || 1;
    wireUI();
    updateCaption(true);
    warmRenderer(startGL);
  }

  // The first WebGL context on a page pays for GPU device start-up, which a
  // software rasteriser stretches to most of a second on the main thread. A
  // throwaway context in a worker pays it off-thread, so the page's own
  // context comes up warm. On a GPU the worker answers in a few ms; under
  // SwiftShader it takes about a second, and starting before it answers
  // costs a 520 ms main-thread stall, so wait up to 2.5 s.
  function warmRenderer(cb) {
    let sent = false;
    let worker = null;
    let url = null;
    const go = () => {
      if (sent) return;
      sent = true;
      clearTimeout(timer);
      if (worker) worker.terminate();
      if (url) URL.revokeObjectURL(url);
      cb();
    };
    const timer = setTimeout(go, 2500);
    try {
      const body = () => {
        const g = typeof OffscreenCanvas === 'function' ? new OffscreenCanvas(1, 1).getContext('webgl2') : null;
        const lose = g && g.getExtension('WEBGL_lose_context');
        if (lose) lose.loseContext();
        postMessage(0);
      };
      url = URL.createObjectURL(new Blob(['(' + body + ')()'], { type: 'text/javascript' }));
      worker = new Worker(url);
      worker.onmessage = worker.onerror = go;
    } catch (e) {
      go();
    }
  }

  function startGL() {
    if (!initGL()) return showFallback();
    if (G.software) {
      if (state.reduced) state.softwarePath = "live-on-demand";
      else state.softwareMeasure = { start: 0, dts: [] };
    }
    makeDummyShadow();
    // Shaders link while the city is built in slices; render targets and
    // program finalization follow the build. The first frame waits for all three.
    // A context lost mid-boot re-runs the GL parts on restore (bootPart).
    const parts = { city: false, programs: false, targets: false };
    bootPart = (part) => {
      parts[part] = true;
      if (!parts.city || !parts.programs || !parts.targets || state.booted) return;
      state.booted = true;
      if (state.reduced) {
        state.hour = 20.6;
        applyReduced();
      } else startLoop();
    };
    buildCity(state.seed, (c) => {
      city = c;
      state.keys = cameraKeys();
      if (!state.contextLost) buildCityBuffers();
      bootPart('city');
      // Synchronous GL calls wait for every queued program link, and without
      // KHR_parallel_shader_compile nothing reports when linking ends, so
      // they start only after the sliced city build has covered it.
      if (!state.contextLost && !parts.targets) {
        afterGpu(() => {
          if (!allocTargets()) return;
          bootPart('targets');
          whenProgramsReady(() => bootPart('programs'));
        });
      }
      if (state.booted && G && G.ready && G.targets.scene && !state.contextLost) {
        if (animating()) startLoop();
        else requestFrame();
      }
    });
  }

  boot();
})();
