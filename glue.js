// GameCast Stage 0 — Route B page glue.
// The mGBA core (gc-core.js / gc-core.wasm, single-threaded, no
// SharedArrayBuffer) runs beside the Godot console in the same page.
// This file owns the core: ROM loading, frame pacing, drawing to the
// #gc-screen canvas (smoothed scaling), keyboard input, save states,
// SRAM persistence (localStorage, guarded), and the window.GC* API the
// Godot console calls through JavaScriptBridge.
(function () {
  "use strict";

  var W = 240, H = 160;
  var KEY = { A: 1, B: 2, SELECT: 4, START: 8, RIGHT: 16, LEFT: 32, UP: 64, DOWN: 128, R: 256, L: 512 };
  var ROMS = { "pocket-posse": "pocket-posse.gba", "lone-star-legend": "lone-star-legend.gba" };

  var M = null;              // emscripten module
  var api = {};              // cwrapped core functions
  var ready = false;
  var currentRom = null;     // ROM key, e.g. "pocket-posse"
  var speed = 1;             // 1, 2 or 4 emulated frames per 60fps tick
  var touchMask = 0;         // keys held via Godot console touch buttons
  var kbMask = 0;            // keys held via physical keyboard
  var savedState = null;     // Uint8Array, one save-state slot (Stage 0 proof)
  var framesTotal = 0;
  var statFrames = 0;        // frames in current stats window
  var statCoreMs = 0;        // core ms in current stats window
  var statFps = 0, statCoreMsAvg = 0, statLastT = performance.now();
  var gameTitle = "";

  var screen = document.getElementById("gc-screen");
  var sctx = screen ? screen.getContext("2d") : null;
  if (sctx) sctx.imageSmoothingEnabled = true; // smoothed scaling (spec default)
  var off = document.createElement("canvas");
  off.width = W; off.height = H;
  var offCtx = off.getContext("2d");
  var img = offCtx.createImageData(W, H);

  function log() { console.log.apply(console, ["[gamecast]"].concat([].slice.call(arguments))); }

  function cwrapAll() {
    var sig = {
      gc_alloc: ["number", ["number"]], gc_free: [null, ["number"]],
      gc_load_rom: ["number", ["number", "number"]],
      gc_run_frame: [null, []], gc_frame_rgba: ["number", []],
      gc_set_keys: [null, ["number"]], gc_frame_counter: ["number", []],
      gc_state_size: ["number", []], gc_save_state: ["number", ["number"]],
      gc_load_state: ["number", ["number", "number"]],
      gc_sram_size: ["number", []], gc_sram_ptr: ["number", []],
      gc_sram_restore: ["number", ["number", "number"]]
    };
    for (var n in sig) api[n] = M.cwrap(n, sig[n][0], sig[n][1]);
    api.gc_game_code = M.cwrap("gc_game_code", null, ["number"]);
    api.gc_game_title = M.cwrap("gc_game_title", null, ["number"]);
  }

  function readAscii(ptr, len) {
    var s = "";
    for (var i = 0; i < len; i++) {
      var c = M.HEAPU8[ptr + i];
      if (c === 0) break;
      s += String.fromCharCode(c);
    }
    return s;
  }

  // ---- SRAM persistence (guarded; browser storage can be unavailable) ----
  function sramKey() { return "gamecast.sram." + currentRom; }
  function persistSram() {
    if (!ready || !currentRom) return;
    try {
      var size = api.gc_sram_size();
      var ptr = api.gc_sram_ptr();
      if (!size || !ptr) return;
      var bytes = M.HEAPU8.subarray(ptr, ptr + size);
      var bin = "";
      for (var i = 0; i < bytes.length; i += 8192)
        bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
      localStorage.setItem(sramKey(), btoa(bin));
    } catch (e) { /* storage unavailable or evicted: game still runs */ }
  }
  function restoreSram() {
    if (!currentRom) return;
    try {
      var b64 = localStorage.getItem(sramKey());
      if (!b64) return;
      var bin = atob(b64);
      var size = api.gc_sram_size();
      if (bin.length !== size) return;
      var ptr = api.gc_alloc(size);
      for (var i = 0; i < size; i++) M.HEAPU8[ptr + i] = bin.charCodeAt(i);
      api.gc_sram_restore(ptr, size);
      api.gc_free(ptr);
      log("SRAM restored for", currentRom, size, "bytes");
    } catch (e) { /* ignore: no save yet or storage blocked */ }
  }

  // ---- ROM loading ----
  function loadRom(name) {
    var file = ROMS[name];
    if (!file) { log("unknown ROM", name); return Promise.resolve(false); }
    return fetch(file).then(function (r) {
      if (!r.ok) throw new Error("fetch " + file + " -> " + r.status);
      return r.arrayBuffer();
    }).then(function (buf) {
      if (currentRom) persistSram();
      var data = new Uint8Array(buf);
      var ptr = api.gc_alloc(data.length);
      M.HEAPU8.set(data, ptr);
      var ok = api.gc_load_rom(ptr, data.length);
      api.gc_free(ptr);
      if (!ok) { log("gc_load_rom failed for", name); return false; }
      currentRom = name;
      framesTotal = 0; statFrames = 0; statCoreMs = 0;
      savedState = null;
      var tptr = api.gc_alloc(32);
      api.gc_game_title(tptr);
      gameTitle = readAscii(tptr, 32);
      api.gc_free(tptr);
      restoreSram();
      log("ROM loaded:", name, "title:", gameTitle);
      return true;
    }).catch(function (e) { log("loadRom error", e); return false; });
  }

  // ---- Frame loop: requestAnimationFrame, 60fps pacing x speed ----
  var acc = 0, lastT = 0;
  function loop(t) {
    requestAnimationFrame(loop);
    if (!ready || !currentRom) return;
    if (!lastT) lastT = t;
    var elapsed = t - lastT;
    lastT = t;
    acc += elapsed * 60 / 1000 * speed;      // emulated frames due
    var n = Math.floor(acc);
    if (n > 8 * speed) n = 8 * speed;        // cap catch-up after a stall
    acc -= Math.floor(acc) > n ? n : Math.floor(acc);
    if (n <= 0) return;
    api.gc_set_keys(touchMask | kbMask);
    var t0 = performance.now();
    for (var i = 0; i < n; i++) api.gc_run_frame();
    var dt = performance.now() - t0;
    framesTotal += n; statFrames += n; statCoreMs += dt;
    // stats window: refresh ~1x/sec
    if (t - statLastT >= 1000) {
      var secs = (t - statLastT) / 1000;
      statFps = Math.round(statFrames / secs);
      statCoreMsAvg = statFrames ? +(statCoreMs / statFrames).toFixed(3) : 0;
      statFrames = 0; statCoreMs = 0; statLastT = t;
    }
    // draw latest frame: core RGBA -> offscreen -> smoothed upscale
    var p = api.gc_frame_rgba();
    img.data.set(M.HEAPU8.subarray(p, p + W * H * 4));
    offCtx.putImageData(img, 0, 0);
    if (sctx) {
      sctx.imageSmoothingEnabled = true;
      sctx.drawImage(off, 0, 0, screen.width, screen.height);
    }
  }

  // ---- Keyboard: arrows + Z/X/Enter/Shift (GBA A/B/Start/Select) ----
  var KB = {
    ArrowRight: KEY.RIGHT, ArrowLeft: KEY.LEFT, ArrowUp: KEY.UP, ArrowDown: KEY.DOWN,
    KeyZ: KEY.B, KeyX: KEY.A, Enter: KEY.START, ShiftRight: KEY.SELECT, ShiftLeft: KEY.SELECT,
    KeyA: KEY.L, KeyS: KEY.R
  };
  window.addEventListener("keydown", function (e) {
    var bit = KB[e.code];
    if (bit) { kbMask |= bit; e.preventDefault(); }
  });
  window.addEventListener("keyup", function (e) {
    var bit = KB[e.code];
    if (bit) { kbMask &= ~bit; e.preventDefault(); }
  });

  setInterval(persistSram, 5000);
  document.addEventListener("visibilitychange", function () {
    if (document.hidden) persistSram();
  });

  // ---- Public API for the Godot console (and for tests) ----
  window.GCStats = function () {
    return JSON.stringify({
      fps: statFps, coreMs: statCoreMsAvg, frames: framesTotal,
      gameTitle: gameTitle, rom: currentRom || "", speed: speed, ready: ready
    });
  };
  window.GCKeys = function (mask) { touchMask = mask | 0; };
  window.GCSetSpeed = function (n) {
    if (n === 1 || n === 2 || n === 4) { speed = n; log("speed", n + "x"); }
  };
  window.GCLoadRom = function (name) { return loadRom(name); };
  window.GCSaveState = function () {
    if (!ready || !currentRom) return false;
    var size = api.gc_state_size();
    var ptr = api.gc_alloc(size);
    var ok = api.gc_save_state(ptr);
    if (ok) {
      savedState = new Uint8Array(M.HEAPU8.subarray(ptr, ptr + size));
      log("save state saved,", size, "bytes at frame", framesTotal);
    }
    api.gc_free(ptr);
    persistSram();
    return !!ok;
  };
  window.GCLoadState = function () {
    if (!ready || !currentRom || !savedState) return false;
    var ptr = api.gc_alloc(savedState.length);
    M.HEAPU8.set(savedState, ptr);
    var ok = api.gc_load_state(ptr, savedState.length);
    api.gc_free(ptr);
    log("save state loaded, ok:", !!ok);
    return !!ok;
  };

  // ---- Boot ----
  if (typeof GCCore === "undefined") {
    log("GCCore factory missing: gc-core.js did not load");
    return;
  }
  GCCore({ print: function () {}, printErr: function () { log.apply(null, arguments); } })
    .then(function (mod) {
      M = mod;
      cwrapAll();
      ready = true;
      requestAnimationFrame(loop);
      return loadRom("pocket-posse");
    })
    .catch(function (e) { log("core init failed", e); });
})();
