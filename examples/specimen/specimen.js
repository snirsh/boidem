/* The specimen: a boidem site kept in a glass jar.
   One analytic ray-traced fragment shader draws the jar, fluid, paper site,
   sediment, cork and bench. Everything the visitor sees is derived from the
   small `sim` object below; the DOM only carries the title, legend and two
   buttons. No network, no storage: this page runs in an opaque origin. */
(function () {
  'use strict';

  var doc = document;
  var root = doc.documentElement;
  var scene = doc.getElementById('scene');
  var canvas = doc.getElementById('gl');
  var statusEl = doc.getElementById('status');
  var uncorkBtn = doc.getElementById('uncork');
  var muteBtn = doc.getElementById('mute');
  var reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;

  /* ---------- the object ---------- */

  // Jar-local geometry, in jar radii. Shared by the shader and the picker.
  var G = {
    RO: 1.0, RI: 0.9, H: 2.5, BOT: 0.24,
    CORK_R: 0.885, CORK_IN: 0.34, CORK_OUT: 0.3,
    FULL: 2.02, EMPTY: 0.27,
    LAB_TH: Math.PI / 2 + 0.8, LAB_W: 1.22, LAB_Y0: 0.74, LAB_Y1: 1.74,
    CARD_ANG: -0.26, CARD_W: 1.12, CARD_X: 0.29, CARD_Y0: 0.29, CARD_Y1: 1.71,
    CORK_REST: [-1.5, 0.0, -1.9], CORK_REST_TALL: [-1.1, 0.0, -2.6]
  };

  var SIM = { DAYS: 30, VISIT_S: 150, START_DAY: 13, REVIVE_S: 2.9, SEAL_S: 1.2 };

  // The cork's lifecycle. `clock` says whether simulated days pass on their own.
  var PHASES = {
    sealed:   { corked: true,  clock: true,  dur: 0,            toggle: 'reviving' },
    reviving: { corked: false, clock: false, dur: SIM.REVIVE_S, then: 'open' },
    open:     { corked: false, clock: false, dur: 0,            toggle: 'sealing' },
    sealing:  { corked: true,  clock: false, dur: SIM.SEAL_S,   then: 'sealed' }
  };

  var sim = {
    phase: reduced ? 'open' : 'sealed',
    phaseT: 0,
    day: reduced ? 0 : SIM.START_DAY,
    age: SIM.START_DAY,          // days the glass has stood; drives dust, never rewinds on revive
    dayFrom: 0,
    stamp: reduced ? 'revived' : null,
    yaw: -0.18, pitch: 0.2, yawTo: -0.18, pitchTo: 0.2, yawVel: 0,
    restYaw: -0.18,             // the cork is set down behind-left of wherever the viewer stood
    lift: { x: 0, v: 0, to: 0 },
    slosh: { x: 0, z: 0, vx: 0, vz: 0 },
    ripple: 0,
    swirl: reduced ? 0 : 0.12,
    swirlA: 0,
    time: 0,
    prints: [
      { th: G.LAB_TH + 1.05, y: 1.95, ang: 0.6, str: 0.55 },
      { th: G.LAB_TH - 2.3, y: 1.15, ang: -0.3, str: 0.5 }
    ],
    muted: false,
    dragging: false
  };

  function clamp(x, a, b) { return x < a ? a : x > b ? b : x; }
  function smooth(x) { x = clamp(x, 0, 1); return x * x * (3 - 2 * x); }
  function easeOut(x) { x = clamp(x, 0, 1); return 1 - Math.pow(1 - x, 3); }
  function lerp(a, b, t) { return a + (b - a) * t; }

  function fillFor(day) { return lerp(G.FULL, G.EMPTY, Math.pow(clamp(day / SIM.DAYS, 0, 1), 0.9)); }
  function dryness() { return clamp(sim.day / SIM.DAYS, 0, 1); }
  function dustAmount() { return clamp(0.08 + sim.age / 34, 0, 1); }
  function isCorked() { return PHASES[sim.phase].corked; }

  function enter(phase) {
    sim.phase = phase;
    sim.phaseT = 0;
    if (phase === 'reviving') {
      sim.dayFrom = sim.day;
      sim.restYaw = sim.yawTo;
      sim.stamp = 'revived';
      sim.swirl = 1;
      kick(0.0, 0.16);
      audio.uncork();
    }
    if (phase === 'sealing') audio.recork();
    if (phase === 'sealed') sim.day = Math.min(sim.day, SIM.DAYS);
    if (PHASES[phase].dur === 0 && PHASES[phase].then) finish();
    if (reduced && PHASES[phase].dur > 0) finish();
    syncDom();
    wake();
  }

  function finish() {
    if (sim.phase === 'reviving') { sim.day = 0; sim.swirl = reduced ? 0 : sim.swirl; }
    enter(PHASES[sim.phase].then);
  }

  function toggleCork() {
    var next = PHASES[sim.phase].toggle;
    if (next) enter(next);
  }

  function scrub(days) {
    if (PHASES[sim.phase].dur > 0) return;
    var d = clamp(sim.day + days, 0, SIM.DAYS);
    sim.age = Math.max(0, sim.age + (d - sim.day));
    sim.day = d;
    if (sim.day >= SIM.DAYS && isCorked()) sim.stamp = 'archived';
    else if (sim.stamp === 'archived' && sim.day < SIM.DAYS) sim.stamp = null;
    if (!reduced) sim.ripple = Math.max(sim.ripple, 0.25);
    syncDom();
    wake();
  }

  function kick(x, z) {
    if (reduced) return;
    sim.slosh.vx += x;
    sim.slosh.vz += z;
    sim.ripple = 1;
  }

  function addPrint(th, y) {
    sim.prints.push({ th: th, y: clamp(y, 0.25, 2.4), ang: (Math.random() - 0.5) * 1.4, str: 0.75 + Math.random() * 0.25 });
    if (sim.prints.length > 8) sim.prints.shift();
  }

  function gripPrints() {
    // Thumb toward the viewer, fingers wrapped round the far side.
    var face = Math.atan2(Math.cos(sim.yaw), Math.sin(sim.yaw));
    addPrint(face - 0.85, 1.35 + Math.random() * 0.3);
    addPrint(face - 0.25, 0.85 + Math.random() * 0.3);
    addPrint(face + Math.PI - 0.3, 1.1 + Math.random() * 0.4);
  }

  // Cork pose in world space: endpoints a (bottom) and b (top).
  function corkPose(jarM, jarP, tall) {
    var seated = function () {
      return {
        a: xform(jarM, jarP, [0, G.H - G.CORK_IN, 0]),
        b: xform(jarM, jarP, [0, G.H + G.CORK_OUT, 0])
      };
    };
    var rest = function () {
      // Set down upright on the bench, behind and to the left.
      var c = tall ? G.CORK_REST_TALL : G.CORK_REST;
      var cs = Math.cos(sim.restYaw), sn = Math.sin(sim.restYaw);
      var x = c[0] * cs + c[2] * sn, z = -c[0] * sn + c[2] * cs;
      return { a: [x, 0, z], b: [x, G.CORK_IN + G.CORK_OUT, z] };
    };
    var t;
    if (sim.phase === 'sealed') return seated();
    if (sim.phase === 'open') return rest();
    if (sim.phase === 'reviving') t = clamp(sim.phaseT / 1.25, 0, 1);
    else t = 1 - clamp(sim.phaseT / SIM.SEAL_S, 0, 1);
    var s = seated(), r = rest();
    // Pop straight up, then arc over and roll down onto the bench.
    var up = easeOut(t / 0.22);
    var arc = smooth((t - 0.18) / 0.82);
    var mid = function (p, q) {
      var y = lerp(p[1], q[1], arc) + up * 0.55 + Math.sin(arc * Math.PI) * 0.9;
      return [lerp(p[0], q[0], arc), y, lerp(p[2], q[2], arc)];
    };
    var a = mid(s.a, r.a), b = mid(s.b, r.b);
    if (sim.phase === 'reviving' && t >= 1) {
      var settle = clamp((sim.phaseT - 1.25) / 0.5, 0, 1);
      var bounce = Math.abs(Math.sin(settle * Math.PI * 2)) * (1 - settle) * 0.08;
      a[1] += bounce; b[1] += bounce;
    }
    return { a: a, b: b };
  }

  function step(dt) {
    var ph = PHASES[sim.phase];
    sim.phaseT += dt;
    sim.time += dt;

    if (ph.clock && !reduced && sim.day < SIM.DAYS) {
      var dd = dt * SIM.DAYS / SIM.VISIT_S;
      sim.day = Math.min(SIM.DAYS, sim.day + dd);
      sim.age += dd;
      if (sim.day >= SIM.DAYS) { sim.stamp = 'archived'; syncDom(); }
    }
    if (sim.phase === 'reviving') {
      var k = smooth((sim.phaseT - 0.35) / (SIM.REVIVE_S - 0.45));
      sim.day = sim.dayFrom * (1 - k);
    }
    if (ph.dur > 0 && sim.phaseT >= ph.dur) finish();

    // Springs: orbit easing, lift, slosh.
    if (!sim.dragging) {
      sim.yawTo += sim.yawVel * dt;
      sim.yawVel *= Math.exp(-dt * 4);
      if (Math.abs(sim.yawVel) < 0.002) sim.yawVel = 0;
    }
    var ek = reduced ? 1 : 1 - Math.exp(-dt * 10);
    sim.yaw += (sim.yawTo - sim.yaw) * ek;
    sim.pitch += (sim.pitchTo - sim.pitch) * ek;

    var L = sim.lift;
    if (reduced) { L.x = L.to; L.v = 0; }
    else {
      var acc = (L.to - L.x) * 90 - L.v * 13;
      L.v += acc * dt;
      L.x += L.v * dt;
      sim.slosh.vz += -acc * dt * 0.012;
    }
    var S = sim.slosh;
    var tiltEq = -L.x * 0.07;
    var w2 = 38, damp = 2.2;
    S.vx += (-(S.x) * w2 - S.vx * damp) * dt;
    S.vz += (-(S.z - tiltEq) * w2 - S.vz * damp) * dt;
    S.x += S.vx * dt;
    S.z += S.vz * dt;
    if (reduced) { S.x = 0; S.z = tiltEq; S.vx = S.vz = 0; }

    sim.ripple *= Math.exp(-dt * 1.4);
    sim.swirl *= Math.exp(-dt * (sim.phase === 'reviving' ? 0.3 : 1.1));
    if (!reduced && sim.swirl < 0.06) sim.swirl = 0.06;
    sim.swirlA += dt * sim.swirl * 1.6;
  }

  function animating() {
    var S = sim.slosh, L = sim.lift;
    return sim.dragging || PHASES[sim.phase].dur > 0 ||
      Math.abs(sim.yaw - sim.yawTo) > 1e-4 || Math.abs(sim.pitch - sim.pitchTo) > 1e-4 || sim.yawVel !== 0 ||
      Math.abs(L.x - L.to) > 1e-3 || Math.abs(L.v) > 1e-3 ||
      Math.abs(S.vx) + Math.abs(S.vz) > 2e-3 || Math.abs(S.x) > 2e-3 ||
      sim.ripple > 0.02 || sim.swirl > 0.07;
  }

  function clockRunning() {
    return PHASES[sim.phase].clock && !reduced && sim.day < SIM.DAYS;
  }

  /* ---------- words ---------- */

  function stageWords() {
    var f = (fillFor(sim.day) - G.EMPTY) / (G.FULL - G.EMPTY);
    if (f > 0.92) return 'full of pale gold fluid';
    if (f > 0.68) return 'a quarter dry';
    if (f > 0.42) return 'half dry';
    if (f > 0.18) return 'three-quarters dry';
    if (f > 0.03) return 'nearly dry';
    return 'dried out';
  }

  function describe() {
    var dust = dustAmount();
    var parts = ['A thick glass jar on a workbench, ' + stageWords()];
    parts.push(isCorked() ? 'corked' : 'uncorked, the cork lying on the bench');
    if (sim.lift.to > 0.5) parts.push('lifted off the bench');
    parts.push(dust > 0.7 ? 'thick with dust' : dust > 0.35 ? 'dusty' : 'lightly dusted');
    if (sim.prints.length) parts.push('fingerprints on the glass');
    var s = parts.join(', ') + '. Inside, a tiny paper website stands in the sediment';
    s += sim.day > 18 ? ', its colours faded.' : '.';
    if (sim.stamp === 'archived') s += ' The label is stamped archived.';
    return s + ' Day ' + Math.floor(sim.day) + ' of 30.';
  }

  var lastStatus = '', lastLabel = '';
  function syncDom() {
    var corked = isCorked();
    setAttr(uncorkBtn, 'aria-pressed', String(!corked));
    setAttr(muteBtn, 'aria-pressed', String(sim.muted));
    var label = describe();
    if (label !== lastLabel) { scene.setAttribute('aria-label', label); lastLabel = label; }
    var st = 'The jar is ' + stageWords() + ' and ' + (corked ? 'corked' : 'uncorked') + '.';
    if (st !== lastStatus) { statusEl.textContent = st; lastStatus = st; }
    if (root.dataset.state !== sim.phase) root.dataset.state = sim.phase;
  }
  function setAttr(el, name, value) { if (el.getAttribute(name) !== value) el.setAttribute(name, value); }

  /* ---------- sound (synthesized on demand, never before a gesture) ---------- */

  var audio = (function () {
    var ctx = null, master = null, noise = null;
    var scheduled = [];

    function ensure() {
      if (sim.muted) return null;
      var AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      if (!ctx) {
        try { ctx = new AC(); } catch (e) { return null; }
        master = ctx.createGain();
        master.gain.value = 0.8;
        var comp = ctx.createDynamicsCompressor();
        comp.threshold.value = -14;
        comp.ratio.value = 4;
        master.connect(comp);
        comp.connect(ctx.destination);
        var len = Math.floor(ctx.sampleRate * 1.5);
        noise = ctx.createBuffer(1, len, ctx.sampleRate);
        var ch = noise.getChannelData(0);
        for (var i = 0; i < len; i++) ch[i] = Math.random() * 2 - 1;
      }
      if (ctx.state === 'suspended') ctx.resume();
      return ctx;
    }

    function env(g, t0, peak, attack, decay) {
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.exponentialRampToValueAtTime(peak, t0 + attack);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + attack + decay);
    }

    function noiseSrc(t0, dur) {
      var s = ctx.createBufferSource();
      s.buffer = noise;
      s.start(t0, Math.random() * 0.4, dur);
      return s;
    }

    function pop(t0) {
      // Cavity resonance: a sine that drops fast, a puff of band-passed noise, a low thump.
      var o = ctx.createOscillator(), g = ctx.createGain();
      o.type = 'sine';
      o.frequency.setValueAtTime(720, t0);
      o.frequency.exponentialRampToValueAtTime(210, t0 + 0.07);
      env(g, t0, 0.55, 0.003, 0.11);
      o.connect(g); g.connect(master);
      o.start(t0); o.stop(t0 + 0.2);

      var n = noiseSrc(t0, 0.12), bp = ctx.createBiquadFilter(), ng = ctx.createGain();
      bp.type = 'bandpass'; bp.Q.value = 1.4;
      bp.frequency.setValueAtTime(1800, t0);
      bp.frequency.exponentialRampToValueAtTime(500, t0 + 0.06);
      env(ng, t0, 0.7, 0.002, 0.06);
      n.connect(bp); bp.connect(ng); ng.connect(master);

      var th = ctx.createOscillator(), tg = ctx.createGain();
      th.frequency.setValueAtTime(140, t0);
      th.frequency.exponentialRampToValueAtTime(55, t0 + 0.14);
      env(tg, t0, 0.35, 0.004, 0.16);
      th.connect(tg); tg.connect(master);
      th.start(t0); th.stop(t0 + 0.25);
      scheduled.push('pop');
    }

    function air(t0) {
      var n = noiseSrc(t0, 1.3), bp = ctx.createBiquadFilter(), hp = ctx.createBiquadFilter(), g = ctx.createGain();
      bp.type = 'bandpass'; bp.Q.value = 0.8;
      bp.frequency.setValueAtTime(380, t0);
      bp.frequency.exponentialRampToValueAtTime(2600, t0 + 0.22);
      bp.frequency.exponentialRampToValueAtTime(520, t0 + 1.2);
      hp.type = 'highpass'; hp.frequency.value = 160;
      env(g, t0, 0.32, 0.12, 1.05);
      n.connect(bp); bp.connect(hp); hp.connect(g); g.connect(master);
      scheduled.push('air');
    }

    function ring(t0, level) {
      // Inharmonic partials of a thick glass wall, slightly detuned into beats.
      var partials = [[1172, 1, 2.4], [1176, 0.6, 2.2], [2741, 0.5, 1.5], [4523, 0.28, 0.9], [6310, 0.14, 0.55]];
      for (var i = 0; i < partials.length; i++) {
        var p = partials[i], o = ctx.createOscillator(), g = ctx.createGain();
        o.frequency.value = p[0];
        env(g, t0, 0.05 * p[1] * level, 0.004, p[2]);
        o.connect(g); g.connect(master);
        o.start(t0); o.stop(t0 + p[2] + 0.1);
      }
      scheduled.push('ring');
    }

    function knock(t0, level) {
      var n = noiseSrc(t0, 0.08), lp = ctx.createBiquadFilter(), g = ctx.createGain();
      lp.type = 'lowpass'; lp.frequency.value = 900;
      env(g, t0, 0.4 * level, 0.002, 0.07);
      n.connect(lp); lp.connect(g); g.connect(master);
      var o = ctx.createOscillator(), og = ctx.createGain();
      o.frequency.setValueAtTime(210, t0);
      o.frequency.exponentialRampToValueAtTime(120, t0 + 0.08);
      env(og, t0, 0.25 * level, 0.003, 0.09);
      o.connect(og); og.connect(master);
      o.start(t0); o.stop(t0 + 0.15);
      scheduled.push('knock');
    }

    return {
      uncork: function () {
        if (!ensure()) return;
        var t = ctx.currentTime + 0.02;
        pop(t);
        air(t + 0.03);
        ring(t + 0.02, 1);
        knock(t + 1.3, 0.8);
        knock(t + 1.52, 0.35);
      },
      recork: function () {
        if (!ensure()) return;
        var t = ctx.currentTime + 0.02;
        knock(t + SIM.SEAL_S * 0.92, 1);
        ring(t + SIM.SEAL_S * 0.93, 0.45);
      },
      setMuted: function (m) {
        if (!ctx) return;
        master.gain.setTargetAtTime(m ? 0 : 0.8, ctx.currentTime, 0.02);
      },
      info: function () { return { state: ctx ? ctx.state : 'none', scheduled: scheduled.slice() }; }
    };
  })();

  /* ---------- math ---------- */

  function rotX(a) { var c = Math.cos(a), s = Math.sin(a); return [1, 0, 0, 0, c, s, 0, -s, c]; }
  // column-major mat3 * vec3
  function mulMV(m, v) {
    return [m[0] * v[0] + m[3] * v[1] + m[6] * v[2], m[1] * v[0] + m[4] * v[1] + m[7] * v[2], m[2] * v[0] + m[5] * v[1] + m[8] * v[2]];
  }
  function transpose(m) { return [m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]]; }
  function xform(m, p, v) { var r = mulMV(m, v); return [r[0] + p[0], r[1] + p[1], r[2] + p[2]]; }
  function sub(a, b) { return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]; }
  function dot(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
  function norm(a) { var l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; }
  function cross(a, b) { return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]; }

  var FOV = 25 * Math.PI / 180;

  // Everything the frame needs, computed once and shared by the shader and the picker.
  function frameState(w, h) {
    var aspect = w / h;
    var tv = Math.tan(FOV / 2);
    var dist = Math.max(2.12 / tv, 1.66 / (tv * aspect));
    // On wide frames, look a little left of the jar so it sits right of centre.
    var shift = aspect > 1.3 ? -0.07 * 2 * dist * tv * aspect : 0;
    var target = [Math.cos(sim.yaw) * shift, 1.36, -Math.sin(sim.yaw) * shift];
    var cp = Math.cos(sim.pitch);
    var cam = [target[0] + dist * Math.sin(sim.yaw) * cp, target[1] + dist * Math.sin(sim.pitch), target[2] + dist * Math.cos(sim.yaw) * cp];
    var fwd = norm(sub(target, cam));
    var right = norm(cross(fwd, [0, 1, 0]));
    var up = cross(right, fwd);
    var camM = [right[0], right[1], right[2], up[0], up[1], up[2], fwd[0], fwd[1], fwd[2]];

    var lift = sim.lift.x;
    // Lean toward the viewer while lifted, as a hand would tip it.
    var tilt = lift * 0.07;
    var jl2w = rotY(sim.yaw, rotX(tilt));
    var jarP = [0, lift * 0.55, 0];
    var cork = corkPose(jl2w, jarP, aspect < 1);
    return { cam: cam, camM: camM, tv: tv, aspect: aspect, jarP: jarP, jl2w: jl2w, jw2l: transpose(jl2w), cork: cork, dist: dist };
  }

  // Tilt about an axis perpendicular to the view direction.
  function rotY(yaw, m) {
    var c = Math.cos(yaw), s = Math.sin(yaw);
    var ry = [c, 0, -s, 0, 1, 0, s, 0, c];
    var rinv = [c, 0, s, 0, 1, 0, -s, 0, c];
    return mul3(ry, mul3(m, rinv));
  }
  function mul3(a, b) {
    var r = new Array(9);
    for (var c = 0; c < 3; c++) for (var rr = 0; rr < 3; rr++) {
      r[c * 3 + rr] = a[rr] * b[c * 3] + a[3 + rr] * b[c * 3 + 1] + a[6 + rr] * b[c * 3 + 2];
    }
    return r;
  }

  function rayFor(fs, cx, cy, w, h) {
    var x = (cx - 0.5 * w) / h * 2 * fs.tv;
    var y = (0.5 * h - cy) / h * 2 * fs.tv;
    var m = fs.camM;
    return norm([m[0] * x + m[3] * y + m[6], m[1] * x + m[4] * y + m[7], m[2] * x + m[5] * y + m[8]]);
  }

  function project(fs, p, w, h) {
    var d = sub(p, fs.cam), m = fs.camM;
    var z = d[0] * m[6] + d[1] * m[7] + d[2] * m[8];
    var x = (d[0] * m[0] + d[1] * m[1] + d[2] * m[2]) / z;
    var y = (d[0] * m[3] + d[1] * m[4] + d[2] * m[5]) / z;
    return { x: (x / (2 * fs.tv)) * h + 0.5 * w, y: 0.5 * h - (y / (2 * fs.tv)) * h };
  }

  function hitCork(fs, ro, rd) {
    var a = fs.cork.a, b = fs.cork.b, r = G.CORK_R;
    var ba = sub(b, a), oc = sub(ro, a);
    var baba = dot(ba, ba), bard = dot(ba, rd), baoc = dot(ba, oc);
    var k2 = baba - bard * bard, k1 = baba * dot(oc, rd) - baoc * bard;
    var k0 = baba * dot(oc, oc) - baoc * baoc - r * r * baba;
    var hh = k1 * k1 - k2 * k0;
    if (hh < 0) return -1;
    hh = Math.sqrt(hh);
    var t = (-k1 - hh) / k2, y = baoc + t * bard;
    if (y > 0 && y < baba) return t;
    t = ((y < 0 ? 0 : baba) - baoc) / bard;
    if (Math.abs(k1 + k2 * t) < hh) return t;
    return -1;
  }

  function hitJar(fs, ro, rd) {
    var o = mulMV(fs.jw2l, sub(ro, fs.jarP)), d = mulMV(fs.jw2l, rd);
    var a = d[0] * d[0] + d[2] * d[2], b = o[0] * d[0] + o[2] * d[2], c = o[0] * o[0] + o[2] * o[2] - G.RO * G.RO;
    var hh = b * b - a * c;
    if (hh < 0) return null;
    var t = (-b - Math.sqrt(hh)) / a, y = o[1] + t * d[1];
    if (t > 0 && y > 0 && y < G.H) return { t: t, th: Math.atan2(o[2] + t * d[2], o[0] + t * d[0]), y: y };
    return null;
  }

  /* ---------- textures drawn on 2D canvases ---------- */

  var SERIF = '"Iowan Old Style", "Palatino Linotype", Palatino, "Book Antiqua", Georgia, serif';
  var TYPE = '"American Typewriter", "Courier New", Courier, monospace';

  function sealDate(day) {
    var d = new Date(Date.now() - day * 864e5);
    var months = ['I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X', 'XI', 'XII'];
    return d.getDate() + '.' + months[d.getMonth()] + '.' + String(d.getFullYear()).slice(2);
  }

  // Seeded so the paper keeps the same fibres every time the label is redrawn.
  function seeded(seed) {
    return function () { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  }

  function drawLabel(cv, day, stamp) {
    var rnd = seeded(7);
    var c = cv.getContext('2d');
    var W = cv.width, H = cv.height;
    c.clearRect(0, 0, W, H);
    c.fillStyle = '#ebe2cd';
    c.fillRect(0, 0, W, H);
    // paper fibre
    for (var i = 0; i < 900; i++) {
      c.fillStyle = 'rgba(120,96,60,' + (rnd() * 0.06).toFixed(3) + ')';
      c.fillRect(rnd() * W, rnd() * H, 1 + rnd() * 3, 1);
    }
    var ink = '#2b2118';
    c.strokeStyle = ink;
    c.lineWidth = 3;
    c.strokeRect(22, 22, W - 44, H - 44);
    c.lineWidth = 1.2;
    c.strokeRect(32, 32, W - 64, H - 64);

    c.fillStyle = ink;
    c.textBaseline = 'alphabetic';
    c.font = '600 30px ' + SERIF;
    c.textAlign = 'left';
    c.fillText('No. 001', 58, 92);
    c.textAlign = 'right';
    c.font = '600 30px ' + SERIF;
    spaced(c, 'SPECIMEN', W - 58, 92, 6, 'right');

    c.beginPath(); c.moveTo(58, 116); c.lineTo(W - 58, 116); c.lineWidth = 1.5; c.stroke();

    c.textAlign = 'center';
    c.font = 'italic 400 44px ' + SERIF;
    c.fillText('a boidem site', W / 2, 196);
    c.font = '400 25px ' + TYPE;
    c.fillText('boidem.snirsh.codes/specimen', W / 2, 244);

    c.beginPath(); c.moveTo(58, 284); c.lineTo(W - 58, 284); c.lineWidth = 1.5; c.stroke();

    c.textAlign = 'left';
    c.font = '600 20px ' + SERIF;
    spaced(c, 'SEALED', 58, 330, 3, 'left');
    c.font = '400 26px ' + TYPE;
    c.fillStyle = '#3a2a1c';
    c.fillText(sealDate(day), 178, 331);
    // The day is the label's loudest line: it is the state.
    c.font = '400 84px ' + TYPE;
    var dayText = 'day ' + String(Math.floor(day)).padStart(2, '0');
    c.fillText(dayText, 52, 426);
    var dw = c.measureText(dayText).width;
    c.font = '400 34px ' + TYPE;
    c.fillText('/ 30', 52 + dw + 12, 426);
    c.font = '400 18px ' + TYPE;
    c.fillStyle = 'rgba(43,33,24,0.8)';
    c.fillText('keep cool · visit often', 58, 462);

    if (stamp) {
      c.save();
      c.translate(W - 150, H - 112);
      c.rotate(stamp === 'archived' ? -0.18 : 0.12);
      var col = stamp === 'archived' ? 'rgba(165,38,30,0.82)' : 'rgba(34,92,74,0.8)';
      c.strokeStyle = col; c.fillStyle = col;
      c.lineWidth = 4;
      roundRect(c, -112, -36, 224, 72, 8); c.stroke();
      c.lineWidth = 1.5;
      roundRect(c, -103, -27, 206, 54, 5); c.stroke();
      c.font = '700 31px ' + SERIF;
      c.textAlign = 'center';
      spaced(c, stamp === 'archived' ? 'ARCHIVED' : 'REVIVED', 0, 11, 4, 'center');
      c.restore();
      // ink speckle loss on the stamp
      c.globalCompositeOperation = 'destination-out';
      for (var k = 0; k < 140; k++) {
        c.fillStyle = 'rgba(0,0,0,0.5)';
        c.fillRect(W - 270 + rnd() * 240, H - 160 + rnd() * 96, 2, 2);
      }
      c.globalCompositeOperation = 'source-over';
      c.fillStyle = '#ebe2cd';
    }
  }

  function spaced(c, text, x, y, track, align) {
    var w = 0, i;
    for (i = 0; i < text.length; i++) w += c.measureText(text[i]).width + (i ? track : 0);
    var sx = align === 'right' ? x - w : align === 'center' ? x - w / 2 : x;
    var save = c.textAlign;
    c.textAlign = 'left';
    for (i = 0; i < text.length; i++) { c.fillText(text[i], sx, y); sx += c.measureText(text[i]).width + track; }
    c.textAlign = save;
  }

  function roundRect(c, x, y, w, h, r) {
    c.beginPath();
    c.moveTo(x + r, y); c.lineTo(x + w - r, y); c.quadraticCurveTo(x + w, y, x + w, y + r);
    c.lineTo(x + w, y + h - r); c.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    c.lineTo(x + r, y + h); c.quadraticCurveTo(x, y + h, x, y + h - r);
    c.lineTo(x, y + r); c.quadraticCurveTo(x, y, x + r, y);
    c.closePath();
  }

  // The tiny website standing in the jar.
  function drawCard(cv) {
    var c = cv.getContext('2d');
    var W = cv.width, H = cv.height;
    c.fillStyle = '#efe7d6';
    c.fillRect(0, 0, W, H);
    var pad = 26;
    // nav
    c.fillStyle = '#1f3fa8';
    c.fillRect(pad, pad, W - pad * 2, 44);
    c.fillStyle = '#f4efe4';
    c.beginPath(); c.arc(pad + 24, pad + 22, 9, 0, Math.PI * 2); c.fill();
    for (var i = 0; i < 3; i++) c.fillRect(W - pad - 40 - i * 62, pad + 19, 44, 6);
    // hero
    c.fillStyle = '#e2401f';
    c.fillRect(pad, pad + 64, W - pad * 2, 196);
    c.fillStyle = '#fbf3e3';
    c.font = '700 78px ' + SERIF;
    c.textAlign = 'left';
    c.fillText('Hello,', pad + 26, pad + 160);
    c.font = 'italic 400 40px ' + SERIF;
    c.fillText('still here.', pad + 28, pad + 220);
    // sun block
    c.fillStyle = '#c6dc2e';
    c.fillRect(pad, pad + 280, (W - pad * 2) * 0.48, 150);
    c.fillStyle = '#1f3fa8';
    c.beginPath(); c.arc(pad + (W - pad * 2) * 0.24, pad + 362, 40, 0, Math.PI * 2); c.fill();
    c.fillStyle = '#2b2118';
    c.fillRect(pad, pad + 400, (W - pad * 2) * 0.48, 30);
    // text lines
    c.fillStyle = 'rgba(43,33,24,0.78)';
    var tx = pad + (W - pad * 2) * 0.54;
    for (var l = 0; l < 7; l++) c.fillRect(tx, pad + 288 + l * 21, (W - pad - tx) * (l === 6 ? 0.55 : 0.95 - (l % 3) * 0.08), 8);
    // three columns
    var cw = (W - pad * 2 - 28) / 3;
    var cols = ['#1f3fa8', '#e2401f', '#c6dc2e'];
    for (var k = 0; k < 3; k++) {
      var x = pad + k * (cw + 14);
      c.fillStyle = cols[k];
      c.fillRect(x, pad + 452, cw, 54);
      c.fillStyle = 'rgba(43,33,24,0.7)';
      c.fillRect(x, pad + 518, cw * 0.9, 7);
      c.fillRect(x, pad + 532, cw * 0.7, 7);
    }
    // footer rule
    c.fillStyle = '#2b2118';
    c.fillRect(pad, H - pad - 10, W - pad * 2, 3);
  }

  /* ---------- shader ---------- */

  function f(n) { var s = String(+n.toFixed(5)); return s.indexOf('.') < 0 && s.indexOf('e') < 0 ? s + '.0' : s; }

  var VERT = '#version 300 es\nvoid main(){vec2 p=vec2(float((gl_VertexID<<1)&2),float(gl_VertexID&2));gl_Position=vec4(p*2.-1.,0.,1.);}';

  var FRAG = [
    '#version 300 es',
    'precision highp float;',
    'out vec4 outColor;',
    'uniform vec2 uRes; uniform vec3 uCam; uniform mat3 uCamM; uniform float uTv;',
    'uniform mat3 uJW2L; uniform vec3 uJP; uniform vec3 uCA; uniform vec3 uCB;',
    'uniform float uFill, uDry, uDust, uGlow, uWear, uTime, uSwirl, uSwirlA, uRipple, uLift, uCorkSeat, uFocus;',
    'uniform vec2 uSlosh;',
    'uniform vec4 uPr[8]; uniform int uPrN;',
    'uniform sampler2D uLab; uniform sampler2D uCard;',
    '#define PI 3.14159265',
    'const float RO=' + f(G.RO) + ', RI=' + f(G.RI) + ', JH=' + f(G.H) + ', BOT=' + f(G.BOT) + ', CR=' + f(G.CORK_R) + ';',
    'const float FULL=' + f(G.FULL) + ', EMPTY=' + f(G.EMPTY) + ';',
    'const float LTH=' + f(G.LAB_TH) + ', LW=' + f(G.LAB_W) + ', LY0=' + f(G.LAB_Y0) + ', LY1=' + f(G.LAB_Y1) + ';',
    'const float CANG=' + f(G.CARD_ANG) + ', CX=' + f(G.CARD_X) + ', CW=' + f(G.CARD_W) + ', CY0=' + f(G.CARD_Y0) + ', CY1=' + f(G.CARD_Y1) + ';',
    'const vec3 LDIR=vec3(-0.4188,0.7778,-0.4687);',      // toward the key light, behind-left
    'const vec3 KEY=vec3(1.0,0.74,0.48)*3.1;',
    'const vec3 FDIR=vec3(0.5145,0.4287,0.7432);',        // soft window fill, front-right
    'const vec3 FILLC=vec3(0.62,0.66,0.74)*0.42;',
    'const vec3 SIGG=vec3(.5,.17,.36);',               // glass absorption: green edges
    'float h12(vec2 p){vec3 q=fract(vec3(p.xyx)*.1031);q+=dot(q,q.yzx+33.33);return fract((q.x+q.y)*q.z);}',
    'float vn(vec2 p){vec2 i=floor(p),u=fract(p);u=u*u*(3.-2.*u);return mix(mix(h12(i),h12(i+vec2(1,0)),u.x),mix(h12(i+vec2(0,1)),h12(i+vec2(1,1)),u.x),u.y);}',
    'float fbm(vec2 p){float a=.5,s=0.;for(int i=0;i<4;i++){s+=a*vn(p);p=p*2.03+17.1;a*=.5;}return s;}',
    'float vedge(vec2 p){vec2 i=floor(p),u=fract(p);float d1=8.,d2=8.;for(int y=-1;y<=1;y++)for(int x=-1;x<=1;x++){vec2 g=vec2(x,y);vec2 o=vec2(h12(i+g),h12(i+g+7.3));float d=length(g+o-u);if(d<d1){d2=d1;d1=d;}else if(d<d2)d2=d;}return d2-d1;}',
    'vec3 desat(vec3 c,float k){return mix(c,vec3(dot(c,vec3(.3,.59,.11))),k);}',
    'float wrapA(float a){return mod(a+PI,2.*PI)-PI;}',

    // Studio: dark workshop, two tall softbox strips (only seen in reflections and through glass), lamp bokeh.
    'vec3 env(vec3 d,bool lights){',
    '  float el=d.y, az=atan(d.x,d.z);',
    '  vec3 c=mix(vec3(.009,.006,.004),vec3(.03,.019,.011),smoothstep(-.25,.35,el));',
    '  c+=vec3(.05,.028,.014)*exp(-pow(wrapA(az-PI)*1.4,2.))*smoothstep(.4,-.02,el)*smoothstep(-.15,.04,el);',
    '  if(lights){',
    '    float a1=abs(wrapA(az+1.2)), a2=abs(wrapA(az-1.95));',
    '    c+=vec3(1.,.88,.72)*3.6*smoothstep(.2,.12,a1)*smoothstep(-.8,-.35,el)*smoothstep(.85,.45,el);',
    '    c+=vec3(.84,.9,1.)*2.6*smoothstep(.14,.08,a2)*smoothstep(-.8,-.4,el)*smoothstep(.7,.4,el);',
    '    c+=vec3(1.,.8,.6)*.5*smoothstep(.82,.96,el);',
    '    c+=KEY*.25*smoothstep(.93,.985,dot(d,LDIR));',
    '  }',
    '  vec3 B[5]=vec3[5](vec3(-.62,-.03,-.78),vec3(-.74,-.07,-.67),vec3(.42,-.035,-.9),vec3(.56,-.08,-.82),vec3(.7,-.02,-.71));',
    '  float R[5]=float[5](.016,.011,.013,.018,.01);',
    '  for(int i=0;i<5;i++){ float a=acos(clamp(dot(d,normalize(B[i])),-1.,1.)); float k=1.-a/R[i]; c+=vec3(1.,.56,.22)*(.2+.05*float(i&1))*smoothstep(0.,.35,k)*(.75+.25*k); }',
'  return c;',
    '}',

    'float labelMask(float th,float y,out vec2 uv){',
    '  float du=wrapA(th-LTH); uv=vec2(.5-du/LW,(LY1-y)/(LY1-LY0));',
    '  vec2 e=min(uv,1.-uv);',
    '  float n=vn(uv*vec2(38.,30.))*.012+vn(uv*vec2(7.,6.))*.02;',
    '  float peel=uWear*.06*smoothstep(.15,0.,length(vec2(1.-uv.x,uv.y)-vec2(0.,0.)))+uWear*.04*smoothstep(.12,0.,length(uv-vec2(0.,1.)));',
    '  return smoothstep(0.,.004,min(e.x,e.y)-n-peel);',
    '}',

    'vec4 cIntersect(vec3 ro,vec3 rd,vec3 a,vec3 b,float ra){',
    '  vec3 ba=b-a,oc=ro-a;float baba=dot(ba,ba),bard=dot(ba,rd),baoc=dot(ba,oc);',
    '  float k2=baba-bard*bard,k1=baba*dot(oc,rd)-baoc*bard,k0=baba*dot(oc,oc)-baoc*baoc-ra*ra*baba;',
    '  float h=k1*k1-k2*k0;if(h<0.)return vec4(-1);h=sqrt(h);float t=(-k1-h)/k2;float y=baoc+t*bard;',
    '  if(y>0.&&y<baba)return vec4(t,(oc+t*rd-ba*y/baba)/ra);',
    '  t=(((y<0.)?0.:baba)-baoc)/bard;if(abs(k1+k2*t)<h)return vec4(t,ba*sign(y)/sqrt(baba));return vec4(-1);',
    '}',

    // Light arriving at a bench point: cork shadow, jar shadow, and a fake caustic.
    'vec3 lightAt(vec3 p){',
    '  vec3 T=vec3(1);',
    '  { vec3 ba=uCB-uCA, w=p-uCA; float A=dot(ba,ba), B=dot(ba,LDIR), D=dot(ba,w), E=dot(LDIR,w);',
    '    float sp=clamp((D-B*E)/max(A-B*B,1e-5),0.,1.); float t=sp*B-E; if(t<0.){t=0.;sp=clamp(D/A,0.,1.);}',
    '    float dd=length(w+LDIR*t-ba*sp)-CR; float pen=.015+.05*t;',
    '    T*=mix(.16,1.,smoothstep(-pen,pen,dd)); }',
    '  vec3 lo=uJW2L*(p-uJP), ld=uJW2L*LDIR;',
    '  float a=max(dot(ld.xz,ld.xz),1e-5), b=dot(lo.xz,ld.xz);',
    '  float tc=-b/a; if(tc<0.) return T;',
    '  vec3 pc=lo+ld*tc; float s=length(pc.xz)/RO;',
    '  float pen=.02+.035*tc;',
    '  float inside=smoothstep(1.+pen,1.-pen,s)*smoothstep(-pen,pen,pc.y)*smoothstep(JH+pen,JH-pen,pc.y);',
    '  if(inside<=0.) return T;',
    '  float c=dot(lo.xz,lo.xz)-RO*RO, h=max(b*b-a*c,0.);',
    '  vec3 pe=lo+ld*((-b+sqrt(h))/a), pb=lo+ld*((-b-sqrt(h))/a);',
    '  float sideSign=sign(pc.x*ld.z-pc.z*ld.x);',
    '  vec3 tr=vec3(.9,.95,.9)*(1.-.82*smoothstep(.78,.98,s));',
    '  tr+=vec3(1.,.93,.8)*1.4*smoothstep(.64,.74,s)*smoothstep(.84,.76,s);',
    '  float wet=smoothstep(.04,-.04,pc.y-uFill);',
    '  if(wet>0.){',
    '    float focus=exp(-pow(s/(.05+.05/(1.+tc)),2.))*2.6+exp(-pow((s-.42)/.06,2.))*.5;',
    '    vec2 q=vec2(s*sideSign*3.,pc.y*2.2)+uSlosh*14.;',
    '    float w=vn(q*2.6+uTime*.6*uRipple)+vn(q*3.3-uTime*.5*uRipple+5.);',
    '    float web=pow(clamp(1.-abs(w-1.),0.,1.),7.);',
    '    vec3 tint=mix(vec3(1.,.83,.42),vec3(.7,.48,.26),uDry);',
    '    float fall=exp(-tc*.3);',
    '    vec3 lt=tint*(.42+(focus*(1.-uDry*.5)+web*1.1*(1.-uDry*.4))*fall);',
    '    tr=mix(tr,tr*lt,wet);',
    '  }',
    '  tr*=mix(vec3(1),vec3(.62,.55,.42),smoothstep(uFill+.01,FULL,pc.y)*smoothstep(FULL+.08,FULL,pc.y)*uDry);',
    '  vec2 luv; float lm=max(labelMask(atan(pe.z,pe.x),pe.y,luv),labelMask(atan(pb.z,pb.x),pb.y,luv));',
    '  tr*=mix(vec3(1),vec3(.2,.16,.11),lm);',
    '  float sed=smoothstep(BOT+.02,BOT-.02,pc.y); tr*=mix(1.,.25,sed);',
    '  return T*mix(vec3(1),tr,inside);',
    '}',

    'vec3 bench(vec3 p,vec3 rd,float dist,bool shadows){',
    '  float coc=clamp(abs(dist-uFocus)*.11,0.,1.);',
    '  vec2 q=p.xz;',
    '  float w=fbm(vec2(q.x*.32,q.y*2.6)+vec2(0.,fbm(q*.55)*1.6));',
    '  float grain=sin((q.y*1.1+w*1.6)*34.)*.5+.5;',
    '  float pore=vn(vec2(q.x*26.,q.y*190.));',
    '  float det=mix(grain*.6+pore*.25,.42,coc);',
    '  vec3 alb=mix(vec3(.04,.024,.015),vec3(.12,.072,.042),clamp(w*.7+det*.38-.08,0.,1.));',
    '  alb*=1.-.25*smoothstep(.6,.9,vn(q*vec2(.7,5.)))*(1.-coc);',
    '  vec2 cq=q-vec2(.3,.45); float pool=exp(-dot(cq,cq)/7.5);',
    '  vec3 L=shadows?lightAt(p):vec3(1);',
    '  float dj=length(p.xz-uJP.xz)-RO;',
    '  float ao=1.-.72*exp(-max(dj,0.)/(.06+uLift*.8))/(1.+uLift*5.);',
    '  if(dj<0.) ao*=mix(.35,1.,smoothstep(0.,.5,uLift));',
    '  ao*=1.-.55*exp(-abs(dj)/.03)/(1.+uLift*12.);',
    '  vec3 ca=uCA,cb=uCB,ba=cb-ca; float hh=clamp(dot(p-ca,ba)/dot(ba,ba),0.,1.);',
    '  float dc=length(p-ca-ba*hh)-CR; ao*=1.-.6*exp(-max(dc,0.)/.07)*smoothstep(1.6,.9,min(ca.y,cb.y));',
    '  vec3 col=alb*(KEY*LDIR.y*pool*L+FILLC*FDIR.y*(.35+.65*pool)*ao+vec3(.03,.022,.016)*ao)*ao;',
    '  vec3 r=reflect(rd,vec3(0,1,0));',
    '  float fr=.03+.6*pow(1.-max(-rd.y,0.),5.);',
    '  col+=env(r,true)*fr*.35*pool*(1.-coc*.5)*ao;',
    '  return col;',
    '}',

    'vec3 cork(vec3 p,vec3 n,vec3 rd);',
    'vec3 background(vec3 ro,vec3 rd,bool lights){',
    '  if(lights){ vec4 hc=cIntersect(ro,rd,uCA,uCB,CR); if(hc.x>0.) return cork(ro+rd*hc.x,hc.yzw,rd); }',
    '  if(rd.y<-1e-4){',
    '    float t=-ro.y/rd.y; vec3 p=ro+rd*t;',
    '    float dist=length(p-uCam);',
    '    vec3 c=bench(p,rd,dist,true);',
    '    return mix(c,env(rd,false),smoothstep(7.,15.,dist));',
    '  }',
    '  return env(rd,lights);',
    '}',

    'vec3 cork(vec3 p,vec3 n,vec3 rd){',
    '  vec3 ax=normalize(uCB-uCA);',
    '  float along=dot(p-uCA,ax);',
    '  vec3 side=p-uCA-ax*along;',
    '  float ang=atan(dot(side,normalize(cross(ax,vec3(.3,.1,.9)))),dot(side,normalize(cross(ax,cross(ax,vec3(.3,.1,.9))))));',
    '  vec2 q=abs(dot(n,ax))>.9?side.xz*9.+side.y*9.:vec2(ang*4.,along*9.);',
    '  mat2 rq=mat2(.8,.6,-.6,.8); vec2 q2=rq*q;',
    '  float pits=smoothstep(.66,.86,vn(q2*2.3+vn(q*1.3)*1.5))*.8+smoothstep(.72,.9,vn(rq*q2*6.1+3.))*.5;',
    '  vec3 alb=mix(vec3(.44,.29,.16),vec3(.64,.47,.29),fbm(q*1.7));',
    '  alb*=1.-pits*.45;',
    '  float top=smoothstep(.6,.95,dot(n,vec3(0,1,0)));',
    '  alb=mix(alb,vec3(.55,.52,.47),top*uDust*.7*(.6+.4*vn(q*5.)));',
    '  vec3 L=KEY*max(dot(n,LDIR),0.)*.55+FILLC*max(dot(n,FDIR),0.)*1.2+vec3(.05,.04,.03);',
    '  float rim=pow(1.-max(dot(n,-rd),0.),3.);',
    '  return alb*L+KEY*.04*rim;',
    '}',

    'float prints(float th,float y,out float area){',
    '  float m=0.; area=0.;',
    '  for(int i=0;i<8;i++){ if(i>=uPrN) break; vec4 P=uPr[i];',
    '    vec2 d=vec2(wrapA(th-P.x)*RO,y-P.y); float cs=cos(P.z),sn=sin(P.z); d=vec2(cs*d.x-sn*d.y,sn*d.x+cs*d.y);',
    '    vec2 e=d/vec2(.15,.21); float r=length(e);',
    '    if(r<1.15){ float fall=smoothstep(1.05,.45,r); float ridge=.5+.5*sin(r*58.+vn(e*2.5)*6.+e.x*4.);',
    '      m=max(m,fall*(.35+.65*ridge)*P.w); area=max(area,fall*P.w);} }',
    '  return m;',
    '}',

    'float residue(float y,float th){',
    '  if(y<uFill||y>FULL+.01) return 0.;',
    '  float k=(FULL-y)/(FULL-EMPTY)*30.+vn(vec2(th*5.,y*2.))*.7;',
    '  float dy=abs(fract(k/2.5+.5)-.5)*2.5*(FULL-EMPTY)/30.;',
    '  float line=exp(-dy*dy/.00004)*(.7+.6*vn(vec2(th*30.,k)));',
    '  float film=.16+.2*fbm(vec2(th*6.,y*9.));',
    '  return (film*.8+line*1.6)*smoothstep(uFill,uFill+.03,y)*(.25+uDry);',
    '}',

    'vec4 card(vec3 o,vec3 d,out float t){',
    '  vec3 n=vec3(sin(CANG),0.,cos(CANG)); vec3 u=vec3(cos(CANG),0.,-sin(CANG));',
    '  float dn=dot(d,n); t=-1.; if(abs(dn)<1e-4) return vec4(0);',
    '  float tt=-dot(o,n)/dn; if(tt<1e-4) return vec4(0);',
    '  vec3 p=o+d*tt; float x=dot(p,u)-CX;',
    '  vec2 uv=vec2(x/CW+.5,(CY1-p.y)/(CY1-CY0));',
    '  if(uv.x<0.||uv.x>1.||uv.y<0.||uv.y>1.) return vec4(0);',
    '  vec2 e=min(uv,1.-uv); float deckle=vn(uv*vec2(60.,70.))*.008+.002;',
    '  float alpha=smoothstep(deckle,deckle+.006,min(e.x,e.y)); if(alpha<=0.) return vec4(0);',
    '  t=tt; bool back=dn>0.;',
    '  vec3 tex=texture(uCard,vec2(back?1.-uv.x:uv.x,uv.y)).rgb;',
    '  vec3 paper=vec3(.94,.9,.82);',
    '  if(back) tex=mix(paper,tex,.12);',
    '  float sub=step(p.y-dot(uSlosh,p.xz),uFill);',
    '  float dryHere=clamp(mix(uDry*.55,uDry*1.1+.25,1.-sub),0.,1.);',
    '  float tide=exp(-pow((p.y-uFill)/.025,2.))*uDry;',
    '  vec3 c=desat(tex,dryHere*.85)*mix(vec3(1),vec3(.9,.76,.55),dryHere);',
    '  vec2 cw=uv*vec2(5.,6.)+vec2(vn(uv*9.),vn(uv*9.+4.))*.8; float cr=smoothstep(.03,.0,vedge(cw))*smoothstep(.55,.95,dryHere)*smoothstep(.35,.75,vn(uv*4.+2.));',
    '  c*=1.-cr*.55; c*=1.-tide*.35;',
    '  c*=1.-.35*smoothstep(.06,0.,min(e.x,e.y))*dryHere;',
    '  float lit=.55+.45*abs(dot(n,LDIR));',
    '  vec3 light=KEY*.16*lit+FILLC*.9+vec3(.05,.04,.03);',
    '  vec3 col=c*light;',
    '  col+=tex*uGlow*.55*(1.-dryHere)*(back?.25:1.);',
    '  col*=mix(vec3(1),vec3(1.,.9,.6),sub*(1.-uDry)*.35);',
    '  return vec4(col,alpha);',
    '}',

    'vec3 sediment(vec3 p,bool underside){',
    '  vec2 q=p.xz; float r2=dot(q,q)/(RI*RI);',
    '  float g=vn(q*48.)*.5+vn(q*13.)*.5;',
    '  vec3 fresh=mix(vec3(.08,.07,.035),vec3(.2,.16,.08),g)*(1.-.4*r2);',
    '  float crack=smoothstep(.035,0.,vedge(q*3.1+vec2(vn(q*5.),vn(q*5.+9.))*.9+3.))*(.55+.45*vn(q*9.));',
    '  vec3 crust=mix(vec3(.3,.25,.18),vec3(.42,.36,.27),g)*(1.-crack*.7);',
    '  vec3 c=mix(fresh,crust,smoothstep(.55,.95,uDry));',
    '  c*=1.+uSwirl*.6*vn(vec2(atan(q.y,q.x)*3.+uSwirlA*2.,r2*6.));',
    '  float glint=step(.985,h12(floor(q*120.)))*(1.-uDry);',
    '  vec3 light=KEY*.22*(1.-.5*r2)+FILLC*.6+vec3(.03);',
    '  if(underside) light*=.35;',
    '  return c*light+glint*KEY*.08;',
    '}',

    'vec3 shade(vec3 ro,vec3 rd){',
    '  float tB=rd.y<0.?-ro.y/rd.y:1e9;',
    '  vec4 hc=cIntersect(ro,rd,uCA,uCB,CR); float tC=hc.x>0.?hc.x:1e9;',
    '  vec3 o=uJW2L*(ro-uJP), d=uJW2L*rd;',
    '  mat3 L2W=transpose(uJW2L);',
    '  float tJ=1e9; int part=-1;',
    '  { float a=max(dot(d.xz,d.xz),1e-6), b=dot(o.xz,d.xz), c=dot(o.xz,o.xz)-RO*RO, h=b*b-a*c;',
    '    if(h>0.){ float t=(-b-sqrt(h))/a; float y=o.y+t*d.y; if(t>1e-3&&y>0.&&y<JH){tJ=t;part=0;} }',
    '    if(d.y<0.){ float t=(JH-o.y)/d.y; vec2 q=o.xz+t*d.xz; float r=length(q); if(t>1e-3&&t<tJ&&r<RO){tJ=t;part=r>RI?1:2;} }',
    '    if(d.y>0.){ float t=-o.y/d.y; vec2 q=o.xz+t*d.xz; if(t>1e-3&&t<tJ&&dot(q,q)<RO*RO){tJ=t;part=3;} } }',
    '  if(tC<tJ&&tC<tB) return cork(ro+rd*tC,hc.yzw,rd);',
    '  if(part<0) return background(ro,rd,false);',
    '  if(tB<tJ) return background(ro,rd,true);',

    '  vec3 col=vec3(0), thr=vec3(1);',
    '  vec3 p=o+d*tJ; int m=1; bool wet=false;',
    '  if(part==2){ m=2; if(uCorkSeat<JH){ return cork(ro+rd*tJ,vec3(0,1,0),rd); } }',
    '  else {',
    '    vec3 n=part==0?vec3(p.x,0.,p.z)/RO:(part==1?vec3(0,1,0):vec3(0,-1,0));',
    '    if(part==0){ n=normalize(n+vec3(0,1,0)*smoothstep(JH-.09,JH,p.y)*.6-vec3(0,1,0)*smoothstep(.12,0.,p.y)*.3); }',
    '    float th=atan(p.z,p.x);',
    '    if(part==0){ vec2 luv; float lm=labelMask(th,p.y,luv);',
    '      if(lm>0.){',
    '        vec3 tex=texture(uLab,luv).rgb;',
    '        float stain=smoothstep(.55,.8,fbm(luv*vec2(5.,4.)+3.))*uWear;',
    '        float ring=exp(-pow((fbm(luv*3.+9.)-.52)/.02,2.))*uWear;',
    '        tex*=mix(vec3(1),vec3(.86,.74,.55),stain*.7); tex*=1.-ring*.25;',
    '        tex=mix(tex,vec3(.78,.74,.66),uDust*.35);',
    '        vec3 nw=L2W*n;',
    '        vec3 light=KEY*(max(dot(nw,LDIR),0.)*.5+.12)+FILLC*(max(dot(nw,FDIR),0.)*1.7)+vec3(.06,.05,.04);',
    '        float edge=smoothstep(.0,.05,min(min(luv.x,1.-luv.x),min(luv.y,1.-luv.y)));',
    '        col+=thr*lm*tex*light*(.75+.25*edge);',
    '        thr*=1.-lm; if(lm>.99) return col; } }',
    '    float cosi=max(dot(-d,n),0.);',
    '    float F=.04+.96*pow(1.-cosi,5.);',
    '    float area=0., pm=part==0?prints(th,p.y,area):0.;',
    '    vec3 nr=n; if(pm>0.){ nr=normalize(n+vec3(vn(vec2(th*90.,p.y*90.))-.5,0.,vn(vec2(p.y*90.,th*90.))-.5)*pm*.35); }',
    '    vec3 refl=env(L2W*reflect(d,nr),true);',
    '    refl=mix(refl,vec3(.045,.028,.017),smoothstep(-.55,-.75,(L2W*reflect(d,nr)).y));',
    '    refl=mix(refl,refl*.45+vec3(.05,.042,.034),pm*.75);',
    '    float dust=uDust*(.3+.7*fbm(vec2(th*14.,p.y*9.)))*(.55+.45*smoothstep(0.,JH,p.y))*(1.-.9*area);',
    '    if(part==1) dust=uDust*.9;',
    '    float spk=step(.9985,h12(floor(vec2(th*220.,p.y*220.))))*uDust;',
    '    vec2 guv; float glue=0.;',
    '    if(part==0){ float gm=labelMask(th,p.y,guv); guv=clamp(guv,-.2,1.2);',
    '      float halo=smoothstep(.06,0.,max(max(-guv.x,guv.x-1.),max(-guv.y,guv.y-1.))*LW)*(1.-gm);',
    '      glue=halo*(.4+.6*fbm(guv*vec2(20.,3.)))*(.35+uWear*.65); }',
    '    col+=thr*F*refl*(1.-dust*.5);',
    '    thr*=1.-F;',
    '    col+=thr*(dust*dust*.9+dust*.25+spk*.8)*(KEY*.03+vec3(.045,.04,.034));',
    '    col+=thr*(pm*.75+area*.25)*vec3(.2,.18,.155)*(.6+.4*F*8.); thr*=1.-pm*.15;',
    '    thr*=(1.-dust*.5)*mix(vec3(1),vec3(.92,.82,.58),glue*.6);',
    '    col+=thr*glue*vec3(.04,.03,.015);',
    '    d=refract(d,n,1./1.5);',
    '  }',

    '  for(int it=0;it<10;it++){',
    '    if(m==1){',
    '      o=p; float a=max(dot(d.xz,d.xz),1e-6), b=dot(o.xz,d.xz);',
    '      float c=dot(o.xz,o.xz)-RO*RO, h=max(b*b-a*c,0.);',
    '      float tO=(-b+sqrt(h))/a; int nx=0; float tm=tO;',
    '      float c2=dot(o.xz,o.xz)-RI*RI, h2=b*b-a*c2;',
    '      if(h2>0.&&c2>0.){ float t=(-b-sqrt(h2))/a; float y=o.y+t*d.y; if(t>1e-4&&t<tm&&y>BOT&&y<JH){tm=t;nx=1;} }',
    '      if(d.y>0.){ float t=(JH-o.y)/d.y; if(t>1e-4&&t<tm){tm=t;nx=2;} }',
    '      if(d.y<0.){ float t=-o.y/d.y; if(t>1e-4&&t<tm){tm=t;nx=3;} }',
    '      if(d.y>0.&&o.y<BOT){ float t=(BOT-o.y)/d.y; vec2 q=o.xz+t*d.xz; if(t>1e-4&&t<tm&&dot(q,q)<RI*RI){tm=t;nx=4;} }',
    '      p=o+d*tm; thr*=exp(-SIGG*tm);',
    '      if(nx==4){ col+=thr*sediment(p,true); return col; }',
    '      if(nx==1){',
    '        float th=atan(p.z,p.x); float r=residue(p.y,th);',
    '        thr*=mix(vec3(1),vec3(.74,.62,.44),clamp(r,0.,1.)*.75); col+=thr*r*vec3(.03,.024,.016);',
    '        wet=p.y-dot(uSlosh,p.xz)<uFill;',
    '        vec3 n=normalize(vec3(p.x,0.,p.z));',
    '        vec3 nd=refract(d,n,1.5/(wet?1.33:1.));',
    '        if(dot(nd,nd)<.5){ d=reflect(d,n); } else { d=nd; m=2; }',
    '        continue;',
    '      }',
    '      vec3 n=nx==0?-normalize(vec3(p.x,0.,p.z)):(nx==2?vec3(0,-1,0):vec3(0,1,0));',
    '      if(nx==0){ vec2 luv; float lm=labelMask(atan(p.z,p.x),p.y,luv);',
    '        if(lm>.5){ vec3 back=vec3(.8,.75,.64)*(KEY*.1+FILLC*.5+vec3(.04)); back*=1.-.2*texture(uLab,vec2(luv.x,luv.y)).r; col+=thr*back*.6; return col; } }',
    '      vec3 nd=refract(d,n,1.5);',
    '      if(dot(nd,nd)<.5){ d=reflect(d,n); continue; }',
    '      col+=thr*background(uJP+L2W*p,L2W*nd,true);',
    '      return col;',
    '    } else {',
    '      o=p;',
    '      float a=max(dot(d.xz,d.xz),1e-6), b=dot(o.xz,d.xz), c=dot(o.xz,o.xz)-RI*RI, h=max(b*b-a*c,0.);',
    '      float tm=(-b+sqrt(h))/a; int nx=0;',
    '      { float y=o.y+tm*d.y; if(y<BOT||y>JH) tm=1e9; }',
    '      if(d.y<0.){ float t=(BOT-o.y)/d.y; if(t>1e-4&&t<tm){tm=t;nx=1;} }',
    '      float top=uCorkSeat<JH?uCorkSeat:JH;',
    '      if(d.y>0.){ float t=(top-o.y)/d.y; if(t>1e-4&&t<tm){tm=t;nx=2;} }',
    '      float fo=o.y-dot(uSlosh,o.xz)-uFill, fd=d.y-dot(uSlosh,d.xz);',
    '      if(abs(fd)>1e-5){ float t=-fo/fd; if(t>2e-4&&t<tm){ vec3 q=o+d*t; if(dot(q.xz,q.xz)<RI*RI&&q.y>BOT){tm=t;nx=3;} } }',
    '      float tc; vec4 cc=card(o,d,tc); if(tc>0.&&tc<tm){tm=tc;nx=4;}',
    '      vec3 seg0=o;',
    '      p=o+d*tm;',
    '      if(wet){',
    '        vec3 sig=mix(vec3(.04,.11,.5),vec3(.12,.24,.62),uDry);',
    '        thr*=exp(-sig*tm);',
    '        col+=thr*vec3(1.,.72,.3)*uGlow*tm*.09;',
    '        float sp=0.;',
    '        for(int k=0;k<3;k++){ vec3 s=seg0+d*tm*(float(k)+.5)/3.; float ang=atan(s.z,s.x)+uSwirlA*(1.4-length(s.xz));',
    '          float rr=length(s.xz); float v=vn(vec2(ang*7.,s.y*9.-uSwirlA*.6)+rr*13.); sp+=smoothstep(.86,.97,v); }',
    '        col+=thr*sp*uSwirl*vec3(.5,.42,.25)*.06*(1.-uDry);',
    '      }',
    '      if(nx==4){ col+=thr*cc.rgb*cc.a; if(cc.a>.99) return col; thr*=1.-cc.a; continue; }',
    '      if(nx==1){ col+=thr*sediment(p,false); return col; }',
    '      if(nx==2){ if(uCorkSeat<JH){ col+=thr*cork(uJP+L2W*p,L2W*vec3(0,-1,0),L2W*d)*.4; return col; }',
    '        col+=thr*background(uJP+L2W*p,L2W*d,true); return col; }',
    '      if(nx==3){',
    '        vec3 ns=normalize(vec3(-uSlosh.x,1.,-uSlosh.y));',
    '        if(uRipple>.01){ ns=normalize(ns+vec3(sin(p.x*19.+uTime*7.),0.,cos(p.z*17.-uTime*6.))*.05*uRipple); }',
    '        float rr=length(p.xz); float men=smoothstep(RI-.06,RI,rr);',
    '        col+=thr*men*(1.-uDry)*vec3(.12,.1,.07);',
    '        bool down=fd<0.;',
    '        vec3 N=down?ns:-ns;',
    '        vec3 nd=refract(d,N,down?1./1.33:1.33);',
    '        if(dot(nd,nd)<.5){ d=reflect(d,N); col+=thr*vec3(.06,.05,.035); }',
    '        else { d=nd; wet=down; float F=.02+.98*pow(1.-abs(dot(d,N)),5.); col+=thr*F*vec3(.25,.2,.14)*(1.-uDry); }',
    '        continue;',
    '      }',
    '      float th=atan(p.z,p.x); float r=residue(p.y,th);',
    '      thr*=mix(vec3(1),vec3(.74,.62,.44),clamp(r,0.,1.)*.75); col+=thr*r*vec3(.03,.024,.016);',
    '      vec3 n=-normalize(vec3(p.x,0.,p.z));',
    '      d=refract(d,n,(wet?1.33:1.)/1.5); m=1;',
    '    }',
    '  }',
    '  return col;',
    '}',

    'vec3 aces(vec3 x){return clamp((x*(2.51*x+.03))/(x*(2.43*x+.59)+.14),0.,1.);}',
    'void main(){',
    '  vec2 uv=(gl_FragCoord.xy-.5*uRes)/uRes.y;',
    '  vec3 rd=normalize(uCamM*vec3(uv*2.*uTv,1.));',
    '  vec3 c=shade(uCam,rd);',
    '  vec2 v=gl_FragCoord.xy/uRes-.5;',
    '  c*=1.-.55*dot(v*vec2(.9,1.1),v*vec2(.9,1.1));',
    '  c=aces(c*1.08);',
    '  c=pow(c,vec3(1./2.2));',
    '  c+=(h12(gl_FragCoord.xy)-.5)/255.;',
    '  outColor=vec4(c,1.);',
    '}'
  ].join('\n');

  /* ---------- renderer ---------- */

  var gl = null, prog = null, U = {}, labTex = null, cardTex = null, labCanvas = null;
  var labKey = '';
  var dpr = Math.min(window.devicePixelRatio || 1, 2);
  var motionScale = dpr > 1.5 ? 0.75 : 1, drawnScale = 1;
  var cssW = 0, cssH = 0, frames = 0, rendererName = null;
  var visible = true, onscreen = true;
  var rafId = 0, timerId = 0, lastT = 0;
  var intervals = [];
  var ready = false;

  function showStill() {
    root.dataset.render = 'still';
    canvas.hidden = true;
    var img = doc.getElementById('still');
    img.alt = 'A still render of a thick glass jar on a workbench, corked, holding a tiny paper website in pale gold fluid, a paper label on the glass.';
    img.src = img.getAttribute('data-src');
    img.hidden = false;
    doc.getElementById('still-note').hidden = false;
    scene.setAttribute('aria-label', img.alt + ' WebGL2 is unavailable, so the jar cannot be turned or uncorked here.');
    uncorkBtn.disabled = true;
    var done = function () { root.dataset.ready = '1'; };
    if (img.complete) done(); else { img.onload = done; img.onerror = done; }
  }

  function initGL() {
    try {
      gl = canvas.getContext('webgl2', { antialias: false, alpha: false, depth: false, stencil: false, powerPreference: 'high-performance', preserveDrawingBuffer: false });
    } catch (e) { gl = null; }
    if (!gl) return false;
    var ext = gl.getExtension('KHR_parallel_shader_compile');
    function sh(type, src) { var s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); return s; }
    var vs = sh(gl.VERTEX_SHADER, VERT), fs = sh(gl.FRAGMENT_SHADER, FRAG);
    prog = gl.createProgram();
    gl.attachShader(prog, vs); gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    var info = gl.getExtension('WEBGL_debug_renderer_info');
    rendererName = info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);

    labCanvas = doc.createElement('canvas');
    labCanvas.width = 640; labCanvas.height = 512;
    var cardCanvas = doc.createElement('canvas');
    cardCanvas.width = 480; cardCanvas.height = 600;
    drawCard(cardCanvas);
    cardTex = makeTex(cardCanvas);
    labTex = makeTex(labCanvas);
    gl.bindVertexArray(gl.createVertexArray());

    var finishLink = function () {
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
        console.warn('specimen: shader failed', gl.getShaderInfoLog(fs), gl.getProgramInfoLog(prog));
        showStill();
        return;
      }
      gl.useProgram(prog);
      ['uRes', 'uCam', 'uCamM', 'uTv', 'uJW2L', 'uJP', 'uCA', 'uCB', 'uFill', 'uDry', 'uDust', 'uGlow', 'uWear', 'uTime', 'uSwirl', 'uSwirlA', 'uRipple', 'uLift', 'uCorkSeat', 'uFocus', 'uSlosh', 'uPr', 'uPrN', 'uLab', 'uCard']
        .forEach(function (n) { U[n] = gl.getUniformLocation(prog, n); });
      gl.uniform1i(U.uLab, 0);
      gl.uniform1i(U.uCard, 1);
      ready = true;
      root.dataset.render = 'webgl';
      wake();
    };
    if (ext) {
      var poll = function () {
        if (gl.isContextLost()) return;
        if (gl.getProgramParameter(prog, ext.COMPLETION_STATUS_KHR)) finishLink();
        else setTimeout(poll, 16);
      };
      poll();
    } else finishLink();
    return true;
  }

  function makeTex(cv) {
    var t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    upload(t, cv);
    return t;
  }
  function upload(t, cv) {
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, cv);
    gl.generateMipmap(gl.TEXTURE_2D);
  }

  function resize() {
    var r = canvas.getBoundingClientRect();
    cssW = r.width; cssH = r.height;
    sizeCanvas(1);
    wake();
  }
  function sizeCanvas(scale) {
    var w = Math.max(1, Math.round(cssW * dpr * scale));
    var h = Math.max(1, Math.round(cssH * dpr * scale));
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    drawnScale = scale;
  }

  var lastFs = null;
  function render() {
    var w = canvas.width, h = canvas.height;
    var fs = frameState(w, h);
    lastFs = fs;
    var key = Math.floor(sim.day) + '|' + sim.stamp;
    if (key !== labKey) { labKey = key; drawLabel(labCanvas, sim.day, sim.stamp); upload(labTex, labCanvas); }

    gl.viewport(0, 0, w, h);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, labTex);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, cardTex);
    gl.uniform2f(U.uRes, w, h);
    gl.uniform3fv(U.uCam, fs.cam);
    gl.uniformMatrix3fv(U.uCamM, false, fs.camM);
    gl.uniform1f(U.uTv, fs.tv);
    gl.uniformMatrix3fv(U.uJW2L, false, fs.jw2l);
    gl.uniform3fv(U.uJP, fs.jarP);
    gl.uniform3fv(U.uCA, fs.cork.a);
    gl.uniform3fv(U.uCB, fs.cork.b);
    var dry = dryness();
    gl.uniform1f(U.uFill, fillFor(sim.day));
    gl.uniform1f(U.uDry, dry);
    gl.uniform1f(U.uDust, dustAmount());
    gl.uniform1f(U.uGlow, 0.9 * (1 - dry) + 0.04);
    gl.uniform1f(U.uWear, clamp(0.25 + sim.age / 40, 0, 1));
    gl.uniform1f(U.uTime, sim.time);
    gl.uniform1f(U.uSwirl, sim.swirl);
    gl.uniform1f(U.uSwirlA, sim.swirlA);
    gl.uniform1f(U.uRipple, sim.ripple);
    gl.uniform1f(U.uLift, sim.lift.x * 0.55);
    gl.uniform1f(U.uCorkSeat, sim.phase === 'sealed' ? G.H - G.CORK_IN : 99);
    gl.uniform1f(U.uFocus, fs.dist);
    gl.uniform2f(U.uSlosh, sim.slosh.x, sim.slosh.z);
    var pr = new Float32Array(32);
    for (var i = 0; i < sim.prints.length; i++) {
      var p = sim.prints[i];
      pr[i * 4] = p.th; pr[i * 4 + 1] = p.y; pr[i * 4 + 2] = p.ang; pr[i * 4 + 3] = p.str;
    }
    gl.uniform4fv(U.uPr, pr);
    gl.uniform1i(U.uPrN, sim.prints.length);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    frames++;
    if (frames === 1) requestAnimationFrame(function () { root.dataset.ready = '1'; });
  }

  // Frame scheduling. While something moves: rAF at the adaptive motion scale.
  // While only the simulated clock runs: a 4 Hz timer. Otherwise nothing.
  // A settled frame is always drawn at the full (capped) pixel ratio.
  function wake() {
    if (!ready || rafId || !visible || !onscreen) return;
    if (timerId) { clearTimeout(timerId); timerId = 0; }
    rafId = requestAnimationFrame(frame);
  }

  function frame(now) {
    rafId = 0;
    var moving = lastT > 0;
    var dt = moving ? Math.min((now - lastT) / 1000, 0.1) : 1 / 60;
    step(dt);
    var anim = animating();
    sizeCanvas(anim ? motionScale : 1);
    render();
    if (moving) adapt(dt);
    syncDom();
    lastT = 0;
    if (!visible || !onscreen) return;
    // A phase change inside step() may already have queued the next frame.
    if (anim || rafId) {
      lastT = now;
      if (!rafId) rafId = requestAnimationFrame(frame);
      return;
    }
    if (clockRunning() && !timerId) timerId = setTimeout(tick, 250);
  }

  function tick() {
    timerId = 0;
    if (!visible || !onscreen) return;
    step(0.25);
    if (rafId) return;
    if (animating()) { wake(); return; }
    sizeCanvas(1);
    render();
    syncDom();
    if (clockRunning()) timerId = setTimeout(tick, 250);
  }

  function adapt(dt) {
    intervals.push(dt);
    if (intervals.length < 24) return;
    var sorted = intervals.slice().sort(function (a, b) { return a - b; });
    var med = sorted[12];
    intervals.length = 0;
    if (med > 0.024 && motionScale > 0.5) motionScale = Math.max(0.5, motionScale * 0.82);
    else if (med < 0.0175 && motionScale < 1) motionScale = Math.min(1, motionScale * 1.12);
  }

  /* ---------- input ---------- */

  var ptr = null;
  function localXY(e) {
    var r = canvas.getBoundingClientRect();
    return { x: (e.clientX - r.left) * canvas.width / r.width, y: (e.clientY - r.top) * canvas.height / r.height, cx: e.clientX, cy: e.clientY };
  }
  function pick(e) {
    if (!lastFs) return { kind: 'none' };
    var q = localXY(e);
    var rd = rayFor(lastFs, q.x, q.y, canvas.width, canvas.height);
    var tc = hitCork(lastFs, lastFs.cam, rd);
    var hj = hitJar(lastFs, lastFs.cam, rd);
    if (tc > 0 && (!hj || tc < hj.t)) return { kind: 'cork' };
    if (hj) return { kind: 'jar', th: hj.th, y: hj.y };
    return { kind: 'none' };
  }

  canvas.addEventListener('pointerdown', function (e) {
    if (!ready || (e.button !== undefined && e.button > 0)) return;
    canvas.setPointerCapture(e.pointerId);
    var hit = pick(e);
    ptr = { id: e.pointerId, x0: e.clientX, y0: e.clientY, x: e.clientX, y: e.clientY, t0: performance.now(), hit: hit, mode: 'pending', hold: 0 };
    if (hit.kind === 'jar') {
      ptr.hold = setTimeout(function () { if (ptr && ptr.mode === 'pending') startLift(1); }, 280);
    }
    sim.dragging = true;
    sim.yawVel = 0;
    canvas.classList.add('is-dragging');
    wake();
  });

  function startLift(amount) {
    ptr.mode = 'lift';
    if (ptr.hit.kind === 'jar') {
      addPrint(ptr.hit.th, ptr.hit.y);
      addPrint(ptr.hit.th + Math.PI * 0.85, ptr.hit.y - 0.25);
    }
    sim.lift.to = amount;
    kick(0.02, 0.06);
    syncDom();
  }

  canvas.addEventListener('pointermove', function (e) {
    if (!ptr) {
      if (e.pointerType === 'mouse' && ready) canvas.classList.toggle('is-over-cork', pick(e).kind === 'cork');
      return;
    }
    if (e.pointerId !== ptr.id) return;
    var dx = e.clientX - ptr.x, dy = e.clientY - ptr.y;
    var tx = e.clientX - ptr.x0, ty = e.clientY - ptr.y0;
    ptr.x = e.clientX; ptr.y = e.clientY;
    if (ptr.mode === 'pending' && Math.hypot(tx, ty) > 6) {
      clearTimeout(ptr.hold);
      if (ptr.hit.kind === 'jar' && ty < -8 && Math.abs(ty) > Math.abs(tx)) startLift(0);
      else ptr.mode = 'orbit';
    }
    if (ptr.mode === 'orbit') {
      var k = 5.5 / Math.max(320, canvas.clientWidth);
      sim.yawTo -= dx * k;
      sim.pitchTo = clamp(sim.pitchTo + dy * 0.004, 0.05, 0.5);
      sim.yawVel = -dx * k * 50;
      if (Math.abs(dx) > 2) kick(dx * 0.0006, 0);
    } else if (ptr.mode === 'lift') {
      sim.lift.to = clamp(-(ty) / 110 + (performance.now() - ptr.t0 > 280 && ptr.hit.kind === 'jar' ? 1 : 0), 0, 1);
      sim.yawTo -= dx * 0.004;
      kick(dx * 0.001, 0);
    }
    wake();
  });

  function endPointer(e) {
    if (!ptr || e.pointerId !== ptr.id) return;
    clearTimeout(ptr.hold);
    if (ptr.mode === 'pending' && ptr.hit.kind === 'cork') toggleCork();
    if (ptr.mode === 'lift') { sim.lift.to = 0; kick(0, -0.05); setTimeout(syncDom, 400); }
    if (ptr.mode !== 'orbit') sim.yawVel = 0;
    if (reduced) sim.yawVel = 0;
    ptr = null;
    sim.dragging = false;
    canvas.classList.remove('is-dragging');
    wake();
  }
  canvas.addEventListener('pointerup', endPointer);
  canvas.addEventListener('pointercancel', endPointer);

  var liftKeyDown = false;
  scene.addEventListener('keydown', function (e) {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    var k = e.key, used = true, stepA = Math.PI / 12;
    if (k === 'ArrowLeft') sim.yawTo += stepA;
    else if (k === 'ArrowRight') sim.yawTo -= stepA;
    else if (k === 'ArrowUp') sim.pitchTo = clamp(sim.pitchTo + 0.06, 0.05, 0.5);
    else if (k === 'ArrowDown') sim.pitchTo = clamp(sim.pitchTo - 0.06, 0.05, 0.5);
    else if (k === 'l' || k === 'L' || k === ' ') {
      if (!e.repeat && !liftKeyDown) {
        liftKeyDown = true;
        if (k === ' ' || !sim.lift.to) { sim.lift.to = 1; gripPrints(); kick(0.02, 0.08); }
        else { sim.lift.to = 0; kick(0, -0.05); }
        syncDom();
      }
    }
    else if (k === 'u' || k === 'U' || k === 'Enter') toggleCork();
    else if (k === 'm' || k === 'M') setMuted(!sim.muted);
    else if (k === ']') scrub(1);
    else if (k === '[') scrub(-1);
    else used = false;
    if (used) { e.preventDefault(); wake(); }
  });
  scene.addEventListener('keyup', function (e) {
    if (e.key === ' ') { sim.lift.to = 0; kick(0, -0.05); syncDom(); wake(); }
    if (e.key === ' ' || e.key === 'l' || e.key === 'L') liftKeyDown = false;
  });
  scene.addEventListener('blur', function () { if (liftKeyDown) { liftKeyDown = false; sim.lift.to = 0; syncDom(); wake(); } });

  function setMuted(m) {
    sim.muted = m;
    audio.setMuted(m);
    syncDom();
  }
  uncorkBtn.addEventListener('click', function () { toggleCork(); });
  muteBtn.addEventListener('click', function () { setMuted(!sim.muted); });
  doc.addEventListener('keydown', function (e) {
    if (e.target === scene || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.target && (e.target.tagName === 'BUTTON' || e.target.tagName === 'A') && (e.key === 'Enter' || e.key === ' ')) return;
    if (e.key === 'm' || e.key === 'M') setMuted(!sim.muted);
  });

  /* ---------- lifecycle ---------- */

  doc.addEventListener('visibilitychange', function () {
    visible = doc.visibilityState === 'visible';
    if (visible) wake();
  });
  if ('IntersectionObserver' in window) {
    new IntersectionObserver(function (entries) {
      onscreen = entries[entries.length - 1].isIntersecting;
      if (onscreen) wake();
    }).observe(canvas);
  }
  canvas.addEventListener('webglcontextlost', function (e) {
    e.preventDefault();
    ready = false;
    if (rafId) cancelAnimationFrame(rafId);
    if (timerId) clearTimeout(timerId);
    showStill();
  });

  window.specimen = {
    inspect: function () {
      return {
        state: sim.phase, corked: isCorked(), day: sim.day, fill: fillFor(sim.day), dust: dustAmount(),
        prints: sim.prints.length, yaw: sim.yaw, pitch: sim.pitch, lift: sim.lift.x, muted: sim.muted,
        reducedMotion: reduced, renderScale: drawnScale, motionScale: motionScale, dpr: dpr, frames: frames,
        webgl: root.dataset.render === 'webgl', renderer: rendererName, audio: audio.info()
      };
    },
    corkPoint: function () { return clientPoint(lastFs && lerp3(lastFs.cork.a, lastFs.cork.b, 0.75)); },
    jarPoint: function () { return clientPoint(lastFs && xform(lastFs.jl2w, lastFs.jarP, [0, 1.05, 0])); }
  };
  function lerp3(a, b, t) { return [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)]; }
  function clientPoint(p) {
    if (!p || !lastFs) return null;
    var s = project(lastFs, p, canvas.width, canvas.height);
    var r = canvas.getBoundingClientRect();
    return { x: r.left + s.x * r.width / canvas.width, y: r.top + s.y * r.height / canvas.height };
  }

  syncDom();
  if (!initGL()) { showStill(); return; }
  resize();
  if ('ResizeObserver' in window) new ResizeObserver(resize).observe(canvas);
  else window.addEventListener('resize', resize);
})();
