/* The specimen: a boidem site kept in a glass jar, in an attic.
   A small hand-written WebGL2 renderer, no dependencies:
     1. room:  the attic (bench, planked gable, roof, pendant lamp) into an HDR target, view depth in alpha;
     2. jar:   the jar is ray-traced analytically; rays leaving the glass sample the room target at the
               point they land on, so the bench and the wall bend behind the glass; dust in the light is
               integrated along each view ray;
     3. motes: dust and glowing motes as additive points;
     4. post:  dual-kawase bloom at half resolution, depth of field, ACES, vignette and grain.
   Everything the visitor sees is derived from the small `sim` object; the DOM carries the title,
   legend and buttons. No network, no storage: this page runs in an opaque origin. */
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

  // Jar-local geometry, in jar radii. The camera looks down local -z when the jar is unturned.
  var G = {
    RO: 1.0, RI: 0.9, H: 2.5, BOT: 0.24,
    CORK_R: 0.885, CORK_IN: 0.34, CORK_OUT: 0.3,
    FULL: 2.02, EMPTY: 0.27,
    LAB_TH: Math.PI / 2 + 0.5, LAB_W: 1.18, LAB_Y0: 0.7, LAB_Y1: 1.66,
    SHEET_W: 1.12, SHEET_Y0: 0.4, SHEET_Y1: 1.82, SHEET_C: [0.16, -0.1],
    CORK_REST: [-2.05, 0.0, -1.25], CORK_REST_TALL: [1.55, 0.0, -2.1]
  };

  // The attic, in world units (jar radii). The bench top is y = 0, the jar stands at the origin.
  var ROOM = {
    WALLZ: -3.4, FRONT: 2.05, RIDGE: 7.4,
    PIVOT: [-0.95, 5.05, -1.35], CORD: 0.95,
    SKY: norm3([0.55, 0.8, 0.24]), FOOT: [-1.25, 0, -1.2]
  };
  ROOM.WIN = (function () {
    var s = ROOM.SKY, f = ROOM.FOOT, t = (ROOM.RIDGE - f[0] - f[1]) / (s[0] + s[1]);
    return [f[0] + s[0] * t, f[1] + s[1] * t, f[2] + s[2] * t];
  })();
  function norm3(a) { var l = Math.hypot(a[0], a[1], a[2]); return [a[0] / l, a[1] / l, a[2] / l]; }

  var SIM = { DAYS: 30, VISIT_S: 150, START_DAY: 13, REVIVE_S: 2.9, SEAL_S: 1.2, BULB_AT: 1.1 };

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
    yaw: 0, pitch: 0.13, yawTo: 0, pitchTo: 0.13, yawVel: 0,   // yaw turns the jar; pitch moves the camera
    lift: { x: 0, v: 0, to: 0 },
    slosh: { x: 0, z: 0, vx: 0, vz: 0 },
    ripple: 0,
    swirl: reduced ? 0 : 0.12,
    swirlA: 0,
    time: 0,
    // The pendant lamp: a damped pendulum. `power` lags `on` like a filament.
    bulb: { on: reduced, power: reduced ? 1 : 0, warm: reduced ? 1 : 0, onAt: reduced ? -9 : -1, ax: 0, az: 0, vx: 0, vz: 0 },
    curl: 0,                     // paper curvature, eased toward curlTarget()
    lantern: reduced ? 0.42 : 0, // the page's own glow after a revive
    riseT: -1,                   // seconds since the motes started rising out of the jar
    prints: [
      { th: G.LAB_TH + 1.15, y: 1.95, ang: 0.6, str: 0.55 },
      { th: G.LAB_TH - 2.4, y: 1.15, ang: -0.3, str: 0.5 }
    ],
    muted: false,
    dragging: false,
    lastInput: 0
  };

  function clamp(x, a, b) { return x < a ? a : x > b ? b : x; }
  function smooth(x) { x = clamp(x, 0, 1); return x * x * (3 - 2 * x); }
  function easeOut(x) { x = clamp(x, 0, 1); return 1 - Math.pow(1 - x, 3); }
  function lerp(a, b, t) { return a + (b - a) * t; }

  function fillFor(day) { return lerp(G.FULL, G.EMPTY, Math.pow(clamp(day / SIM.DAYS, 0, 1), 0.9)); }
  function dryness() { return clamp(sim.day / SIM.DAYS, 0, 1); }
  function dustAmount() { return clamp(0.08 + sim.age / 34, 0, 1); }
  function isCorked() { return PHASES[sim.phase].corked; }
  // Drying paper curls; a revived page lies open.
  function curlTarget() { return isCorked() ? lerp(1.55, 3.65, Math.pow(dryness(), 0.8)) : 0.42; }
  function lanternTarget() { return sim.phase === 'reviving' ? 1 : isCorked() ? 0 : 0.42; }
  sim.curl = curlTarget();

  function enter(phase) {
    sim.phase = phase;
    sim.phaseT = 0;
    if (phase === 'reviving') {
      sim.dayFrom = sim.day;
      sim.stamp = 'revived';
      sim.swirl = 1;
      sim.riseT = reduced ? -1 : 0;
      kick(0.0, 0.16);
      audio.uncork();
    }
    if (phase === 'sealing') audio.recork();
    if (phase === 'sealed') sim.day = Math.min(sim.day, SIM.DAYS);
    if (PHASES[phase].dur === 0 && PHASES[phase].then) finish();
    if (reduced && PHASES[phase].dur > 0) finish();
    if (reduced) { sim.curl = curlTarget(); sim.lantern = lanternTarget(); }
    syncDom();
    wake();
    scheduleClock();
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
    else sim.curl = curlTarget();
    syncDom();
    wake();
  }

  function kick(x, z) {
    if (reduced) return;
    sim.slosh.vx += x;
    sim.slosh.vz += z;
    sim.ripple = 1;
  }

  function switchBulb(on, swing) {
    var B = sim.bulb;
    B.on = on;
    B.onAt = sim.time;
    if (!reduced) { B.vx += swing; B.vz -= swing * 0.35; }
    else { B.power = on ? 1 : 0; B.warm = on ? 1 : 0; }
    audio.click(on);
    syncDom();
    wake();
  }

  function addPrint(th, y) {
    sim.prints.push({ th: th, y: clamp(y, 0.25, 2.4), ang: (Math.random() - 0.5) * 1.4, str: 0.75 + Math.random() * 0.25 });
    if (sim.prints.length > 8) sim.prints.shift();
  }

  function gripPrints() {
    // Thumb toward the viewer, fingers wrapped round the far side.
    var face = lastFs ? Math.atan2(lastFs.jw2l[8], lastFs.jw2l[6]) : Math.PI / 2;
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
      var c = tall ? G.CORK_REST_TALL : G.CORK_REST;
      return { a: [c[0], 0, c[2]], b: [c[0], G.CORK_IN + G.CORK_OUT, c[2]] };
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

  // Filament response after the switch: a stutter, then a warm-up from deep orange.
  function flicker(t) {
    if (t < 0.05) return 0.9;
    if (t < 0.12) return 0.06;
    if (t < 0.17) return 0.7;
    if (t < 0.26) return 0.18;
    return 1;
  }

  function step(dt) {
    var ph = PHASES[sim.phase];
    sim.phaseT += dt;
    sim.time += dt;

    if (sim.phase === 'reviving') {
      var k = smooth((sim.phaseT - 0.35) / (SIM.REVIVE_S - 0.45));
      sim.day = sim.dayFrom * (1 - k);
    }
    if (ph.dur > 0 && sim.phaseT >= ph.dur) finish();

    var B = sim.bulb;
    if (reduced) { B.ax = B.az = B.vx = B.vz = 0; }
    else {
      var w2 = 7.2, damp = 1.35;
      B.vx += (-B.ax * w2 - B.vx * damp) * dt;
      B.vz += (-B.az * w2 - B.vz * damp) * dt;
      B.ax += B.vx * dt;
      B.az += B.vz * dt;
      var target = B.on ? flicker(sim.time - B.onAt) : 0;
      B.power += (target - B.power) * (1 - Math.exp(-dt * (target > B.power ? 40 : 18)));
      B.warm = B.on ? smooth((sim.time - B.onAt - 0.2) / 1.1) : B.warm * Math.exp(-dt * 6);
    }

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
    var sw2 = 38, sdamp = 2.2;
    S.vx += (-(S.x) * sw2 - S.vx * sdamp) * dt;
    S.vz += (-(S.z - tiltEq) * sw2 - S.vz * sdamp) * dt;
    S.x += S.vx * dt;
    S.z += S.vz * dt;
    if (reduced) { S.x = 0; S.z = tiltEq; S.vx = S.vz = 0; }

    sim.ripple *= Math.exp(-dt * 1.4);
    sim.swirl *= Math.exp(-dt * (sim.phase === 'reviving' ? 0.3 : 1.1));
    if (!reduced && sim.swirl < 0.06) sim.swirl = 0.06;
    sim.swirlA += dt * sim.swirl * 1.6;

    var ck = reduced ? 1 : 1 - Math.exp(-dt * (isCorked() ? 0.8 : 1.6));
    sim.curl += (curlTarget() - sim.curl) * ck;
    var lk = reduced ? 1 : 1 - Math.exp(-dt * (sim.phase === 'reviving' ? 2.2 : 0.7));
    sim.lantern += (lanternTarget() - sim.lantern) * lk;
    if (sim.riseT >= 0) { sim.riseT += dt; if (sim.riseT > 9) sim.riseT = -1; }
  }

  // Motion the eye would miss if it stopped: springs, the opening, a revive.
  function animating() {
    var S = sim.slosh, L = sim.lift, B = sim.bulb;
    return sim.dragging || PHASES[sim.phase].dur > 0 ||
      Math.abs(sim.yaw - sim.yawTo) > 1e-4 || Math.abs(sim.pitch - sim.pitchTo) > 1e-4 || sim.yawVel !== 0 ||
      Math.abs(L.x - L.to) > 1e-3 || Math.abs(L.v) > 1e-3 ||
      Math.abs(S.vx) + Math.abs(S.vz) > 2e-3 || Math.abs(S.x) > 2e-3 ||
      sim.ripple > 0.02 || sim.swirl > 0.07 || sim.riseT >= 0 ||
      Math.abs(sim.curl - curlTarget()) > 2e-3 || Math.abs(sim.lantern - lanternTarget()) > 2e-3 ||
      Math.abs(B.ax) + Math.abs(B.az) + Math.abs(B.vx) + Math.abs(B.vz) > 0.01 ||
      Math.abs(B.power - (B.on ? 1 : 0)) > 0.01 || (B.on && B.warm < 0.995);
  }

  // The glass loses one visible day every five seconds. This low-rate clock changes
  // the meniscus and the printed day stamp, then asks for exactly one new frame.
  var clockTimer = 0;
  function scheduleClock() {
    if (clockTimer) { clearTimeout(clockTimer); clockTimer = 0; }
    if (reduced || !ready || !visible || !onscreen || sim.phase !== 'sealed' || sim.day >= SIM.DAYS) return;
    clockTimer = setTimeout(function () {
      clockTimer = 0;
      if (reduced || !visible || !onscreen || sim.phase !== 'sealed' || sim.day >= SIM.DAYS) return;
      sim.day = Math.min(SIM.DAYS, sim.day + SIM.DAYS / (SIM.VISIT_S / 5));
      sim.age += SIM.DAYS / (SIM.VISIT_S / 5);
      sim.curl = curlTarget();
      if (sim.day >= SIM.DAYS) sim.stamp = 'archived';
      syncDom();
      wake();
      scheduleClock();
    }, 5000);
  }

  /* ---------- words ---------- */

  function stageWords() {
    var f = (fillFor(sim.day) - G.EMPTY) / (G.FULL - G.EMPTY);
    if (f > 0.92) return 'full of amber fluid';
    if (f > 0.68) return 'a quarter dry';
    if (f > 0.42) return 'half dry';
    if (f > 0.18) return 'three-quarters dry';
    if (f > 0.03) return 'nearly dry';
    return 'dried out';
  }

  function describe() {
    var dust = dustAmount();
    var parts = ['A thick glass jar on an attic workbench, ' + stageWords()];
    parts.push(isCorked() ? 'corked' : 'uncorked, the cork lying on the bench');
    if (sim.lift.to > 0.5) parts.push('lifted off the bench');
    parts.push(dust > 0.7 ? 'thick with dust' : dust > 0.35 ? 'dusty' : 'lightly dusted');
    if (sim.prints.length) parts.push('fingerprints on the glass');
    var s = parts.join(', ') + '. ';
    s += sim.bulb.on ? 'A bare bulb lights it from behind; a skylight throws a cool shaft across the bench. '
      : 'The lamp is off; only a skylight shaft reaches the bench. ';
    s += 'Inside, a tiny paper website floats in the fluid';
    s += isCorked() ? (sim.day > 18 ? ', curled tight and faded.' : ', gently curled.') : ', unfurled and glowing like a lantern.';
    if (sim.stamp === 'archived') s += ' The label is stamped archived.';
    return s + ' Day ' + Math.floor(sim.day) + ' of 30.';
  }

  var lastStatus = '', lastLabel = '';
  function syncDom() {
    var corked = isCorked();
    setAttr(uncorkBtn, 'aria-pressed', String(!corked));
    var corkLabel = corked ? 'Uncork' : 'Cork';
    if (uncorkBtn.textContent !== corkLabel) uncorkBtn.textContent = corkLabel;
    setAttr(muteBtn, 'aria-pressed', String(sim.muted));
    var label = describe();
    if (root.dataset.render !== 'still' && label !== lastLabel) { scene.setAttribute('aria-label', label); lastLabel = label; }
    var st = 'The jar is ' + stageWords() + ' and ' + (corked ? 'corked' : 'uncorked') + '.';
    if (root.dataset.render !== 'still' && st !== lastStatus) { statusEl.textContent = st; lastStatus = st; }
    if (root.dataset.state !== sim.phase) root.dataset.state = sim.phase;
  }
  function setAttr(el, name, value) { if (el.getAttribute(name) !== value) el.setAttribute(name, value); }

  /* ---------- sound: render one synthetic clip offline, play only after a gesture ---------- */

  var audio = (function () {
    var clip = null, player = null, objectUrl = null, preparing = false, unlocked = false, pendingUncork = false, sliceTimer = 0;
    var scheduled = [], costs = {};

    function envelope(gain, at, peak, attack, decay) {
      gain.gain.setValueAtTime(0.0001, at);
      gain.gain.exponentialRampToValueAtTime(peak, at + attack);
      gain.gain.exponentialRampToValueAtTime(0.0001, at + attack + decay);
    }

    function wav(buffer, done) {
      var samples = buffer.getChannelData(0), bytes = 44 + samples.length * 2;
      var out = new ArrayBuffer(bytes), view = new DataView(out), at = 0;
      function u16(v) { view.setUint16(at, v, true); at += 2; }
      function u32(v) { view.setUint32(at, v, true); at += 4; }
      function str(s) { for (var i = 0; i < s.length; i++) view.setUint8(at++, s.charCodeAt(i)); }
      str('RIFF'); u32(bytes - 8); str('WAVE'); str('fmt '); u32(16); u16(1); u16(1);
      u32(buffer.sampleRate); u32(buffer.sampleRate * 2); u16(2); u16(16); str('data'); u32(samples.length * 2);
      function writeChunk(start) {
        var end = Math.min(start + 4096, samples.length);
        for (var i = start; i < end; i++) {
          var s = clamp(samples[i], -1, 1);
          view.setInt16(at, s < 0 ? s * 32768 : s * 32767, true); at += 2;
        }
        if (end < samples.length) { setTimeout(function () { writeChunk(end); }, 0); return; }
        done(new Blob([out], { type: 'audio/wav' }));
      }
      writeChunk(0);
    }

    function renderClip() {
      if (preparing || clip) return;
      preparing = true;
      var started = performance.now();
      var Offline = window.OfflineAudioContext || window.webkitOfflineAudioContext;
      if (!Offline) { costs.supported = false; preparing = false; return; }
      try {
        var rate = 22050, ctx = new Offline(1, Math.ceil(rate * 3.15), rate);
        var master = ctx.createGain(), comp = ctx.createDynamicsCompressor();
        master.gain.value = 0.72; comp.threshold.value = -14; comp.ratio.value = 4;
        master.connect(comp); comp.connect(ctx.destination);
        var noise = ctx.createBuffer(1, 8192, rate), data = noise.getChannelData(0), seed = 918273;
        for (var i = 0; i < data.length; i++) { seed = (seed * 16807) % 2147483647; data[i] = seed / 1073741823.5 - 1; }
        function noiseSource(at, dur) {
          var src = ctx.createBufferSource(); src.buffer = noise; src.loop = true; src.start(at, 0, dur); return src;
        }
        function pop(at) {
          var osc = ctx.createOscillator(), gain = ctx.createGain();
          osc.frequency.setValueAtTime(720, at); osc.frequency.exponentialRampToValueAtTime(210, at + .07);
          envelope(gain, at, .55, .003, .11); osc.connect(gain); gain.connect(master); osc.start(at); osc.stop(at + .2);
          var src = noiseSource(at, .12), bp = ctx.createBiquadFilter(), ng = ctx.createGain();
          bp.type = 'bandpass'; bp.Q.value = 1.4; bp.frequency.setValueAtTime(1800, at);
          bp.frequency.exponentialRampToValueAtTime(500, at + .06); envelope(ng, at, .7, .002, .06);
          src.connect(bp); bp.connect(ng); ng.connect(master);
          var th = ctx.createOscillator(), tg = ctx.createGain();
          th.frequency.setValueAtTime(140, at); th.frequency.exponentialRampToValueAtTime(55, at + .14);
          envelope(tg, at, .35, .004, .16); th.connect(tg); tg.connect(master); th.start(at); th.stop(at + .25);
        }
        function air(at) {
          var src = noiseSource(at, 1.3), bp = ctx.createBiquadFilter(), hp = ctx.createBiquadFilter(), gain = ctx.createGain();
          bp.type = 'bandpass'; bp.Q.value = .8; bp.frequency.setValueAtTime(380, at);
          bp.frequency.exponentialRampToValueAtTime(2600, at + .22); bp.frequency.exponentialRampToValueAtTime(520, at + 1.2);
          hp.type = 'highpass'; hp.frequency.value = 160; envelope(gain, at, .32, .12, 1.05);
          src.connect(bp); bp.connect(hp); hp.connect(gain); gain.connect(master);
        }
        function ring(at) {
          var partials = [[1172, 1, 2.4], [1176, .6, 2.2], [2741, .5, 1.5], [4523, .28, .9], [6310, .14, .55]];
          for (var i = 0; i < partials.length; i++) {
            var p = partials[i], osc = ctx.createOscillator(), gain = ctx.createGain();
            osc.frequency.value = p[0]; envelope(gain, at, .05 * p[1], .004, p[2]);
            osc.connect(gain); gain.connect(master); osc.start(at); osc.stop(at + p[2] + .1);
          }
        }
        function knock(at, level) {
          var src = noiseSource(at, .08), lp = ctx.createBiquadFilter(), gain = ctx.createGain();
          lp.type = 'lowpass'; lp.frequency.value = 900; envelope(gain, at, .4 * level, .002, .07);
          src.connect(lp); lp.connect(gain); gain.connect(master);
          var osc = ctx.createOscillator(), og = ctx.createGain();
          osc.frequency.setValueAtTime(210, at); osc.frequency.exponentialRampToValueAtTime(120, at + .08);
          envelope(og, at, .25 * level, .003, .09); osc.connect(og); og.connect(master); osc.start(at); osc.stop(at + .15);
        }
        pop(.035); air(.075); ring(.055); knock(1.36, .8); knock(1.58, .35);
        ctx.startRendering().then(function (rendered) {
          wav(rendered, function (wave) {
            try {
              clip = wave; objectUrl = URL.createObjectURL(clip); player = new Audio(objectUrl); player.preload = 'auto';
              player.muted = sim.muted; costs.renderMs = performance.now() - started; costs.bytes = clip.size;
              preparing = false;
              if (pendingUncork && unlocked && !sim.muted) playAll();
            } catch (e) { costs.renderFailed = String(e); preparing = false; }
          });
        }).catch(function (e) { costs.renderFailed = String(e); preparing = false; });
      } catch (e) { costs.renderFailed = String(e); preparing = false; }
    }

    function idlePrepare() {
      if ('requestIdleCallback' in window) requestIdleCallback(renderClip, { timeout: 1800 });
      else setTimeout(renderClip, 0);
    }
    function playAll() {
      if (!player || !unlocked || sim.muted) return;
      try {
        if (sliceTimer) { clearTimeout(sliceTimer); sliceTimer = 0; }
        player.pause(); player.currentTime = 0; player.muted = false;
        var playback = player.play();
        if (playback && playback.catch) playback.catch(function (e) { costs.playFailed = String(e); });
        scheduled.push('offline pop + air + glass ring + cork knocks');
      } catch (e) { costs.playFailed = String(e); }
    }
    function playSlice(start, duration, name) {
      if (!unlocked || sim.muted || !player) return;
      try {
        if (sliceTimer) { clearTimeout(sliceTimer); sliceTimer = 0; }
        player.pause(); player.currentTime = start; player.muted = false;
        var playback = player.play();
        if (playback && playback.catch) playback.catch(function (e) { costs.playFailed = String(e); });
        sliceTimer = setTimeout(function () { player.pause(); sliceTimer = 0; }, duration * 1000);
        scheduled.push(name);
      } catch (e) { costs.playFailed = String(e); }
    }

    return {
      prepare: idlePrepare,
      uncork: function () {
        unlocked = true;
        if (!player) { pendingUncork = true; return; }
        pendingUncork = false;
        playAll();
      },
      recork: function () { playSlice(1.34, .42, 'two soft cork reseat knocks'); },
      click: function () { playSlice(.005, .15, 'short lamp click'); },
      setMuted: function (m) { if (player) player.muted = m; },
      info: function () {
        return { state: !player ? (preparing ? 'preparing' : 'none') : player.paused ? 'ready' : 'playing',
          prepared: !!clip, scheduled: scheduled.slice(), costs: Object.assign({}, costs) };
      }
    };
  })();

  /* ---------- math ---------- */

  // column-major mat3 * vec3
  function mulMV(m, v) {
    return [m[0] * v[0] + m[3] * v[1] + m[6] * v[2], m[1] * v[0] + m[4] * v[1] + m[7] * v[2], m[2] * v[0] + m[5] * v[1] + m[8] * v[2]];
  }
  function mul3(a, b) {
    var r = new Array(9);
    for (var c = 0; c < 3; c++) for (var rr = 0; rr < 3; rr++) {
      r[c * 3 + rr] = a[rr] * b[c * 3] + a[3 + rr] * b[c * 3 + 1] + a[6 + rr] * b[c * 3 + 2];
    }
    return r;
  }
  function transpose(m) { return [m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]]; }
  function xform(m, p, v) { var r = mulMV(m, v); return [r[0] + p[0], r[1] + p[1], r[2] + p[2]]; }
  function sub(a, b) { return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]; }
  function dot(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
  function norm(a) { var l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; }
  function cross(a, b) { return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]; }
  function rotX(a) { var c = Math.cos(a), s = Math.sin(a); return [1, 0, 0, 0, c, s, 0, -s, c]; }
  function rotY(a) { var c = Math.cos(a), s = Math.sin(a); return [c, 0, -s, 0, 1, 0, s, 0, c]; }

  var FOV = 38 * Math.PI / 180;   // about a 35 mm lens, vertically

  // Everything the frame needs, computed once and shared by the shaders and the picker.
  function frameState(w, h) {
    var aspect = w / h;
    var tv = Math.tan(FOV / 2);
    var tall = aspect < 1;
    // Fit the jar and its cork by height, or by width on narrow frames.
    var dist = Math.max(3.0 / (0.6 * 2 * tv), 2.0 / (0.7 * 2 * tv * aspect));
    // Wide frames: the jar sits right of centre, under the lamp's light.
    var offX = aspect > 1.2 ? Math.min(0.36, 0.275 + (aspect - 1.2) * 0.125) : 0.1;
    var offY = tall ? 0.14 : 0.13;
    var target = [-offX * 2 * dist * tv * aspect * 0.5, 1.42 + offY * 2 * dist * tv * 0.5, 0];
    var cp = Math.cos(sim.pitch);
    var az = tall ? -0.34 : -0.4;
    var cam = [target[0] + dist * Math.sin(az) * cp, target[1] + dist * Math.sin(sim.pitch), target[2] + dist * Math.cos(az) * cp];
    var fwd = norm(sub(target, cam));
    var right = norm(cross(fwd, [0, 1, 0]));
    var up = cross(right, fwd);
    var camM = [right[0], right[1], right[2], up[0], up[1], up[2], fwd[0], fwd[1], fwd[2]];

    var lift = sim.lift.x;
    // Lean toward the viewer while lifted, as a hand would tip it; turn about the jar's own axis.
    var jl2w = mul3(rotX(lift * 0.07), rotY(-sim.yaw));
    var jarP = [0, lift * 0.55, 0];
    var cork = corkPose(jl2w, jarP, tall);

    var B = sim.bulb;
    var sway = reduced ? [0, 0] : [Math.sin(sim.time * 0.83) * 0.012, Math.sin(sim.time * 0.61 + 1.3) * 0.01];
    var ax = norm([Math.tan(B.ax * 1.05 + sway[0]), -1, Math.tan(B.az * 1.05 + sway[1])]);
    var P = ROOM.PIVOT;
    var bulb = [P[0] + ax[0] * ROOM.CORD, P[1] + ax[1] * ROOM.CORD, P[2] + ax[2] * ROOM.CORD];
    var focus = Math.hypot(cam[0], cam[1] - 1.2, cam[2]);
    return {
      cam: cam, camM: camM, tv: tv, aspect: aspect, jarP: jarP, jl2w: jl2w, jw2l: transpose(jl2w),
      cork: cork, dist: dist, focus: focus, bulb: bulb, bulbAx: ax
    };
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

  function hitBulb(fs, ro, rd) {
    // Generous: the bulb and its small socket are easy to select.
    var oc = sub(ro, fs.bulb), b = dot(oc, rd), c = dot(oc, oc) - 0.6 * 0.6;
    return b * b - c > 0 ? -b - Math.sqrt(b * b - c) : -1;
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
    for (var i = 0; i < 360; i++) {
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
    var pad = 28, ink = '#293a33', rust = '#a95638', paper = '#eadfc7', gold = '#c6a55f';
    var g = c.createLinearGradient(0, 0, W, H);
    g.addColorStop(0, '#f0e6d2'); g.addColorStop(1, paper);
    c.fillStyle = g; c.fillRect(0, 0, W, H);
    c.fillStyle = 'rgba(88,64,37,.11)'; c.fillRect(0, 0, W, 5);
    c.fillStyle = ink; c.fillRect(pad, 24, W - pad * 2, 39);
    c.fillStyle = gold; c.beginPath(); c.arc(pad + 18, 43, 5, 0, Math.PI * 2); c.fill();
    c.fillStyle = '#f1e8d4'; c.font = '600 14px ' + TYPE; c.textAlign = 'left';
    c.fillText('MOSS & MARGIN', pad + 31, 48);
    c.textAlign = 'right'; c.fillStyle = 'rgba(241,232,212,.78)'; c.font = '12px ' + TYPE;
    c.fillText('FIELD NOTES   /   01', W - pad - 9, 47);

    // A tiny landing page, printed in mineral ink on warm stock.
    c.fillStyle = rust; c.fillRect(pad, 78, W - pad * 2, 177);
    c.fillStyle = 'rgba(45,37,28,.16)'; c.fillRect(pad, 249, W - pad * 2, 6);
    c.textAlign = 'left'; c.fillStyle = '#f1e7d2';
    c.font = 'italic 400 52px ' + SERIF; c.fillText('Hello,', pad + 18, 146);
    c.font = 'italic 400 34px ' + SERIF; c.fillText('still here.', pad + 21, 193);
    c.fillStyle = 'rgba(241,231,210,.8)'; c.font = '12px ' + TYPE;
    c.fillText('A SMALL PLACE TO TAKE ROOT', pad + 22, 225);
    var sx = W - pad - 74, sy = 163;
    c.strokeStyle = ink; c.lineWidth = 3; c.beginPath();
    c.moveTo(sx - 26, sy + 38); c.quadraticCurveTo(sx - 17, sy + 3, sx - 6, sy - 2);
    c.moveTo(sx + 5, sy + 39); c.quadraticCurveTo(sx + 10, sy + 6, sx + 24, sy - 7); c.stroke();
    c.fillStyle = '#596d4c';
    [[-14, 17, -25, 2], [-8, 8, 4, -10], [12, 13, 26, -2], [17, 3, 31, -15]].forEach(function (v) {
      c.beginPath(); c.ellipse(sx + v[0], sy + v[1], 5, 12, v[2] * .04, 0, Math.PI * 2); c.fill();
    });

    c.fillStyle = ink; c.font = '600 15px ' + SERIF; c.fillText('A little light, kept close.', pad, 287);
    c.fillStyle = 'rgba(41,58,51,.68)';
    c.fillRect(pad, 302, W - pad * 2, 5); c.fillRect(pad, 315, W - pad * 2 - 54, 5); c.fillRect(pad, 328, W - pad * 2 - 88, 5);
    c.fillStyle = rust; c.fillRect(pad, 354, 116, 63);
    c.fillStyle = gold; c.fillRect(pad + 126, 354, 116, 63);
    c.fillStyle = '#74806a'; c.fillRect(pad + 252, 354, 116, 63);
    c.fillStyle = 'rgba(41,58,51,.78)'; c.font = '11px ' + TYPE; c.textAlign = 'left';
    c.fillText('GROW / 01', pad + 8, 385); c.fillText('KEEP / 02', pad + 134, 385); c.fillText('RETURN / 03', pad + 260, 385);
    c.fillStyle = ink; c.fillRect(pad, 445, W - pad * 2, 2);
    c.fillStyle = 'rgba(41,58,51,.7)';
    c.fillRect(pad, 463, W - pad * 2 - 24, 4); c.fillRect(pad, 476, W - pad * 2 - 72, 4);
    c.fillRect(pad, 489, W - pad * 2 - 112, 4);
    c.textAlign = 'right'; c.fillStyle = ink; c.font = '11px ' + TYPE;
    c.fillText('MOSSANDMARGIN / 2026', W - pad, H - 27);
  }

  /* ---------- shaders ---------- */

  function f(n) { var s = String(+n.toFixed(5)); return s.indexOf('.') < 0 && s.indexOf('e') < 0 ? s + '.0' : s; }
  function v3(a) { return 'vec3(' + f(a[0]) + ',' + f(a[1]) + ',' + f(a[2]) + ')'; }

  var VERT = '#version 300 es\nvoid main(){vec2 p=vec2(float((gl_VertexID<<1)&2),float(gl_VertexID&2));gl_Position=vec4(p*2.-1.,0.,1.);}';

  // Shared by every scene shader: the frame's uniforms, the room's constants and its lights.
  function common(hdr) {
    return `#version 300 es
precision highp float; precision highp int;
#define HDR ${hdr ? 1 : 0}
uniform vec2 uRes; uniform vec3 uCam; uniform mat3 uCamM; uniform float uTv;
uniform mat3 uJW2L; uniform vec3 uJP; uniform vec3 uCA; uniform vec3 uCB;
uniform float uFill, uDry, uDust, uGlow, uWear, uTime, uSwirl, uSwirlA, uRipple, uLift, uCorkSeat, uFocus;
uniform float uCurl, uLantern, uCaus, uSky, uPow, uRise, uDof;
uniform vec2 uSlosh;
uniform vec3 uBulb, uBulbAx, uBulbC, uPivot;
uniform vec4 uPr[8]; uniform int uPrN;
#define PI 3.14159265
const float RO=${f(G.RO)}, RI=${f(G.RI)}, JH=${f(G.H)}, BOT=${f(G.BOT)}, CR=${f(G.CORK_R)};
const float FULL=${f(G.FULL)}, EMPTY=${f(G.EMPTY)};
const float LTH=${f(G.LAB_TH)}, LW=${f(G.LAB_W)}, LY0=${f(G.LAB_Y0)}, LY1=${f(G.LAB_Y1)};
const float SW=${f(G.SHEET_W)}, SY0=${f(G.SHEET_Y0)}, SY1=${f(G.SHEET_Y1)}; const vec2 SC=vec2(${f(G.SHEET_C[0])},${f(G.SHEET_C[1])});
const float WALLZ=${f(ROOM.WALLZ)}, FRONT=${f(ROOM.FRONT)}, RIDGE=${f(ROOM.RIDGE)};
const vec3 SKYD=${v3(ROOM.SKY)}, WC=${v3(ROOM.WIN)};
const vec2 WH=vec2(.58,.44);
const vec3 FDIR=vec3(.7682,.3585,.5302);
const vec3 FILLC=vec3(.30,.40,.58)*.48;
const vec3 SKYC=vec3(.62,.76,1.)*3.1;
const vec3 AMB=vec3(.010,.009,.009);
const vec3 SIGG=vec3(.24,.48,.82);
float h12(vec2 p){vec3 q=fract(vec3(p.xyx)*.1031);q+=dot(q,q.yzx+33.33);return fract((q.x+q.y)*q.z);}
float vn(vec2 p){vec2 i=floor(p),u=fract(p);u=u*u*(3.-2.*u);return mix(mix(h12(i),h12(i+vec2(1,0)),u.x),mix(h12(i+vec2(0,1)),h12(i+vec2(1,1)),u.x),u.y);}
float fbm(vec2 p){float a=.5,s=0.;for(int i=0;i<4;i++){s+=a*vn(p);p=p*2.03+17.1;a*=.5;}return s;}
float wrapA(float a){return mod(a+PI,2.*PI)-PI;}
vec3 desat(vec3 c,float k){return mix(c,vec3(dot(c,vec3(.3,.59,.11))),k);}
#if HDR
vec3 enc(vec3 c){return c;} vec3 dec(vec3 c){return c;} float encD(float d){return d;} float decD(float d){return d;}
#else
vec3 enc(vec3 c){return c/(1.+c);} vec3 dec(vec3 c){return c/max(1.-c,1e-3);}
float encD(float d){return log2(1.+clamp(d,0.,64.))/log2(65.);}
float decD(float d){return exp2(clamp(d,0.,1.)*log2(65.))-1.;}
#endif

// A naked warm bulb with only a small ceramic socket at the cord.
vec3 bulbAt(vec3 p,out vec3 l){
  vec3 v=uBulb-p; float d2=dot(v,v); l=v*inversesqrt(d2);
  float c=dot(-l,uBulbAx);
  float spot=smoothstep(.58,.86,c); spot*=spot;
  spot+=.012*smoothstep(-.1,.5,c);
  return uBulbC*spot/(d2+.3);
}
// The skylight: follow the light back to the right-hand roof and ask whether it came through the window.
float shaftAt(vec3 p){
  float t=(RIDGE-p.x-p.y)/(SKYD.x+SKYD.y);
  if(t<0.) return 0.;
  vec3 q=p+SKYD*t;
  vec2 e=abs(vec2((q.y-WC.y)*1.41421,q.z-WC.z))-WH;
  float soft=.06+.05*t;
  return smoothstep(soft,-soft,max(e.x,e.y));
}
// The revived page glows through the glass and warms the bench around it.
vec3 lanternAt(vec3 p,out vec3 l){
  vec3 v=uJP+vec3(0,1.1,0)-p; float d2=dot(v,v); l=v*inversesqrt(d2);
  return vec3(1.,.52,.17)*uLantern*2.6/(d2+.5);
}

vec3 env(vec3 d){
  vec3 c=mix(vec3(.004,.003,.0026),vec3(.014,.010,.008),smoothstep(-.3,.5,d.y));
  vec3 bd=normalize(uBulb-vec3(0,1.2,0)); float b=max(dot(d,bd),0.);
  c+=uBulbC*(smoothstep(.9975,.9992,b)*1.4+pow(b,90.)*.08);
  vec3 sd=normalize(WC-vec3(0,1.2,0)); float s=max(dot(d,sd),0.);
  c+=SKYC*uSky*(smoothstep(.975,.988,s)*1.6+pow(s,24.)*.05);
  // Two studio cards out of frame: cool fill from front-right, warm rim from back-left.
  float az=atan(d.x,d.z);
  float lit=.04+.96*uPow;
  c+=vec3(.82,.9,1.)*4.2*lit*smoothstep(.17,.09,abs(wrapA(az-.48)))*smoothstep(-.3,-.05,d.y)*smoothstep(.8,.5,d.y);
  c+=vec3(1.,.68,.38)*3.1*lit*smoothstep(.06,.025,abs(wrapA(az+2.3)))*smoothstep(-.25,0.,d.y)*smoothstep(.7,.4,d.y);
  return c;
}

float labelMask(float th,float y,out vec2 uv){
  float du=wrapA(th-LTH); uv=vec2(.5-du/LW,(LY1-y)/(LY1-LY0));
  vec2 e=min(uv,1.-uv);
  float n=vn(uv*vec2(38.,30.))*.012+vn(uv*vec2(7.,6.))*.02;
  float peel=uWear*.06*smoothstep(.15,0.,length(vec2(1.-uv.x,uv.y)))+uWear*.04*smoothstep(.12,0.,length(uv-vec2(0.,1.)));
  return smoothstep(0.,.004,min(e.x,e.y)-n-peel);
}

vec4 cIntersect(vec3 ro,vec3 rd,vec3 a,vec3 b,float ra){
  vec3 ba=b-a,oc=ro-a;float baba=dot(ba,ba),bard=dot(ba,rd),baoc=dot(ba,oc);
  float k2=baba-bard*bard,k1=baba*dot(oc,rd)-baoc*bard,k0=baba*dot(oc,oc)-baoc*baoc-ra*ra*baba;
  float h=k1*k1-k2*k0;if(h<0.)return vec4(-1);h=sqrt(h);float t=(-k1-h)/k2;float y=baoc+t*bard;
  if(y>0.&&y<baba)return vec4(t,(oc+t*rd-ba*y/baba)/ra);
  t=(((y<0.)?0.:baba)-baoc)/bard;if(abs(k1+k2*t)<h)return vec4(t,ba*sign(y)/sqrt(baba));return vec4(-1);
}

vec3 cork(vec3 p,vec3 n,vec3 rd){
  vec3 ax=normalize(uCB-uCA);
  float along=dot(p-uCA,ax);
  vec3 side=p-uCA-ax*along;
  vec3 t1=normalize(cross(ax,vec3(.3,.1,.9))), t2=cross(ax,t1);
  float ang=atan(dot(side,t1),dot(side,t2));
  vec2 q=abs(dot(n,ax))>.9?vec2(dot(side,t1),dot(side,t2))*9.:vec2(ang*4.,along*9.);
  mat2 rq=mat2(.8,.6,-.6,.8); vec2 q2=rq*q;
  float pits=smoothstep(.66,.86,vn(q2*2.3+vn(q*1.3)*1.5))*.8+smoothstep(.72,.9,vn(rq*q2*6.1+3.))*.5;
  vec3 alb=mix(vec3(.42,.27,.15),vec3(.62,.45,.28),fbm(q*1.7));
  alb*=1.-pits*.45;
  float top=smoothstep(.6,.95,dot(n,vec3(0,1,0)));
  alb=mix(alb,vec3(.34,.27,.19),top*uDust*.42*(.6+.4*vn(q*5.)));
  vec3 l, ll; vec3 Lb=bulbAt(p,l), Ll=lanternAt(p,ll);
  vec3 L=Lb*max(dot(n,l),0.)+Ll*max(dot(n,ll),0.)+FILLC*max(dot(n,FDIR),0.)*1.2
        +SKYC*uSky*shaftAt(p)*max(dot(n,SKYD),0.)+AMB*3.;
  float rim=pow(1.-max(dot(n,-rd),0.),3.);
  return alb*min(L,vec3(.9))+Lb*.025*rim;
}

// Light from L reaching bench point p past the cork and through the jar, with a focused caustic.
vec3 lightAt(vec3 p,vec3 L){
  vec3 ld=normalize(L-p);
  vec3 T=vec3(1);
  { vec3 ba=uCB-uCA, w=p-uCA; float A=dot(ba,ba), B=dot(ba,ld), D=dot(ba,w), E=dot(ld,w);
    float sp=clamp((D-B*E)/max(A-B*B,1e-5),0.,1.); float t=sp*B-E; if(t<0.){t=0.;sp=clamp(D/A,0.,1.);}
    float dd=length(w+ld*t-ba*sp)-CR; float pen=.015+.05*t;
    T*=mix(.12,1.,smoothstep(-pen,pen,dd)); }
  vec3 lo=uJW2L*(p-uJP), ldl=uJW2L*ld;
  float a=max(dot(ldl.xz,ldl.xz),1e-5), b=dot(lo.xz,ldl.xz);
  float tc=-b/a; if(tc<0.) return T;
  vec3 pc=lo+ldl*tc; float s=length(pc.xz)/RO;
  float pen=.02+.035*tc;
  float inside=smoothstep(1.+pen,1.-pen,s)*smoothstep(-pen,pen,pc.y)*smoothstep(JH+pen,JH-pen,pc.y);
  if(inside<=0.) return T;
  float c=dot(lo.xz,lo.xz)-RO*RO, h=max(b*b-a*c,0.);
  vec3 pe=lo+ldl*((-b+sqrt(h))/a), pb=lo+ldl*((-b-sqrt(h))/a);
  float sideSign=sign(pc.x*ldl.z-pc.z*ldl.x);
  vec3 tr=vec3(.82,.95,.9)*(1.-.85*smoothstep(.78,.98,s));
  tr+=vec3(1.,.93,.8)*1.6*smoothstep(.64,.74,s)*smoothstep(.84,.76,s);
  float wet=smoothstep(.04,-.04,pc.y-uFill);
  if(wet>0.){
    float focus=exp(-pow(s/(.07+.05/(1.+tc)),2.))*6.+exp(-pow((s-.42)/.07,2.))*1.2;
    vec3 tint=mix(vec3(1.,.78,.36),vec3(.7,.46,.24),uDry);
    float fall=exp(-tc*.3);
    float web=0.;
    if(uCaus>.5){
      vec2 q=vec2(s*sideSign*3.,pc.y*2.2)+uSlosh*14.;
      float tt=uTime*(.35+.6*uRipple);
      float w=vn(q*2.6+vec2(tt*.6,-tt*.3))+vn(q*3.3-vec2(tt*.5,tt*.4)+5.);
      float ridge=abs(vn(q*1.7+vec2(-tt*.21,tt*.31)+8.)-w*.5);
      web=exp(-ridge*13.)*(.35+.65*vn(q*1.3+tt*.18))*3.8;
    }
    vec3 lt=tint*(.4+(focus*(1.-uDry*.5)+web*(1.-uDry*.4))*fall);
    tr=mix(tr,tr*lt,wet);
  }
  tr*=mix(vec3(1),vec3(.62,.55,.42),smoothstep(uFill+.01,FULL,pc.y)*smoothstep(FULL+.08,FULL,pc.y)*uDry);
  vec2 luv; float lm=max(labelMask(atan(pe.z,pe.x),pe.y,luv),labelMask(atan(pb.z,pb.x),pb.y,luv));
  tr*=mix(vec3(1),vec3(.2,.16,.11),lm);
  float sed=smoothstep(BOT+.02,BOT-.02,pc.y); tr*=mix(1.,.25,sed);
  return T*mix(vec3(1),tr,inside);
}
`;
  }

  // Pass 1: the attic without the jar. Alpha carries the view distance.
  var ROOM_FS = `
out vec4 o;
vec3 woodBench(vec2 q,float coc){
  float w=fbm(vec2(q.x*.32,q.y*2.6)+vec2(0.,fbm(q*.55)*1.6));
  float grain=sin((q.y*1.1+w*1.6)*34.)*.5+.5;
  float pore=vn(vec2(q.x*26.,q.y*190.));
  float det=mix(grain*.6+pore*.25,.42,coc);
  vec3 alb=mix(vec3(.05,.03,.018),vec3(.16,.096,.055),clamp(w*.7+det*.38-.08,0.,1.));
  float seam=smoothstep(.015,0.,abs(fract(q.y*.42+.5)-.5)/.42);
  alb*=1.-.6*seam*(1.-coc);
  alb*=1.-.22*smoothstep(.6,.9,vn(q*vec2(.7,5.)))*(1.-coc);
  return alb;
}
vec3 bench(vec3 p,vec3 rd,float dist){
  float coc=clamp(abs(1.-uFocus/dist)*1.2,0.,1.);
  vec3 alb=woodBench(p.xz,coc);
  vec3 l; vec3 Lb=bulbAt(p,l)*max(l.y,0.);
  vec3 T=lightAt(p,uBulb);
  float dj=length(p.xz-uJP.xz)-RO;
  float ao=1.-.72*exp(-max(dj,0.)/(.06+uLift*.8))/(1.+uLift*5.);
  if(dj<0.) ao*=mix(.35,1.,smoothstep(0.,.5,uLift));
  ao*=1.-.55*exp(-abs(dj)/.03)/(1.+uLift*12.);
  vec3 ba=uCB-uCA; float hh=clamp(dot(p-uCA,ba)/dot(ba,ba),0.,1.);
  float dc=length(p-uCA-ba*hh)-CR; ao*=1.-.6*exp(-max(dc,0.)/.07)*smoothstep(1.6,.9,min(uCA.y,uCB.y));
  vec3 ll; vec3 Ll=lanternAt(p,ll)*max(ll.y,0.)*(dj>0.?1.:.3);
  float sh=shaftAt(p);
  vec3 col=alb*(Lb*T+Ll+SKYC*uSky*sh*SKYD.y+(FILLC*FDIR.y+AMB)*ao)*ao;
  // Caustics come from lightAt's noise web where the bulb's rays pass through
  // the jar; a second screen-aligned pattern here made a dotted lattice.
  vec3 r=reflect(rd,vec3(0,1,0));
  float fr=.025+.5*pow(1.-max(-rd.y,0.),5.);
  vec3 sheen=env(r)*fr*.5+uBulbC*T*pow(max(dot(r,l),0.),40.)*.06/(dot(uBulb-p,uBulb-p)*.1+1.);
  col+=sheen*(1.-coc*.6)*ao;
  return col;
}
vec3 benchEdge(vec3 p){
  float g=fbm(vec2(p.x*.4,p.y*14.));
  vec3 alb=mix(vec3(.04,.024,.014),vec3(.1,.06,.035),g);
  vec3 l; vec3 Lb=bulbAt(p,l)*max(l.z,0.);
  float lip=smoothstep(-.06,0.,p.y);
  return alb*(Lb+FILLC*FDIR.z+AMB)+vec3(.5,.36,.24)*lip*(.02+uPow*.06);
}
vec3 wall(vec3 p){
  float bw=.62; float x=p.x/bw; float id=floor(x); float fx=fract(x);
  float tone=h12(vec2(id,3.));
  float g=fbm(vec2(fx*3.+id*7.,p.y*1.6))*.6+fbm(vec2(fx*14.,p.y*9.+id))*.4;
  vec3 alb=mix(vec3(.05,.033,.022),vec3(.13,.085,.052),g*.7+tone*.4);
  float gap=smoothstep(.035,.0,min(fx,1.-fx));
  alb*=1.-.85*gap;
  float rail=smoothstep(.115,.075,abs(p.y-2.08));
  float railSeam=1.-smoothstep(.008,.022,abs(abs(p.y-2.08)-.092));
  vec3 railWood=vec3(.18,.092,.045)*(.84+.16*fbm(vec2(p.x*7.,p.y*6.)));
  alb=mix(alb,railWood,rail);
  alb+=railSeam*vec3(.035,.018,.008);
  float knot=smoothstep(.12,.0,length(vec2((fx-.5)*bw,(p.y-(1.+tone*3.))*.6)))*step(.55,tone);
  alb*=1.-.5*knot;
  float beamA=smoothstep(.22,.12,abs(p.y+abs(p.x)-(RIDGE-.78)));
  float beamB=smoothstep(.20,.11,abs(p.y+abs(p.x)-(RIDGE-1.68)));
  float posts=smoothstep(.14,.085,abs(abs(p.x)-2.15))*smoothstep(2.2,2.8,p.y);
  float timber=max(max(beamA,beamB),posts);
  float timberGrain=.82+.18*fbm(vec2(p.x*8.,p.y*2.));
  alb=mix(alb,vec3(.19,.105,.061)*timberGrain,timber);
  vec3 l; vec3 Lb=bulbAt(p,l)*max(l.z,0.);
  vec3 ll; vec3 Ll=lanternAt(p,ll)*max(ll.z,0.);
  float sh=shaftAt(p)*max(SKYD.z,0.);
  float base=smoothstep(.0,.5,p.y);
  float railLine=exp(-pow((p.y-1.99)/.012,2.));
  return alb*(Lb+Ll+SKYC*uSky*sh+(FILLC*.4+AMB)*(.5+.5*base))+
    railLine*vec3(.10,.057,.026)*(.28+uPow*.18);
}
vec3 roof(vec3 p,vec3 n,bool right){
  float sl=(p.y)*1.41421;
  float board=fract(sl/.42); float bid=floor(sl/.42);
  float g=fbm(vec2(p.z*1.2+bid*3.,board*2.));
  vec3 alb=mix(vec3(.035,.024,.016),vec3(.09,.06,.038),g);
  alb*=1.-.6*smoothstep(.06,.0,min(board,1.-board));
  float rz=fract((p.z+.2)/1.35); float rafter=smoothstep(.07,.05,abs(rz-.5)-.08);
  alb=mix(alb,vec3(.06,.04,.026),rafter);
  vec3 l; vec3 Lb=bulbAt(p,l)*max(dot(n,l),0.);
  vec3 c=alb*(Lb+FILLC*.3+AMB);
  c*=1.-.45*rafter*smoothstep(.5,.62,rz);
  if(right){
    vec2 e=abs(vec2((p.y-WC.y)*1.41421,p.z-WC.z))-WH;
    float win=smoothstep(.015,-.015,max(e.x,e.y));
    float mull=smoothstep(.03,.015,abs(p.z-WC.z))+smoothstep(.03,.015,abs((p.y-WC.y)*1.41421));
    vec3 sky=SKYC*uSky*(.28+.12*vn(vec2(p.z*.6,p.y*.5)+uTime*.01))*(1.-.85*clamp(mull,0.,1.));
    c=mix(c,sky,win);
    float frame=smoothstep(.09,.0,abs(max(e.x,e.y)))*(1.-win);
    c+=frame*SKYC*uSky*.05;
  }
  return c;
}
float segDist(vec3 ro,vec3 rd,vec3 a,vec3 b,out float t){
  vec3 ba=b-a, oa=ro-a; float bb=dot(ba,ba), bd=dot(ba,rd), od=dot(oa,rd), ob=dot(oa,ba);
  float s=clamp((ob-bd*od)/max(bb-bd*bd,1e-6),0.,1.);
  t=bd*s-od;
  return length(oa+rd*t-ba*s);
}
float pendant(vec3 ro,vec3 rd,out vec3 n,out int kind){
  vec3 a=uBulbAx; vec3 S0=uBulb-a*.27;
  float best=1e9; kind=0; n=vec3(0,1,0);
  vec3 oc=ro-uBulb; float b=dot(oc,rd), c=dot(oc,oc)-.017, h=b*b-c;
  if(h>0.){ float t=-b-sqrt(h); if(t>0.){best=t;kind=3;n=normalize(oc+rd*t);} }
  const float R0=.055, R1=.09, HH=.16; float k=(R1-R0)/HH;
  vec3 w=ro-S0; float ho=dot(w,a), hd=dot(rd,a);
  vec3 qo=w-a*ho, qd=rd-a*hd;
  float rr=R0+k*ho;
  float A=dot(qd,qd)-k*k*hd*hd, B=dot(qo,qd)-k*rr*hd, C=dot(qo,qo)-rr*rr;
  float D=B*B-A*C;
  if(D>0.&&abs(A)>1e-6){
    D=sqrt(D); float t0=(-B-D)/A, t1=(-B+D)/A; float tn=min(t0,t1), tf=max(t0,t1);
    for(int i=0;i<2;i++){ float t=i==0?tn:tf; if(t<=0.||t>=best) continue;
      float hh=ho+hd*t; if(hh<0.||hh>HH) continue;
      vec3 q=qo+qd*t; vec3 nn=normalize(normalize(q)-a*k);
      best=t; n=nn; kind=dot(nn,rd)<0.?1:2; break; }
  }
  return best;
}
vec3 room(vec3 ro,vec3 rd,out float tHit){
  float tb=60.; int id=0;
  if(rd.y<0.){ float s=-ro.y/rd.y; vec3 p=ro+rd*s; if(p.z<FRONT&&p.z>WALLZ&&abs(p.x)<9.){tb=s;id=1;} }
  if(rd.z<0.&&ro.z>FRONT){ float s=(FRONT-ro.z)/rd.z; vec3 p=ro+rd*s; if(p.y<0.&&p.y>-.5&&s<tb){tb=s;id=2;} }
  if(rd.z<0.){ float s=(WALLZ-ro.z)/rd.z; if(s<tb){ vec3 p=ro+rd*s; if(p.y>-.5&&p.y<RIDGE-abs(p.x)){tb=s;id=3;} } }
  { float dn=rd.x+rd.y; if(dn>0.){ float s=(RIDGE-ro.x-ro.y)/dn; if(s>0.&&s<tb){ vec3 p=ro+rd*s; if(p.x>0.&&p.z>WALLZ){tb=s;id=4;} } }
    dn=rd.y-rd.x; if(dn>0.){ float s=(RIDGE+ro.x-ro.y)/dn; if(s>0.&&s<tb){ vec3 p=ro+rd*s; if(p.x<0.&&p.z>WALLZ){tb=s;id=5;} } } }
  { vec3 bmin=vec3(-2.3,5.3,-1.45), bmax=vec3(2.3,5.62,-1.15);
    vec3 inv=1./rd; vec3 t0=(bmin-ro)*inv, t1=(bmax-ro)*inv; vec3 tn=min(t0,t1), tf=max(t0,t1);
    float a=max(max(tn.x,tn.y),tn.z), b=min(min(tf.x,tf.y),tf.z);
    if(a<b&&a>0.&&a<tb){tb=a;id=6;} }
  vec4 hc=vec4(-1); if(uCorkSeat>JH){ hc=cIntersect(ro,rd,uCA,uCB,CR); if(hc.x>0.&&hc.x<tb){tb=hc.x;id=7;} }
  vec3 pn; int pk; float tp=pendant(ro,rd,pn,pk); if(pk>0&&tp<tb){tb=tp;id=8;}
  tHit=tb;
  vec3 p=ro+rd*tb, col;
  if(id==1) col=bench(p,rd,tb);
  else if(id==2) col=benchEdge(p);
  else if(id==3) col=wall(p);
  else if(id==4) col=roof(p,vec3(-.7071,-.7071,0),true);
  else if(id==5) col=roof(p,vec3(.7071,-.7071,0),false);
  else if(id==6){ float g=fbm(vec2(p.x*1.5,p.y*20.)); vec3 alb=mix(vec3(.04,.026,.016),vec3(.1,.065,.04),g);
    vec3 l; vec3 Lb=bulbAt(p,l); col=alb*(Lb*.25+FILLC*.4+AMB); }
  else if(id==7) col=cork(p,hc.yzw,rd);
  else if(id==8){
    if(pk==3){ float core=pow(max(dot(pn,-rd),0.),3.);
      col=uBulbC*(.45+2.2*core)+env(reflect(rd,pn))*.08+vec3(.02,.018,.016); }
    else { vec3 alb=vec3(.12,.073,.032); vec3 l; vec3 Lb=bulbAt(p,l); vec3 r=reflect(rd,pn); float fr=.06+.94*pow(1.-max(dot(-rd,pn),0.),5.);
      col=alb*(Lb*.32+FILLC*max(dot(pn,FDIR),0.)*1.2+AMB*4.)+env(r)*fr*.24; }
  }
  else col=vec3(.003,.002,.002);
  // The flex: a thin dark cord up to the beam, anti-aliased by its pixel footprint.
  float tc; float dc=segDist(ro,rd,uPivot,uBulb-uBulbAx*.27,tc);
  if(tc>0.&&tc<tb){ float px=tc*2.*uTv/uRes.y; float cov=clamp((.013+px*.6-dc)/(px*1.2),0.,1.);
    vec3 l; vec3 cc=vec3(.012,.01,.009)+uBulbC*.004; col=mix(col,cc,cov); }
  return col;
}
void main(){
  vec2 uv=(gl_FragCoord.xy-.5*uRes)/uRes.y;
  vec3 rd=normalize(uCamM*vec3(uv*2.*uTv,1.));
  float t; vec3 c=room(uCam,rd,t);
  o=vec4(enc(c),encD(t));
}
`;

  // Pass 2: the jar over the room, then the light's dust along each view ray.
  var COMP_FS = `
out vec4 o;
uniform sampler2D uLab; uniform sampler2D uCard; uniform sampler2D uRoom;

// Where a ray leaving the glass lands in the attic, read back from the room pass with a little dispersion.
vec3 behind(vec3 pw,vec3 dw,vec3 wallN,float thickness){
  float t=40.;
  if(dw.y<0.) t=min(t,-pw.y/dw.y);
  if(dw.z<0.) t=min(t,(WALLZ-pw.z)/dw.z);
  float dn=dw.x+dw.y; if(dn>0.) t=min(t,(RIDGE-pw.x-pw.y)/dn);
  dn=dw.y-dw.x; if(dn>0.) t=min(t,(RIDGE+pw.x-pw.y)/dn);
  vec3 P=pw+dw*max(t,0.);
  vec3 v=P-uCam; vec3 cv=vec3(dot(v,uCamM[0]),dot(v,uCamM[1]),dot(v,uCamM[2]));
  if(cv.z<.2) return env(dw);
  vec2 uv=.5+.5*vec2(cv.x/(cv.z*uTv*uRes.x/uRes.y),cv.y/(cv.z*uTv));
  vec2 uv0=gl_FragCoord.xy/uRes, off=uv-uv0;
  vec2 ncam=vec2(dot(wallN,uCamM[0]),dot(wallN,uCamM[1]));
  float wallN2=dot(wallN,wallN);
  float silhouette=0.;
  vec2 normalBend=vec2(0.);
  if(wallN2>1e-8){
    silhouette=1.-abs(dot(normalize(dw),wallN*inversesqrt(wallN2)));
    float bendStrength=1.1+2.9*thickness+2.0*silhouette;
    normalBend=ncam*vec2(1./(cv.z*uTv*uRes.x/uRes.y),1./(cv.z*uTv))*bendStrength;
  }
  vec2 raw=uv0+off*3.2+normalBend;
  vec2 refracted=clamp(raw,vec2(.001),vec2(.999));
  float edgeRoom=min(min(raw.x,1.-raw.x),min(raw.y,1.-raw.y));
  float validSample=smoothstep(-.018,.035,edgeRoom);
  vec3 c=vec3(dec(texture(uRoom,clamp(uv0+off*3.2+normalBend*1.12,vec2(.001),vec2(.999))).rgb).r,
              dec(texture(uRoom,refracted).rgb).g,
              dec(texture(uRoom,clamp(uv0+off*3.2+normalBend*.88,vec2(.001),vec2(.999))).rgb).b);
  vec2 e=min(uv,1.-uv); float inside=smoothstep(0.,.02,min(e.x,e.y));
  return mix(env(dw),c,inside*validSample);
}

float prints(float th,float y,out float area){
  float m=0.; area=0.;
  for(int i=0;i<8;i++){ if(i>=uPrN) break; vec4 P=uPr[i];
    vec2 d=vec2(wrapA(th-P.x)*RO,y-P.y); float cs=cos(P.z),sn=sin(P.z); d=vec2(cs*d.x-sn*d.y,sn*d.x+cs*d.y);
    vec2 e=d/vec2(.15,.21); float r=length(e);
    if(r<1.15){ float fall=smoothstep(1.05,.45,r); float ridge=.5+.5*sin(r*58.+vn(e*2.5)*6.+e.x*4.);
      m=max(m,fall*(.35+.65*ridge)*P.w); area=max(area,fall*P.w);} }
  return m;
}

float residue(float y,float th){
  if(y<uFill||y>FULL+.01) return 0.;
  float k=(FULL-y)/(FULL-EMPTY)*30.+vn(vec2(th*5.,y*2.))*.7;
  float dy=abs(fract(k/2.5+.5)-.5)*2.5*(FULL-EMPTY)/30.;
  float line=exp(-dy*dy/.00006)*(.4+.6*vn(vec2(th*8.,k)))*.6;
  float film=.16+.2*fbm(vec2(th*6.,y*9.));
  return (film*.8+line*1.6)*smoothstep(uFill,uFill+.03,y)*(.25+uDry);
}

float vedge(vec2 p){vec2 i=floor(p),u=fract(p);float d1=8.,d2=8.;for(int y=-1;y<=1;y++)for(int x=-1;x<=1;x++){vec2 g=vec2(x,y);vec2 o=vec2(h12(i+g),h12(i+g+7.3));float d=length(g+o-u);if(d<d1){d2=d1;d1=d;}else if(d<d2)d2=d;}return d2-d1;}

// The page wraps around a cylinder tilted 28 degrees, making the paper's curl read in projection.
vec3 sheetTilt(vec3 p,float a){float c=cos(a),s=sin(a);return vec3(c*p.x-s*p.y,s*p.x+c*p.y,p.z);}
vec4 sheet(vec3 o,vec3 d,mat3 L2W,out float t){
  const float tilt=.49;
  vec3 center=vec3(SC.x,0.,SC.y);
  vec3 so=center+sheetTilt(o-center,-tilt), sd=sheetTilt(d,-tilt);
  float r=1./uCurl;
  vec2 cc=SC+vec2(0.,r);
  vec2 oc=so.xz-cc; float a=dot(sd.xz,sd.xz), b=dot(oc,sd.xz), c=dot(oc,oc)-r*r, h=b*b-a*c;
  t=-1.; if(h<0.) return vec4(0);
  h=sqrt(h);
  for(int i=0;i<2;i++){
    float tt=(-b+(i==0?-h:h))/a; if(tt<1e-4) continue;
    vec3 ps=so+sd*tt; vec2 rel=ps.xz-cc;
    float s=atan(rel.x,-rel.y)*r;
    float sag=.03*sin(s*2.6+1.)*(1.-uLantern*.6);
    vec2 uv=vec2(s/SW+.5,(SY1-ps.y+sag)/(SY1-SY0));
    if(uv.x<0.||uv.x>1.||uv.y<0.||uv.y>1.) continue;
    vec2 e=min(uv,1.-uv); float deckle=vn(uv*vec2(60.,70.))*.008+.002;
    float alpha=smoothstep(deckle,deckle+.006,min(e.x,e.y)); if(alpha<=0.) continue;
    t=tt;
    vec3 p=center+sheetTilt(ps-center,tilt);
    vec3 nrm=sheetTilt(normalize(vec3(-rel.x,0.,-rel.y)),tilt);
    bool back=dot(d,nrm)>0.;
    vec3 tex=texture(uCard,vec2(back?1.-uv.x:uv.x,uv.y)).rgb;
    vec3 paper=vec3(.94,.9,.82);
    vec3 through=tex;
    if(back) tex=mix(paper,tex,.22);
    float sub=step(p.y-dot(uSlosh,p.xz),uFill);
    float dryHere=clamp(mix(uDry*.55,uDry*1.1+.25,1.-sub),0.,1.);
    float tide=exp(-pow((p.y-uFill)/.025,2.))*uDry;
    vec3 col=desat(tex,dryHere*.85)*mix(vec3(1),vec3(.9,.76,.55),dryHere);
    float fibre=vn(uv*vec2(170.,230.))*.045+vn(uv.yx*vec2(45.,310.))*.025;
    col*=.95+fibre;
    vec2 cw=uv*vec2(5.,6.)+vec2(vn(uv*9.),vn(uv*9.+4.))*.8;
    float cr=smoothstep(.03,.0,vedge(cw))*smoothstep(.55,.95,dryHere)*smoothstep(.35,.75,vn(uv*4.+2.));
    col*=1.-cr*.55; col*=1.-tide*.35;
    col*=1.-.35*smoothstep(.06,0.,min(e.x,e.y))*dryHere;
    float fold=exp(-pow((uv.x-.52)/.035,2.))*(.7+.3*sin(uv.y*PI));
    col*=1.-fold*.14;
    vec3 pw=uJP+L2W*p; vec3 nw=L2W*(back?-nrm:nrm);
    vec3 l; vec3 Lb=bulbAt(pw,l)*vec3(1.,.9,.72);
    float ndl=dot(nw,l);
    // Thin paper: what lights the far side shows through, coloured by the print.
    vec3 transTint=mix(vec3(1.,.55,.24),desat(through,dryHere*.7),.56);
    vec3 trans=Lb*max(-ndl,0.)*.20*transTint*(.78+fibre)*(1.-dryHere*.42);
    vec3 lit=Lb*max(ndl,0.)*.22+FILLC*.56+AMB*2.5+vec3(.025,.018,.012)*(1.-uDry);
    vec3 outc=col*lit+trans*(back?1.:.62);
    float lan=uGlow*.08+uLantern*.75;
    outc+=desat(through,dryHere)*vec3(1.,.68,.37)*lan*(back?.58:1.)*(1.-dryHere*.7);
    outc*=mix(vec3(1),vec3(1.,.86,.55),sub*(1.-uDry)*.4);
    return vec4(outc,alpha);
  }
  return vec4(0);
}

vec3 sediment(vec3 p,bool underside){
  vec2 q=p.xz; float r2=dot(q,q)/(RI*RI);
  float g=vn(q*48.)*.5+vn(q*13.)*.5;
  vec3 fresh=mix(vec3(.08,.06,.03),vec3(.2,.15,.07),g)*(1.-.4*r2);
  float crack=smoothstep(.035,0.,vedge(q*3.1+vec2(vn(q*5.),vn(q*5.+9.))*.9+3.))*(.55+.45*vn(q*9.));
  vec3 crust=mix(vec3(.3,.25,.18),vec3(.42,.36,.27),g)*(1.-crack*.7);
  vec3 c=mix(fresh,crust,smoothstep(.55,.95,uDry));
  c*=1.+uSwirl*.6*vn(vec2(atan(q.y,q.x)*3.+uSwirlA*2.,r2*6.));
  float glint=step(.985,h12(floor(q*120.)))*(1.-uDry);
  vec3 l; vec3 Lb=bulbAt(uJP+vec3(p.x,p.y,p.z),l);
  vec3 light=Lb*.5*(1.-.5*r2)+FILLC*.8+vec3(.02)+vec3(1.,.55,.2)*uLantern*.5;
  if(underside) light*=.35;
  return c*light+glint*Lb*.15;
}

vec3 jar(vec3 ro,vec3 rd,inout float depth,out bool hit){
  hit=false;
  vec3 o=uJW2L*(ro-uJP), d=uJW2L*rd;
  mat3 L2W=transpose(uJW2L);
  float tJ=1e9; int part=-1;
  { float a=max(dot(d.xz,d.xz),1e-6), b=dot(o.xz,d.xz), c=dot(o.xz,o.xz)-RO*RO, h=b*b-a*c;
    if(h>0.){ float t=(-b-sqrt(h))/a; float y=o.y+t*d.y; if(t>1e-3&&y>0.&&y<JH){tJ=t;part=0;} }
    if(d.y<0.){ float t=(JH-o.y)/d.y; vec2 q=o.xz+t*d.xz; float r=length(q); if(t>1e-3&&t<tJ&&r<RO){tJ=t;part=r>RI?1:2;} }
    if(d.y>0.){ float t=-o.y/d.y; vec2 q=o.xz+t*d.xz; if(t>1e-3&&t<tJ&&dot(q,q)<RO*RO){tJ=t;part=3;} } }
  if(uCorkSeat<JH){ vec4 hc=cIntersect(ro,rd,uCA,uCB,CR);
    if(hc.x>0.&&hc.x<tJ&&hc.x<depth){ depth=hc.x; hit=true; return cork(ro+rd*hc.x,hc.yzw,rd); } }
  if(part<0||tJ>=depth) return vec3(0);
  hit=true; depth=tJ;

  vec3 col=vec3(0), thr=vec3(1);
  vec3 p=o+d*tJ; int m=1; bool wet=false;
  if(part==2){ m=2; if(uCorkSeat<JH){ return cork(ro+rd*tJ,vec3(0,1,0),rd); } }
  else {
    vec3 n=part==0?vec3(p.x,0.,p.z)/RO:(part==1?vec3(0,1,0):vec3(0,-1,0));
    if(part==0){ n=normalize(n+vec3(0,1,0)*smoothstep(JH-.09,JH,p.y)*.6-vec3(0,1,0)*smoothstep(.12,0.,p.y)*.3); }
    float th=atan(p.z,p.x);
    vec3 pw=uJP+L2W*p, nw=L2W*n;
    vec3 lb; vec3 Lb=bulbAt(pw,lb);
    if(part==0){ vec2 luv; float lm=labelMask(th,p.y,luv);
      if(lm>0.){
        vec3 tex=texture(uLab,luv).rgb;
        float stain=smoothstep(.55,.8,fbm(luv*vec2(5.,4.)+3.))*uWear;
        float ring=exp(-pow((fbm(luv*3.+9.)-.52)/.02,2.))*uWear;
        tex*=mix(vec3(1),vec3(.86,.74,.55),stain*.7); tex*=1.-ring*.25;
        tex=mix(tex,vec3(.78,.74,.66),uDust*.35);
        // Paper wrapped on a curve: light falls off across it and the edges lift a hair.
        float ndl=dot(nw,lb), wrap=pow(max(ndl*.55+.45,0.),2.);
        vec3 light=Lb*wrap+FILLC*(max(dot(nw,FDIR),0.)*1.2+.1)+AMB*2.
                  +SKYC*uSky*shaftAt(pw)*max(dot(nw,SKYD),0.);
        float edge=smoothstep(.0,.03,min(min(luv.x,1.-luv.x),min(luv.y,1.-luv.y)));
        float facing=max(dot(-d,n),0.);
        vec3 lc=tex*light*(.82+.18*edge)*(.3+.7*pow(facing,1.55));
        float wrapSheen=exp(-pow((luv.x-.09)/.035,2.))*.16+exp(-pow((luv.x-.91)/.035,2.))*.1;
        wrapSheen+=exp(-pow((luv.y-.08)/.028,2.))*.045;
        lc+=vec3(.85,.67,.43)*wrapSheen*(.4+uPow*.35);
        // Thin paper on glass: the lit fluid behind it glows through, the ink holds it back.
        float wetBehind=smoothstep(.04,-.04,p.y-uFill);
        vec3 glowBehind=vec3(1.,.6,.24)*(dot(Lb,vec3(.33))*.2+uGlow*.05+uLantern*.5)*wetBehind+Lb*.03;
        lc+=tex*tex*glowBehind*(1.-uDust*.3)*.8;
        vec3 rw=L2W*reflect(d,n);
        lc+=Lb*pow(max(dot(rw,lb),0.),24.)*.05*(1.-uWear*.6);
        col+=thr*lm*lc;
        thr*=1.-lm; if(lm>.99) return col; } }
    float cosi=max(dot(-d,n),0.);
    float F=.04+.96*pow(1.-cosi,5.);
    float area=0., pm=part==0?prints(th,p.y,area):0.;
    vec3 nr=n; if(pm>0.){ nr=normalize(n+vec3(vn(vec2(th*90.,p.y*90.))-.5,0.,vn(vec2(p.y*90.,th*90.))-.5)*pm*.35); }
    vec3 rw=L2W*reflect(d,nr);
    vec3 refl=env(rw);
    refl=mix(refl,vec3(.03,.02,.013),smoothstep(-.5,-.7,rw.y));
    refl=mix(refl,refl*.45+vec3(.03,.026,.02),pm*.75);
    float dust=uDust*(.3+.7*fbm(vec2(th*14.,p.y*9.)))*(.55+.45*smoothstep(0.,JH,p.y))*(1.-.9*area);
    if(part==1) dust=uDust*.9;
    float spk=step(.9985,h12(floor(vec2(th*220.,p.y*220.))))*uDust;
    vec2 guv; float glue=0.;
    if(part==0){ float gm=labelMask(th,p.y,guv); guv=clamp(guv,-.2,1.2);
      float halo=smoothstep(.06,0.,max(max(-guv.x,guv.x-1.),max(-guv.y,guv.y-1.))*LW)*(1.-gm);
      glue=halo*(.4+.6*fbm(guv*vec2(20.,3.)))*(.35+uWear*.65); }
    // The bulb in the glass: a hard vertical streak, broken up by prints and dust.
    float spec=pow(max(dot(rw,lb),0.),700.)*60.+pow(max(dot(rw,lb),0.),60.)*.35;
    col+=thr*(F*refl+Lb*spec*(.04+F)*(1.-pm*.7))*(1.-dust*.5);
    // Edge light: the wall seen edge-on carries the lamp round the silhouette.
    float rim=pow(1.-cosi,3.)*smoothstep(-.4,.5,dot(nw,lb));
    col+=thr*Lb*rim*.48*vec3(1.,.64,.34);
    thr*=1.-F;
    vec3 worldP=uJP+L2W*p;
    vec3 rimDir=normalize(uJP+vec3(-3.0,2.6,-3.2)-worldP);
    float warmRim=pow(max(dot(nw,rimDir),0.),2.2)*smoothstep(.15,.55,uPow);
    float coolFill=max(dot(nw,FDIR),0.);
    col+=thr*(vec3(1.,.47,.22)*warmRim*.24*uPow+vec3(.22,.48,.78)*coolFill*.14);
    vec3 dl=Lb*max(dot(nw,lb),0.)*.06+FILLC*(.3+coolFill*1.4)+AMB;
    col+=thr*(dust*dust*.9+dust*.25+spk*.8)*(dl+vec3(.02,.018,.015));
    col+=thr*(pm*.75+area*.25)*(dl*1.5+vec3(.02,.018,.015))*(.6+.4*F*8.); thr*=1.-pm*.15;
    thr*=(1.-dust*.5)*mix(vec3(1),vec3(.92,.82,.58),glue*.6);
    col+=thr*glue*(dl*.6+vec3(.01,.008,.004));
    d=refract(d,n,1./1.5);
  }

  for(int it=0;it<10;it++){
    if(m==1){
      o=p; float a=max(dot(d.xz,d.xz),1e-6), b=dot(o.xz,d.xz);
      float c=dot(o.xz,o.xz)-RO*RO, h=max(b*b-a*c,0.);
      float tO=(-b+sqrt(h))/a; int nx=0; float tm=tO;
      float c2=dot(o.xz,o.xz)-RI*RI, h2=b*b-a*c2;
      if(h2>0.&&c2>0.){ float t=(-b-sqrt(h2))/a; float y=o.y+t*d.y; if(t>1e-4&&t<tm&&y>BOT&&y<JH){tm=t;nx=1;} }
      if(d.y>0.){ float t=(JH-o.y)/d.y; if(t>1e-4&&t<tm){tm=t;nx=2;} }
      if(d.y<0.){ float t=-o.y/d.y; if(t>1e-4&&t<tm){tm=t;nx=3;} }
      if(d.y>0.&&o.y<BOT){ float t=(BOT-o.y)/d.y; vec2 q=o.xz+t*d.xz; if(t>1e-4&&t<tm&&dot(q,q)<RI*RI){tm=t;nx=4;} }
      p=o+d*tm; thr*=exp(-SIGG*tm);
      if(nx==4){ col+=thr*sediment(p,true); return col; }
      if(nx==1){
        float th=atan(p.z,p.x); float r=residue(p.y,th);
        thr*=mix(vec3(1),vec3(.74,.62,.44),clamp(r,0.,1.)*.75); col+=thr*r*vec3(.03,.024,.016);
        wet=p.y-dot(uSlosh,p.xz)<uFill;
        vec3 n=normalize(vec3(p.x,0.,p.z));
        vec3 nd=refract(d,n,1.5/(wet?1.33:1.));
        if(dot(nd,nd)<.5){ d=reflect(d,n); } else { d=nd; m=2; }
        continue;
      }
      vec3 n=nx==0?-normalize(vec3(p.x,0.,p.z)):(nx==2?vec3(0,-1,0):vec3(0,1,0));
      if(nx==0){ vec2 luv; float lm=labelMask(atan(p.z,p.x),p.y,luv);
        if(lm>.5){ vec3 l; vec3 Lb=bulbAt(uJP+L2W*p,l);
          vec3 back=vec3(.8,.75,.64)*(Lb*.35+FILLC*.6+AMB*3.); back*=1.-.25*texture(uLab,vec2(luv.x,luv.y)).r; col+=thr*back; return col; } }
      vec3 nd=refract(d,n,1.5);
      if(dot(nd,nd)<.5){ d=reflect(d,n); continue; }
      col+=thr*behind(uJP+L2W*p,L2W*nd,L2W*n,tm);
      return col;
    } else {
      o=p;
      float a=max(dot(d.xz,d.xz),1e-6), b=dot(o.xz,d.xz), c=dot(o.xz,o.xz)-RI*RI, h=max(b*b-a*c,0.);
      float tm=(-b+sqrt(h))/a; int nx=0;
      { float y=o.y+tm*d.y; if(y<BOT||y>JH) tm=1e9; }
      if(d.y<0.){ float t=(BOT-o.y)/d.y; if(t>1e-4&&t<tm){tm=t;nx=1;} }
      float top=uCorkSeat<JH?uCorkSeat:JH;
      if(d.y>0.){ float t=(top-o.y)/d.y; if(t>1e-4&&t<tm){tm=t;nx=2;} }
      float fo=o.y-dot(uSlosh,o.xz)-uFill, fd=d.y-dot(uSlosh,d.xz);
      if(abs(fd)>1e-5){ float t=-fo/fd; if(t>2e-4&&t<tm){ vec3 q=o+d*t; if(dot(q.xz,q.xz)<RI*RI&&q.y>BOT){tm=t;nx=3;} } }
      float tc; vec4 cc=sheet(o,d,L2W,tc); if(tc>0.&&tc<tm){tm=tc;nx=4;}
      if(tm>1e8){ col+=thr*behind(uJP+L2W*o,L2W*d,vec3(0),0.); return col; }
      vec3 seg0=o;
      p=o+d*tm;
      if(wet){
        vec3 sig=mix(vec3(.025,.08,.16),vec3(.08,.16,.28),uDry);
        thr*=exp(-sig*tm);
        vec3 mid=uJP+L2W*(seg0+d*tm*.5); vec3 l; vec3 Lb=bulbAt(mid,l);
        // Amber in-scatter: lamp light caught in the fluid, plus the page's own glow.
        col+=thr*vec3(1.,.55,.18)*(Lb*.14+uGlow*.03+uLantern*.06)*tm;
        float sp=0.;
        for(int k=0;k<3;k++){ vec3 s=seg0+d*tm*(float(k)+.5)/3.; float ang=atan(s.z,s.x)+uSwirlA*(1.4-length(s.xz));
          float rr=length(s.xz); float v=vn(vec2(ang*7.,s.y*9.-uSwirlA*.6)+rr*13.); sp+=smoothstep(.86,.97,v); }
        col+=thr*sp*uSwirl*vec3(.5,.42,.25)*.06*(1.-uDry);
      }
      if(nx==4){ col+=thr*cc.rgb*cc.a; if(cc.a>.99) return col; thr*=1.-cc.a; continue; }
      if(nx==1){ col+=thr*sediment(p,false); return col; }
      if(nx==2){ if(uCorkSeat<JH){ col+=thr*cork(uJP+L2W*p,L2W*vec3(0,-1,0),L2W*d)*.4; return col; }
        col+=thr*behind(uJP+L2W*p,L2W*d,L2W*vec3(0,1,0),tm); return col; }
      if(nx==3){
        vec3 ns=normalize(vec3(-uSlosh.x,1.,-uSlosh.y));
        if(uRipple>.01){ ns=normalize(ns+vec3(sin(p.x*19.+uTime*7.),0.,cos(p.z*17.-uTime*6.))*.05*uRipple); }
        float rr=length(p.xz); float men=smoothstep(RI-.06,RI,rr);
        vec3 l; vec3 Lb=bulbAt(uJP+L2W*p,l);
        col+=thr*men*(1.-uDry)*(Lb*.25+vec3(.04,.03,.02));
        bool down=fd<0.;
        vec3 N=down?ns:-ns;
        vec3 nd=refract(d,N,down?1./1.33:1.33);
        if(dot(nd,nd)<.5){ d=reflect(d,N); col+=thr*vec3(.05,.04,.03); }
        else { d=nd; wet=down; float F=.02+.98*pow(1.-abs(dot(d,N)),5.);
          vec3 rw=L2W*reflect(d,N);
          col+=thr*F*(env(rw)*.6+Lb*pow(max(dot(rw,l),0.),200.)*8.)*(1.-uDry*.7); }
        continue;
      }
      float th=atan(p.z,p.x); float r=residue(p.y,th);
      thr*=mix(vec3(1),vec3(.74,.62,.44),clamp(r,0.,1.)*.75); col+=thr*r*vec3(.03,.024,.016);
      vec3 n=-normalize(vec3(p.x,0.,p.z));
      d=refract(d,n,(wet?1.33:1.)/1.5); m=1;
    }
  }
  return col;
}

// Dust in the air: the lamp's cone and the skylight shaft, integrated along the view ray.
vec3 air(vec3 ro,vec3 rd,float tmax){
  tmax=min(tmax,24.);
  const int N=12;
  float dt=tmax/float(N);
  float j=fract(52.9829189*fract(dot(gl_FragCoord.xy,vec2(.06711056,.00583715)))+uTime*.618);
  vec3 acc=vec3(0);
  for(int i=0;i<N;i++){
    vec3 p=ro+rd*(float(i)+j)*dt;
    float dust=.55+.9*vn(p.xz*1.7+vec2(uTime*.05,-uTime*.03))*vn(p.xy*2.1+vec2(-uTime*.04,uTime*.02)+3.);
    vec3 l; vec3 Lb=bulbAt(p,l);
    float g=dot(-l,rd); float ph=.2+1.7*pow(max(-g,0.),6.)+.2*max(g,0.);
    acc+=Lb*ph*dust;
    acc+=SKYC*uSky*shaftAt(p)*(.6+2.*pow(max(dot(rd,-SKYD),0.),3.))*dust*.86;
  }
  return acc*dt*.032;
}

void main(){
  vec2 uv0=gl_FragCoord.xy/uRes;
  vec4 R=texture(uRoom,uv0);
  vec3 c=dec(R.rgb); float depth=decD(R.a);
  vec2 uv=(gl_FragCoord.xy-.5*uRes)/uRes.y;
  vec3 rd=normalize(uCamM*vec3(uv*2.*uTv,1.));
  bool hit; vec3 jc=jar(uCam,rd,depth,hit);
  if(hit) c=jc;
  c+=air(uCam,rd,depth);
  o=vec4(enc(c),encD(depth));
}
`;

  // Pass 3: dust motes in the light, and the glowing motes inside (and, after a revive, rising out of) the jar.
  var N_AIR = 240, N_JAR = 70;
  var MOTE_VS = `
out vec3 vCol; out float vSoft;
float labelMask2(float th,float y){
  float du=wrapA(th-LTH); vec2 uv=vec2(.5-du/LW,(LY1-y)/(LY1-LY0));
  vec2 e=min(uv,1.-uv); return step(0.,min(e.x,e.y));
}
void main(){
  int id=gl_VertexID; float f=float(id);
  vec3 h=vec3(h12(vec2(f,1.7)),h12(vec2(f,2.3)),h12(vec2(f,3.1)));
  float h4=h12(vec2(f,4.9));
  vec3 pw, col; float size;
  mat3 L2W=transpose(uJW2L);
  if(id<${N_AIR}){
    vec3 lo=vec3(-4.2,.12,-3.),span=vec3(8.4,5.,4.6);
    vec3 drift=vec3(sin(uTime*.11+f)*.35+uTime*.02,uTime*(.025+.03*h.x)+sin(uTime*.2+f*1.3)*.12,cos(uTime*.09+f*1.7)*.3);
    pw=lo+mod(h*span+drift,span);
    float beamParticle=step(.8,h4);
    float along=.35+h.x*4.9, spread=.12+along*.055;
    vec3 shaftPoint=WC-SKYD*along+vec3(h.y-.5,h.z-.5,h.x-.5)*spread;
    pw=mix(pw,shaftPoint,beamParticle);
    vec3 l; vec3 Lb=bulbAt(pw,l);
    float g=dot(-l,normalize(pw-uCam));
    float tw=.55+.45*sin(uTime*(1.2+h4*2.)+f);
    float beam=shaftAt(pw);
    col=(Lb*(.4+1.4*pow(max(-g,0.),4.))+SKYC*uSky*beam*.35)*tw*(.25+.75*h.y*h.y)*(.3+.6*beam);
    size=.004+.005*h4+beam*.0015;
    vec3 o=uJW2L*(uCam-uJP), d=normalize(uJW2L*(pw-uCam));
    float a=dot(d.xz,d.xz), b=dot(o.xz,d.xz), c=dot(o.xz,o.xz)-RO*RO, hh=b*b-a*c;
    if(hh>0.){ float t=(-b-sqrt(hh))/a; float y=o.y+t*d.y; float tp=length(pw-uCam);
      if(t>0.&&t<tp&&y>0.&&y<JH){ vec3 q=o+d*t; col*=labelMask2(atan(q.z,q.x),q.y)>.5?0.:.45; } }
  } else {
    float r=sqrt(h.x)*.78, ang=h.y*6.2832+uTime*.04*(h4-.5)+uSwirlA*(1.2-r);
    float y=BOT+.08+h.z*max(uFill-BOT-.12,0.);
    vec3 lp=vec3(cos(ang)*r,y+sin(uTime*.3+f)*.03,sin(ang)*r);
    float glow=(1.-uDry)*.35+uLantern*1.4;
    float vis=step(.001,uFill-BOT-.12);
    if(uRise>=0.){
      float k=max(uRise-h4*3.2-h.x*.8,0.)*(.6+.7*h.y);
      float up=k*k*.16+k*.2;
      lp.y+=up; lp.xz*=1.+max(lp.y-JH,0.)*.35;
      lp.xz+=vec2(sin(k*1.3+f),cos(k*1.1+f*.7))*(.05+.05*h.z)*k;
      float out_=1.-smoothstep(JH+.6,JH+3.2,lp.y);
      float back=smoothstep(6.,8.,uRise);
      vis=max(out_*(1.-back),back*vis);
      if(back>.01) lp=mix(lp,vec3(cos(ang)*r,y,sin(ang)*r),back);
      glow+=1.1*out_*(1.-back)*smoothstep(0.,.4,k);
    }
    pw=uJP+L2W*lp;
    col=vec3(1.,.62,.24)*glow*vis*(.5+.5*h.y)*(.6+.4*sin(uTime*1.7+f*2.));
    size=.006+.007*h4;
    vec3 o=uJW2L*(uCam-uJP), d=normalize(lp-o);
    float a=dot(d.xz,d.xz), b=dot(o.xz,d.xz), c=dot(o.xz,o.xz)-RO*RO, hh=b*b-a*c;
    if(hh>0.){ float t=(-b-sqrt(hh))/a; vec3 q=o+d*t; if(t>0.&&q.y>0.&&q.y<JH){ col*=labelMask2(atan(q.z,q.x),q.y)>.5?0.:.8; } }
  }
  vec3 v=pw-uCam; vec3 cv=vec3(dot(v,uCamM[0]),dot(v,uCamM[1]),dot(v,uCamM[2]));
  if(cv.z<.3||dot(col,col)<1e-7){ gl_Position=vec4(2.,2.,0.,1.); gl_PointSize=1.; vCol=vec3(0); vSoft=1.; return; }
  float asp=uRes.x/uRes.y;
  gl_Position=vec4(cv.x/(uTv*asp),cv.y/uTv,0.,cv.z);
  float px=size*uRes.y/(2.*uTv*cv.z);
  float coc=uDof*max(abs(1.-uFocus/cv.z)-.12,0.)*uRes.y*.03;
  float s=max(px,1.2)+coc;
  gl_PointSize=min(s*2.+2.,64.);
  vSoft=clamp(coc/s,.15,1.);
  vCol=col*min(px*px/(s*s),1.)*(px<1.2?px/1.2:1.);
}
`;
  var MOTE_FS = `
in vec3 vCol; in float vSoft; out vec4 o;
void main(){
  float r=length(gl_PointCoord*2.-1.)*1.25;
  float a=1.-smoothstep(1.-vSoft*.9-.08,1.,r);
  a*=mix(1.,.7+.3*smoothstep(.6,.95,r),vSoft);
  o=vec4(vCol*a*1.6,0.);
}
`;

  // Pass 4: dual-kawase bloom, a half-resolution chain.
  var DOWN_FS = `#version 300 es
precision highp float;
#define HDR %HDR%
uniform sampler2D uSrc; uniform vec2 uTx; uniform vec2 uOut; uniform float uFirst;
out vec4 o;
%CODEC%
vec3 s(vec2 uv){ vec3 c=dec(texture(uSrc,uv).rgb); if(uFirst>.5){ float l=max(max(c.r,c.g),c.b); c*=min(1.,24./max(l,1e-4)); } return c; }
void main(){
  vec2 uv=gl_FragCoord.xy/uOut;
  vec3 c=s(uv)*4.+s(uv-uTx)+s(uv+uTx)+s(uv+vec2(uTx.x,-uTx.y))+s(uv+vec2(-uTx.x,uTx.y));
  if(uFirst>.5&&any(isnan(c))) c=vec3(0.);
  o=vec4(enc(c/8.),1.);
}
`;
  var UP_FS = `#version 300 es
precision highp float;
#define HDR %HDR%
uniform sampler2D uSrc; uniform sampler2D uAdd; uniform vec2 uTx; uniform vec2 uOut;
out vec4 o;
%CODEC%
vec3 s(vec2 uv){ return dec(texture(uSrc,uv).rgb); }
void main(){
  vec2 uv=gl_FragCoord.xy/uOut, h=uTx*.5;
  vec3 c=s(uv+vec2(-h.x*2.,0.))+s(uv+vec2(h.x*2.,0.))+s(uv+vec2(0.,-h.y*2.))+s(uv+vec2(0.,h.y*2.))
        +(s(uv+vec2(-h.x,h.y))+s(uv+vec2(h.x,h.y))+s(uv+vec2(h.x,-h.y))+s(uv+vec2(-h.x,-h.y)))*2.;
  o=vec4(enc(c/12.+dec(texture(uAdd,uv).rgb)),1.);
}
`;
  // Pass 5: depth of field, bloom, exposure, ACES, vignette, grain; to the canvas.
  var FINAL_FS = `#version 300 es
precision highp float;
#define HDR %HDR%
uniform sampler2D uScene; uniform sampler2D uBloom; uniform sampler2D uD1; uniform sampler2D uD2;
uniform vec2 uOut; uniform float uFocus, uDof, uBloomK, uExpo, uGrain;
out vec4 o;
%CODEC%
float h12(vec2 p){vec3 q=fract(vec3(p.xyx)*.1031);q+=dot(q,q.yzx+33.33);return fract((q.x+q.y)*q.z);}
vec3 aces(vec3 x){return clamp((x*(2.51*x+.03))/(x*(2.43*x+.59)+.14),0.,1.);}
void main(){
  vec2 uv=gl_FragCoord.xy/uOut;
  vec4 S=texture(uScene,uv);
  vec3 c=dec(S.rgb); float z=decD(S.a);
  if(uDof>.5){
    float coc=clamp((abs(1.-uFocus/z)-.14)*2.3,0.,1.);
    vec3 b1=dec(texture(uD1,uv).rgb), b2=dec(texture(uD2,uv).rgb);
    c=mix(c,mix(b1,b2,smoothstep(.3,.8,coc)),smoothstep(.04,.4,coc));
  }
  if(uBloomK>0.) c+=dec(texture(uBloom,uv).rgb)*.25*uBloomK;
  c*=uExpo;
  vec2 v=uv-.5; v.x*=uOut.x/uOut.y*.62;
  c*=1.-.62*smoothstep(.1,.85,dot(v,v)*2.2);
  c=aces(c);
  c=pow(c,vec3(1./2.2));
  float g=h12(gl_FragCoord.xy+fract(uGrain)*vec2(97.,131.))+h12(gl_FragCoord.yx*1.37+fract(uGrain*1.7)*vec2(41.,57.))-1.;
  c+=g*(.028*(1.-c*.6)+.004);
  o=vec4(c,1.);
}
`;
  function codec(src, hdr) {
    var cd = hdr
      ? 'vec3 enc(vec3 c){return c;} vec3 dec(vec3 c){return c;} float decD(float d){return d;}'
      : 'vec3 enc(vec3 c){return c/(1.+c);} vec3 dec(vec3 c){return c/max(1.-c,1e-3);} float decD(float d){return exp2(clamp(d,0.,1.)*log2(65.))-1.;}';
    return src.replace('%HDR%', hdr ? '1' : '0').replace('%CODEC%', cd);
  }

  /* ---------- renderer ---------- */

  // Quality ladder, highest first. Under load the renderer steps down it, in this order,
  // before it starts lowering the render scale.
  var LEVELS = [
    { name: 'full',        dof: true,  caustics: true,  bloom: true },
    { name: 'no-dof',      dof: false, caustics: true,  bloom: true },
    { name: 'no-caustics', dof: false, caustics: false, bloom: true },
    { name: 'no-bloom',    dof: false, caustics: false, bloom: false }
  ];
  var minScale = 0.45;

  var gl = null, hdr = false, P = {}, labTex = null, reviveTex = null, cardTex = null, labCanvas = null;
  var T = { room: null, scene: null, down: [], up: [] };
  var labKey = '';
  var dpr = Math.min(window.devicePixelRatio || 1, 2);
  var baseScale = dpr > 1.5 ? 0.75 : 1;
  var scale = baseScale, level = 0;
  var cssW = 0, cssH = 0, frames = 0, rendererName = null;
  var visible = true, onscreen = true;
  var rafId = 0, lastT = 0;
  var heroTimer = 0;
  var heroPending = !reduced;
  var intervals = [], renderTimes = [], goodRuns = 0, saw60Hz = false, lastRenderMs = 0, medianRenderMs = 0;
  var ready = false;
  var lastFs = null;
  var pinned = false;

  function showStill() {
    root.dataset.render = 'still';
    canvas.hidden = true;
    var img = doc.getElementById('still');
    img.alt = 'A still render of a corked glass jar on an attic workbench, with a paper website suspended in amber fluid.';
    img.src = img.getAttribute('data-src');
    img.hidden = false;
    doc.getElementById('still-note').hidden = false;
    scene.setAttribute('aria-label', img.alt + ' WebGL2 is unavailable, so the jar cannot be turned or uncorked here.');
    uncorkBtn.disabled = true;
    muteBtn.disabled = true;
    var done = function () { root.dataset.ready = '1'; };
    if (img.complete) done(); else { img.onload = done; img.onerror = done; }
  }

  function program(vsrc, fsrc) {
    var p = gl.createProgram();
    var vs = gl.createShader(gl.VERTEX_SHADER), fs = gl.createShader(gl.FRAGMENT_SHADER);
    gl.shaderSource(vs, vsrc); gl.compileShader(vs);
    gl.shaderSource(fs, fsrc); gl.compileShader(fs);
    gl.attachShader(p, vs); gl.attachShader(p, fs);
    gl.linkProgram(p);
    return { p: p, vs: vs, fs: fs, u: {} };
  }
  function loc(pr, name) {
    if (!(name in pr.u)) pr.u[name] = gl.getUniformLocation(pr.p, name);
    return pr.u[name];
  }

  // Half-float targets keep the lamp's real brightness for bloom; without them, a Reinhard-encoded RGBA8 stands in.
  function probeHdr() {
    if (!gl.getExtension('EXT_color_buffer_float')) return false;
    var t = gl.createTexture(), fb = gl.createFramebuffer();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, 4, 4, 0, gl.RGBA, gl.HALF_FLOAT, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
    var ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.deleteFramebuffer(fb); gl.deleteTexture(t);
    return ok;
  }

  function initGL() {
    try {
      gl = canvas.getContext('webgl2', { antialias: false, alpha: false, depth: false, stencil: false, powerPreference: 'high-performance', preserveDrawingBuffer: false });
    } catch (e) { gl = null; }
    if (!gl) return false;
    var par = gl.getExtension('KHR_parallel_shader_compile');
    var info = gl.getExtension('WEBGL_debug_renderer_info');
    rendererName = info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
    if (/SwiftShader/i.test(rendererName)) {
      // Touch the complete post chain before ready; frame-time samples can then
      // step down without a first-use shader stall during an interaction.
      level = 0;
      minScale = 0.22;
      baseScale = scale = minScale;
    }
    hdr = probeHdr();

    var head = common(hdr);
    P.room = program(VERT, head + ROOM_FS);
    P.comp = program(VERT, head + COMP_FS);
    P.motes = program(head + MOTE_VS, head + MOTE_FS);
    P.down = program(VERT, codec(DOWN_FS, hdr));
    P.up = program(VERT, codec(UP_FS, hdr));
    P.fin = program(VERT, codec(FINAL_FS, hdr));

    labCanvas = doc.createElement('canvas');
    labCanvas.width = 640; labCanvas.height = 512;
    var initialDay = reduced ? 0 : SIM.START_DAY;
    var initialStamp = reduced ? 'revived' : null;
    drawLabel(labCanvas, initialDay, initialStamp);
    labKey = initialDay + '|' + (initialStamp || '');
    labTex = makeTex(labCanvas);
    var reviveCanvas = doc.createElement('canvas');
    reviveCanvas.width = 640; reviveCanvas.height = 512;
    drawLabel(reviveCanvas, 0, 'revived');
    reviveTex = makeTex(reviveCanvas);
    var cardCanvas = doc.createElement('canvas');
    cardCanvas.width = 480; cardCanvas.height = 600;
    drawCard(cardCanvas);
    cardTex = makeTex(cardCanvas);
    gl.bindVertexArray(gl.createVertexArray());

    var list = Object.keys(P).map(function (k) { return P[k]; });
    var finishLink = function (index) {
      if (index < list.length) {
        var pr = list[index];
        if (!gl.getProgramParameter(pr.p, gl.LINK_STATUS)) {
          console.warn('specimen: shader failed', gl.getShaderInfoLog(pr.vs), gl.getShaderInfoLog(pr.fs), gl.getProgramInfoLog(pr.p));
          showStill();
          return;
        }
        // A shader status query can synchronize with SwiftShader. Yield between
        // programs so checking the complete set cannot become a long task.
        setTimeout(function () { finishLink(index + 1); }, 0);
        return;
      }
      ready = true;
      lastLabel = lastStatus = '';
      root.dataset.render = 'webgl';
      canvas.hidden = false;
      doc.getElementById('still').hidden = true;
      doc.getElementById('still-note').hidden = true;
      uncorkBtn.disabled = false;
      muteBtn.disabled = false;
      syncDom();
      resize();
      wake();
      scheduleClock();
      if (!reduced) heroTimer = setTimeout(function () {
        heroTimer = 0;
        heroPending = false;
        if (ready && !sim.bulb.on) switchBulb(true, 1.15);
      }, SIM.BULB_AT * 1000);
    };
    if (par) {
      var poll = function () {
        if (gl.isContextLost()) return;
        for (var i = 0; i < list.length; i++) {
          if (!gl.getProgramParameter(list[i].p, par.COMPLETION_STATUS_KHR)) { setTimeout(poll, 16); return; }
        }
        finishLink(0);
      };
      poll();
    } else finishLink(0);
    return true;
  }

  function makeTex(cv) {
    var t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, cv);
    return t;
  }
  function upload(t, cv) {
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, cv);
  }

  function target(w, h) {
    var t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    if (hdr) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, w, h, 0, gl.RGBA, gl.HALF_FLOAT, null);
    else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    var fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
    return { tex: t, fb: fb, w: w, h: h };
  }
  function drop(t) { if (t) { gl.deleteTexture(t.tex); gl.deleteFramebuffer(t.fb); } }

  function allocate(w, h) {
    if (T.room && T.room.w === w && T.room.h === h) return;
    [T.room, T.scene].concat(T.down, T.up).forEach(drop);
    T.room = target(w, h);
    T.scene = target(w, h);
    T.down = []; T.up = [];
    var dw = w, dh = h;
    for (var i = 0; i < 4; i++) {
      dw = Math.max(1, dw >> 1); dh = Math.max(1, dh >> 1);
      T.down.push(target(dw, dh));
    }
    for (var j = 0; j < 3; j++) T.up.push(target(T.down[j].w, T.down[j].h));
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  function resize() {
    var r = canvas.getBoundingClientRect();
    cssW = r.width; cssH = r.height;
    sizeCanvas();
    wake();
  }
  function sizeCanvas() {
    var w = Math.max(1, Math.round(cssW * dpr * scale));
    var h = Math.max(1, Math.round(cssH * dpr * scale));
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    if (gl && ready) allocate(w, h);
  }

  // Reuse the descriptors and typed fingerprint buffer across rendered frames.
  var uniformCache = null, printCache = new Float32Array(32);
  function frameUniforms(fs, w, h) {
    var dry = dryness(), B = sim.bulb, L = LEVELS[level], warm = B.warm, pw = B.power;
    var I = 21 * pw * lerp(0.55, 1, warm);
    if (!uniformCache) {
      uniformCache = {
        uRes: ['2f', 0, 0], uCam: ['3fv', null], uCamM: ['m3', null], uTv: ['1f', 0],
        uJW2L: ['m3', null], uJP: ['3fv', null], uCA: ['3fv', null], uCB: ['3fv', null],
        uFill: ['1f', 0], uDry: ['1f', 0], uDust: ['1f', 0], uGlow: ['1f', 0], uWear: ['1f', 0],
        uTime: ['1f', 0], uSwirl: ['1f', 0], uSwirlA: ['1f', 0], uRipple: ['1f', 0],
        uLift: ['1f', 0], uCorkSeat: ['1f', 0], uFocus: ['1f', 0], uCurl: ['1f', 0], uLantern: ['1f', 0],
        uCaus: ['1f', 0], uSky: ['1f', 0], uPow: ['1f', 0], uRise: ['1f', 0], uDof: ['1f', 0],
        uSlosh: ['2f', 0, 0], uBulb: ['3fv', null], uBulbAx: ['3fv', null],
        uBulbC: ['3f', 0, 0, 0], uPivot: ['3fv', ROOM.PIVOT], uPr: ['4fv', printCache], uPrN: ['1i', 0]
      };
    }
    var U = uniformCache;
    U.uRes[1] = w; U.uRes[2] = h; U.uCam[1] = fs.cam; U.uCamM[1] = fs.camM; U.uTv[1] = fs.tv;
    U.uJW2L[1] = fs.jw2l; U.uJP[1] = fs.jarP; U.uCA[1] = fs.cork.a; U.uCB[1] = fs.cork.b;
    U.uFill[1] = fillFor(sim.day); U.uDry[1] = dry; U.uDust[1] = dustAmount();
    U.uGlow[1] = 0.9 * (1 - dry) + 0.04; U.uWear[1] = clamp(0.25 + sim.age / 40, 0, 1);
    U.uTime[1] = sim.time; U.uSwirl[1] = sim.swirl; U.uSwirlA[1] = sim.swirlA; U.uRipple[1] = sim.ripple;
    U.uLift[1] = sim.lift.x * 0.55; U.uCorkSeat[1] = sim.phase === 'sealed' ? G.H - G.CORK_IN : 99;
    U.uFocus[1] = fs.focus; U.uCurl[1] = sim.curl; U.uLantern[1] = sim.lantern;
    U.uCaus[1] = L.caustics ? 1 : 0; U.uSky[1] = lerp(0.22, 1, smooth(pw)); U.uPow[1] = pw;
    U.uRise[1] = sim.riseT; U.uDof[1] = L.dof ? 1 : 0;
    U.uSlosh[1] = sim.slosh.x; U.uSlosh[2] = sim.slosh.z;
    U.uBulb[1] = fs.bulb; U.uBulbAx[1] = fs.bulbAx;
    U.uBulbC[1] = I; U.uBulbC[2] = (0.32 + 0.32 * warm) * I; U.uBulbC[3] = (0.08 + 0.25 * warm) * I;
    printCache.fill(0);
    for (var i = 0; i < sim.prints.length; i++) {
      var p = sim.prints[i];
      printCache[i * 4] = p.th; printCache[i * 4 + 1] = p.y; printCache[i * 4 + 2] = p.ang; printCache[i * 4 + 3] = p.str;
    }
    U.uPrN[1] = sim.prints.length;
    return U;
  }
  function setUniforms(pr, U) {
    for (var k in U) {
      var l = loc(pr, k), v = U[k];
      if (l === null) continue;
      switch (v[0]) {
        case '1f': gl.uniform1f(l, v[1]); break;
        case '2f': gl.uniform2f(l, v[1], v[2]); break;
        case '3f': gl.uniform3f(l, v[1], v[2], v[3]); break;
        case '3fv': gl.uniform3fv(l, v[1]); break;
        case '4fv': gl.uniform4fv(l, v[1]); break;
        case 'm3': gl.uniformMatrix3fv(l, false, v[1]); break;
        case '1i': gl.uniform1i(l, v[1]); break;
      }
    }
  }
  function bindTex(pr, name, unit, tex) {
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.uniform1i(loc(pr, name), unit);
  }
  function into(t) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, t ? t.fb : null);
    gl.viewport(0, 0, t ? t.w : canvas.width, t ? t.h : canvas.height);
  }

  function render() {
    var w = canvas.width, h = canvas.height;
    allocate(w, h);
    var fs = frameState(w, h);
    lastFs = fs;
    var labDay = sim.phase === 'reviving' ? 0 : Math.floor(sim.day);
    var key = labDay + '|' + sim.stamp;
    var reviveLabel = labDay === 0 && sim.stamp === 'revived';
    if (key !== labKey && !reviveLabel) { labKey = key; drawLabel(labCanvas, labDay, sim.stamp); upload(labTex, labCanvas); }
    var U = frameUniforms(fs, w, h), L = LEVELS[level];

    into(T.room);
    gl.useProgram(P.room.p); setUniforms(P.room, U);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    into(T.scene);
    gl.useProgram(P.comp.p); setUniforms(P.comp, U);
    bindTex(P.comp, 'uLab', 0, reviveLabel ? reviveTex : labTex);
    bindTex(P.comp, 'uCard', 1, cardTex);
    bindTex(P.comp, 'uRoom', 2, T.room.tex);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    gl.enable(gl.BLEND);
    gl.blendFuncSeparate(gl.ONE, gl.ONE, gl.ZERO, gl.ONE);
    gl.useProgram(P.motes.p); setUniforms(P.motes, U);
    gl.drawArrays(gl.POINTS, 0, N_AIR + N_JAR);
    gl.disable(gl.BLEND);

    if (L.bloom) {
      var src = T.scene;
      gl.useProgram(P.down.p);
      for (var i = 0; i < 4; i++) {
        var dst = T.down[i];
        into(dst);
        bindTex(P.down, 'uSrc', 0, src.tex);
        gl.uniform2f(loc(P.down, 'uTx'), 1 / src.w, 1 / src.h);
        gl.uniform2f(loc(P.down, 'uOut'), dst.w, dst.h);
        gl.uniform1f(loc(P.down, 'uFirst'), i === 0 ? 1 : 0);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        src = dst;
      }
      gl.useProgram(P.up.p);
      for (var j = 2; j >= 0; j--) {
        var out = T.up[j];
        into(out);
        bindTex(P.up, 'uSrc', 0, src.tex);
        bindTex(P.up, 'uAdd', 1, T.down[j].tex);
        gl.uniform2f(loc(P.up, 'uTx'), 1 / src.w, 1 / src.h);
        gl.uniform2f(loc(P.up, 'uOut'), out.w, out.h);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        src = out;
      }
    }

    into(null);
    gl.useProgram(P.fin.p);
    bindTex(P.fin, 'uScene', 0, T.scene.tex);
    bindTex(P.fin, 'uBloom', 1, T.up[0].tex);
    bindTex(P.fin, 'uD1', 2, T.down[0].tex);
    bindTex(P.fin, 'uD2', 3, T.down[1].tex);
    gl.uniform2f(loc(P.fin, 'uOut'), w, h);
    gl.uniform1f(loc(P.fin, 'uFocus'), fs.focus);
    gl.uniform1f(loc(P.fin, 'uDof'), L.dof ? 1 : 0);
    gl.uniform1f(loc(P.fin, 'uBloomK'), L.bloom ? 0.34 : 0);
    gl.uniform1f(loc(P.fin, 'uExpo'), 1.15);
    gl.uniform1f(loc(P.fin, 'uGrain'), reduced ? 0.37 : sim.time);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    frames++;
    if (frames === 1) requestAnimationFrame(function () { root.dataset.ready = '1'; });
  }

  // A frame is scheduled only for a moving transition or a visible change.
  function wake() {
    if (!ready || rafId || !visible || !onscreen) return;
    rafId = requestAnimationFrame(frame);
  }

  function frame(now) {
    // Reserve the scheduler while stepping: a phase transition can call wake()
    // from inside step(), and must not start a second RAF chain.
    rafId = -1;
    var moving = lastT > 0;
    var dt = moving ? Math.min((now - lastT) / 1000, 0.1) : 1 / 60;
    step(dt);
    sizeCanvas();
    var drawStarted = performance.now();
    render();
    lastRenderMs = performance.now() - drawStarted;
    var anim = animating();
    if (moving && anim && !pinned) adapt(dt, lastRenderMs);
    syncDom();
    if (visible && onscreen && animating()) {
      lastT = now;
      rafId = requestAnimationFrame(frame);
    } else { lastT = 0; rafId = 0; }
  }

  // Use cadence spread to distinguish a display cap from an overloaded renderer.
  function adapt(dt, renderMs) {
    intervals.push(dt);
    renderTimes.push(renderMs);
    if (intervals.length < 30) return;
    var sorted = intervals.slice().sort(function (a, b) { return a - b; });
    var sortedRender = renderTimes.slice().sort(function (a, b) { return a - b; });
    var med = sorted[15];
    var spread = sorted[26] - sorted[3];
    medianRenderMs = sortedRender[15];
    intervals.length = 0;
    renderTimes.length = 0;
    if (med > .010 && med < .023) saw60Hz = true;
    // Exempt a clean display-capped 30 Hz only if 60 Hz has never been seen
    // and the renderer itself still fits the frame budget.
    if (!saw60Hz && med > .028 && med < .038 && spread < .0045 && medianRenderMs < 17.5) { goodRuns = 0; return; }
    if (med > 0.0185 || medianRenderMs > 18.5) {
      goodRuns = 0;
      if (level < LEVELS.length - 1) level++;
      else if (scale > minScale) scale = Math.max(minScale, scale * 0.85);
    } else if (med < 0.0175 && spread < .005 && medianRenderMs < 17.5) {
      if (++goodRuns >= 4) {
        goodRuns = 0;
        if (scale < baseScale) scale = Math.min(baseScale, scale / 0.85);
        else if (level > 0) level--;
      }
    } else goodRuns = 0;
  }

  /* ---------- input ---------- */

  var ptr = null;
  function touched() { sim.lastInput = performance.now(); }
  function localXY(e) {
    var r = canvas.getBoundingClientRect();
    return { x: (e.clientX - r.left) * canvas.width / r.width, y: (e.clientY - r.top) * canvas.height / r.height };
  }
  function pick(e) {
    if (!lastFs) return { kind: 'none' };
    var q = localXY(e);
    var rd = rayFor(lastFs, q.x, q.y, canvas.width, canvas.height);
    var tc = hitCork(lastFs, lastFs.cam, rd);
    var hj = hitJar(lastFs, lastFs.cam, rd);
    if (tc > 0 && (!hj || tc < hj.t)) return { kind: 'cork' };
    if (hj) return { kind: 'jar', th: hj.th, y: hj.y };
    if (hitBulb(lastFs, lastFs.cam, rd) > 0) return { kind: 'bulb' };
    return { kind: 'none' };
  }

  canvas.addEventListener('pointerdown', function (e) {
    if (!ready || (e.button !== undefined && e.button > 0)) return;
    touched();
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
      if (e.pointerType === 'mouse' && ready) {
        var k = pick(e).kind;
        canvas.classList.toggle('is-over-cork', k === 'cork' || k === 'bulb');
      }
      return;
    }
    if (e.pointerId !== ptr.id) return;
    touched();
    var dx = e.clientX - ptr.x, dy = e.clientY - ptr.y;
    var tx = e.clientX - ptr.x0, ty = e.clientY - ptr.y0;
    ptr.x = e.clientX; ptr.y = e.clientY;
    if (ptr.mode === 'pending' && Math.hypot(tx, ty) > 6) {
      clearTimeout(ptr.hold);
      if (ptr.hit.kind === 'jar' && ty < -8 && Math.abs(ty) > Math.abs(tx)) startLift(0);
      else ptr.mode = 'orbit';
    }
    if (ptr.mode === 'orbit') {
      var kk = 5.5 / Math.max(320, canvas.clientWidth);
      sim.yawTo -= dx * kk;
      sim.pitchTo = clamp(sim.pitchTo + dy * 0.003, 0.04, 0.36);
      sim.yawVel = -dx * kk * 50;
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
    if (ptr.mode === 'pending' && ptr.hit.kind === 'bulb') switchBulb(!sim.bulb.on, 0.35);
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
    if (!ready && k !== 'm' && k !== 'M') return;
    if (k === 'ArrowLeft') sim.yawTo += stepA;
    else if (k === 'ArrowRight') sim.yawTo -= stepA;
    else if (k === 'ArrowUp') sim.pitchTo = clamp(sim.pitchTo + 0.05, 0.04, 0.36);
    else if (k === 'ArrowDown') sim.pitchTo = clamp(sim.pitchTo - 0.05, 0.04, 0.36);
    else if (k === 'l' || k === 'L' || k === ' ') {
      if (!e.repeat && !liftKeyDown) {
        liftKeyDown = true;
        if (k === ' ' || !sim.lift.to) { sim.lift.to = 1; gripPrints(); kick(0.02, 0.08); }
        else { sim.lift.to = 0; kick(0, -0.05); }
        syncDom();
      }
    }
    else if (k === 'u' || k === 'U' || k === 'Enter') toggleCork();
    else if (k === 'b' || k === 'B') { if (!e.repeat) switchBulb(!sim.bulb.on, 0.35); }
    else if ((k === 'm' || k === 'M') && root.dataset.render !== 'still') setMuted(!sim.muted);
    else if (k === ']') scrub(1);
    else if (k === '[') scrub(-1);
    else used = false;
    if (used) { e.preventDefault(); touched(); wake(); }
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
  uncorkBtn.addEventListener('click', function () { touched(); toggleCork(); });
  muteBtn.addEventListener('click', function () { setMuted(!sim.muted); });
  doc.addEventListener('keydown', function (e) {
    if (e.target === scene || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.target && (e.target.tagName === 'BUTTON' || e.target.tagName === 'A') && (e.key === 'Enter' || e.key === ' ')) return;
    if ((e.key === 'm' || e.key === 'M') && root.dataset.render !== 'still') setMuted(!sim.muted);
  });

  /* ---------- lifecycle ---------- */

  doc.addEventListener('visibilitychange', function () {
    visible = doc.visibilityState === 'visible';
    lastT = 0;
    if (visible) wake();
    scheduleClock();
  });
  if ('IntersectionObserver' in window) {
    new IntersectionObserver(function (entries) {
      onscreen = entries[entries.length - 1].isIntersecting;
      lastT = 0;
      if (onscreen) wake();
      scheduleClock();
    }).observe(canvas);
  }
  canvas.addEventListener('webglcontextlost', function (e) {
    e.preventDefault();
    ready = false;
    if (rafId > 0) cancelAnimationFrame(rafId);
    rafId = 0;
    lastT = 0;
    ptr = null;
    sim.dragging = false;
    if (heroTimer) clearTimeout(heroTimer);
    if (clockTimer) clearTimeout(clockTimer);
    P = {}; T.room = T.scene = null; T.down = []; T.up = [];
    labTex = reviveTex = cardTex = labCanvas = null;
    showStill();
  });
  canvas.addEventListener('webglcontextrestored', function () {
    ready = false;
    canvas.hidden = false;
    if (initGL()) resize();
    else showStill();
  });

  window.specimen = {
    inspect: function () {
      return {
        state: sim.phase, corked: isCorked(), day: sim.day, fill: fillFor(sim.day), dust: dustAmount(),
        prints: sim.prints.length, yaw: sim.yaw, pitch: sim.pitch, lift: sim.lift.x, muted: sim.muted,
        bulb: { on: sim.bulb.on, power: sim.bulb.power, swing: Math.hypot(sim.bulb.ax, sim.bulb.az) },
        curl: sim.curl, lantern: sim.lantern, settled: !heroPending && !animating(),
        reducedMotion: reduced, renderScale: scale, baseScale: baseScale, dpr: dpr, effectiveDpr: dpr * scale,
        quality: LEVELS[level].name, hdr: hdr, frames: frames, saw60Hz: saw60Hz,
        lastRenderMs: lastRenderMs, medianRenderMs: medianRenderMs,
        webgl: root.dataset.render === 'webgl', renderer: rendererName, audio: audio.info()
      };
    },
    // For the measurement harness: pin a quality level (0 = full .. 3 = no bloom) and the render scale.
    pin: function (lv, sc) { level = clamp(lv | 0, 0, LEVELS.length - 1); if (sc) { scale = sc; baseScale = sc; } intervals.length = 0; renderTimes.length = 0; pinned = true; wake(); },
    corkPoint: function () { return clientPoint(lastFs && lerp3(lastFs.cork.a, lastFs.cork.b, 0.75)); },
    jarPoint: function () { return clientPoint(lastFs && xform(lastFs.jl2w, lastFs.jarP, [0, 1.05, 0])); },
    bulbPoint: function () { return clientPoint(lastFs && lastFs.bulb); }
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
  audio.prepare();
  resize();
  if ('ResizeObserver' in window) new ResizeObserver(resize).observe(canvas);
  else window.addEventListener('resize', resize);
})();
