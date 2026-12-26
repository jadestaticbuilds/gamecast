// GameCast Stage 1 — Route B page glue.
// The mGBA core (gc-core.js / gc-core.wasm, single-threaded, no
// SharedArrayBuffer) runs beside the Godot handheld in the same page.
// This file owns the core: ROM loading (bundled + load-your-own), the
// boot emblem sweep drawn on the screen canvas, frame pacing, drawing
// to the #gc-screen canvas (smoothed), keyboard input, save states,
// SRAM persistence (localStorage, guarded), screen-rect sync with the
// Godot shell, and the window.GC* API the handheld calls through
// JavaScriptBridge.
//
// States: "idle" (shelf up, standby emblem on the screen), "boot"
// (emblem sweep playing), "game" (a cartridge is running), "error"
// (a cartridge was refused; message drawn on the screen).
(function () {
  "use strict";

  var W = 240, H = 160;
  var KEY = { A: 1, B: 2, SELECT: 4, START: 8, RIGHT: 16, LEFT: 32, UP: 64, DOWN: 128, R: 256, L: 512 };
  var ROMS = { "pocket-posse": "pocket-posse.gba", "lone-star-legend": "lone-star-legend.gba" };
  var UNSUPPORTED = "This cartridge isn't supported by GameCast";

  var M = null;              // emscripten module
  var api = {};              // cwrapped core functions
  var ready = false;
  var currentRom = null;     // ROM key: bundled name or "file:<code>"
  var speed = 1;             // 1, 2 or 4 emulated frames per 60fps tick
  var touchMask = 0;         // keys held via Godot deck buttons
  var kbMask = 0;            // keys held via physical keyboard
  var savedState = null;     // Uint8Array, one save-state slot
  var framesTotal = 0;
  var statFrames = 0, statCoreMs = 0;
  var statFps = 0, statCoreMsAvg = 0, statLastT = performance.now();
  var gameTitle = "";
  var state = "idle";        // idle | boot | game | error
  var message = "";
  var screenRect = null;     // [fx, fy, fw, fh] fractions of the window
  var screenVisible = true;
  var pendingLoad = null;    // function -> Promise<bool>, run after sweep
  var sweepT0 = 0;
  var SWEEP_MS = 1500;

  var screen = document.getElementById("gc-screen");
  var sctx = screen ? screen.getContext("2d") : null;
  var off = document.createElement("canvas");
  off.width = W; off.height = H;
  var offCtx = off.getContext("2d");
  var img = offCtx.createImageData(W, H);

  var emblem = new Image();
  emblem.src = "emblem.png";
  emblem.addEventListener("load", function () { redrawStatic(); });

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

  // ---- tiny guarded storage helpers (settings live here too) ----
  window.GCStoreGet = function (k) {
    try { return localStorage.getItem(k) || ""; } catch (e) { return ""; }
  };
  window.GCStoreSet = function (k, v) {
    try { localStorage.setItem(k, v); } catch (e) { /* storage blocked */ }
  };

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
  function loadBytes(data, key) {
    if (currentRom) persistSram();
    var ptr = api.gc_alloc(data.length);
    M.HEAPU8.set(data, ptr);
    var ok = api.gc_load_rom(ptr, data.length);
    api.gc_free(ptr);
    if (!ok) return false;
    var tptr = api.gc_alloc(32);
    api.gc_game_title(tptr);
    var title = readAscii(tptr, 32);
    api.gc_game_code(tptr);
    var code = readAscii(tptr, 8);
    api.gc_free(tptr);
    if (!title) return false;
    gameTitle = title;
    currentRom = key || ("file:" + (code || title));
    framesTotal = 0; statFrames = 0; statCoreMs = 0;
    savedState = null;
    restoreSram();
    log("ROM loaded:", currentRom, "title:", gameTitle);
    return true;
  }
  function loadBundled(name) {
    var file = ROMS[name];
    if (!file) return Promise.resolve(false);
    return fetch(file).then(function (r) {
      if (!r.ok) throw new Error("fetch " + file + " -> " + r.status);
      return r.arrayBuffer();
    }).then(function (buf) {
      return loadBytes(new Uint8Array(buf), name);
    }).catch(function (e) { log("loadBundled error", e); return false; });
  }

  // ---- screen drawing: standby / sweep / error / game ----
  function drawStandby() {
    if (!sctx) return;
    var w = screen.width, h = screen.height;
    sctx.fillStyle = "#000";
    sctx.fillRect(0, 0, w, h);
    if (emblem.complete && emblem.naturalWidth) {
      var s = Math.min(w, h) * 0.92;
      sctx.save();
      sctx.globalAlpha = 0.95;
      sctx.drawImage(emblem, (w - s) / 2, (h - s) / 2, s, s);
      sctx.restore();
    }
  }
  function drawError() {
    if (!sctx) return;
    var w = screen.width, h = screen.height;
    sctx.fillStyle = "#000";
    sctx.fillRect(0, 0, w, h);
    sctx.fillStyle = "#f2f2f2";
    sctx.textAlign = "center";
    sctx.textBaseline = "middle";
    var fs = Math.max(13, Math.round(h * 0.085));
    sctx.font = "bold " + fs + "px system-ui, sans-serif";
    var words = message.split(" ");
    var lines = [], line = "";
    for (var i = 0; i < words.length; i++) {
      var t = line ? line + " " + words[i] : words[i];
      if (sctx.measureText(t).width > w * 0.86 && line) { lines.push(line); line = words[i]; }
      else line = t;
    }
    if (line) lines.push(line);
    var lh = fs * 1.35;
    for (var j = 0; j < lines.length; j++)
      sctx.fillText(lines[j], w / 2, h / 2 + (j - (lines.length - 1) / 2) * lh);
  }
  function drawSweep(now) {
    if (!sctx) return;
    var w = screen.width, h = screen.height;
    var p = Math.min(1, (now - sweepT0) / SWEEP_MS);
    sctx.fillStyle = "#000";
    sctx.fillRect(0, 0, w, h);
    if (emblem.complete && emblem.naturalWidth) {
      var ease = 1 - Math.pow(1 - Math.min(1, p / 0.62), 3);
      var s = Math.min(w, h) * (0.80 + 0.14 * ease);
      sctx.save();
      sctx.globalAlpha = ease;
      sctx.drawImage(emblem, (w - s) / 2, (h - s) / 2 - h * 0.03, s, s);
      sctx.restore();
      // shine band sweeping across the emblem
      if (p > 0.28 && p < 0.88) {
        var sp = (p - 0.28) / 0.60;
        var bx = (w / 2 - s / 2) + sp * s * 1.3 - s * 0.15;
        var grad = sctx.createLinearGradient(bx - s * 0.16, 0, bx + s * 0.16, 0);
        grad.addColorStop(0, "rgba(255,255,255,0)");
        grad.addColorStop(0.5, "rgba(210,255,225,0.30)");
        grad.addColorStop(1, "rgba(255,255,255,0)");
        sctx.save();
        sctx.beginPath();
        sctx.rect(w / 2 - s / 2, h / 2 - s / 2 - h * 0.03, s, s);
        sctx.clip();
        sctx.fillStyle = grad;
        sctx.fillRect(bx - s * 0.2, 0, s * 0.4, h);
        sctx.restore();
      }
    }
    if (p > 0.5) {
      sctx.save();
      sctx.globalAlpha = Math.min(1, (p - 0.5) / 0.4);
      sctx.fillStyle = "#d9f5e3";
      sctx.textAlign = "center";
      sctx.textBaseline = "middle";
      var fs = Math.max(12, Math.round(h * 0.075));
      sctx.font = "bold " + fs + "px system-ui, sans-serif";
      sctx.fillText("G A M E C A S T", w / 2, h * 0.90);
      sctx.restore();
    }
    if (p >= 1) finishBoot();
  }
  function redrawStatic() {
    if (!sctx || !screenRect) return;
    if (state === "idle") drawStandby();
    else if (state === "error") drawError();
    else if (state === "game") drawGameFrame();
  }
  function drawGameFrame() {
    if (!sctx || !currentRom) return;
    var p = api.gc_frame_rgba();
    img.data.set(M.HEAPU8.subarray(p, p + W * H * 4));
    offCtx.putImageData(img, 0, 0);
    sctx.imageSmoothingEnabled = true; // smoothed scaling (spec default)
    sctx.drawImage(off, 0, 0, screen.width, screen.height);
  }

  // ---- boot sequence ----
  function startBoot(loadFn) {
    pendingLoad = loadFn;
    state = "boot";
    message = "";
    sweepT0 = performance.now();
  }
  function finishBoot() {
    if (state !== "boot" || !pendingLoad) return;
    var fn = pendingLoad;
    pendingLoad = null;
    fn().then(function (ok) {
      if (ok) {
        state = "game";
      } else {
        state = "error";
        message = UNSUPPORTED;
        drawError();
      }
    });
  }
  function skipBoot() {
    if (state === "boot") finishBoot();
  }

  // ---- frame loop ----
  var acc = 0, lastT = 0;
  function loop(t) {
    requestAnimationFrame(loop);
    if (!ready) return;
    if (state === "boot") { drawSweep(t); return; }
    if (state !== "game" || !currentRom) return;
    if (!lastT) lastT = t;
    var elapsed = t - lastT;
    lastT = t;
    acc += elapsed * 60 / 1000 * speed;
    var n = Math.floor(acc);
    if (n > 8 * speed) n = 8 * speed;
    acc -= Math.floor(acc) > n ? n : Math.floor(acc);
    if (n <= 0) return;
    api.gc_set_keys(touchMask | kbMask);
    var t0 = performance.now();
    for (var i = 0; i < n; i++) api.gc_run_frame();
    var dt = performance.now() - t0;
    framesTotal += n; statFrames += n; statCoreMs += dt;
    if (t - statLastT >= 1000) {
      var secs = (t - statLastT) / 1000;
      statFps = Math.round(statFrames / secs);
      statCoreMsAvg = statFrames ? +(statCoreMs / statFrames).toFixed(3) : 0;
      statFrames = 0; statCoreMs = 0; statLastT = t;
    }
    drawGameFrame();
  }

  // ---- keyboard ----
  var KB = {
    ArrowRight: KEY.RIGHT, ArrowLeft: KEY.LEFT, ArrowUp: KEY.UP, ArrowDown: KEY.DOWN,
    KeyZ: KEY.B, KeyX: KEY.A, Enter: KEY.START, ShiftRight: KEY.SELECT, ShiftLeft: KEY.SELECT,
    KeyA: KEY.L, KeyS: KEY.R
  };
  window.addEventListener("keydown", function (e) {
    if (state === "boot") { skipBoot(); return; }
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

  // ---- screen rect sync with the Godot shell ----
  function applyScreen() {
    if (!screen) return;
    if (!screenRect) { screen.style.display = "none"; return; }
    var x = screenRect[0] * window.innerWidth;
    var y = screenRect[1] * window.innerHeight;
    var w = screenRect[2] * window.innerWidth;
    var h = screenRect[3] * window.innerHeight;
    screen.style.left = x + "px";
    screen.style.top = y + "px";
    screen.style.width = w + "px";
    screen.style.height = h + "px";
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    var bw = Math.max(2, Math.round(w * dpr));
    var bh = Math.max(2, Math.round(h * dpr));
    if (screen.width !== bw || screen.height !== bh) {
      screen.width = bw;
      screen.height = bh;
    }
    screen.style.display = screenVisible ? "block" : "none";
    redrawStatic();
  }
  window.addEventListener("resize", applyScreen);
  window.addEventListener("orientationchange", function () {
    setTimeout(applyScreen, 60);
  });

  // ---- load-your-own file picker ----
  // The core itself accepts almost any bytes as a "ROM", so a loaded
  // file is first checked against the GBA cartridge header: the fixed
  // byte at 0xB2 (0x96) and the header complement check at 0xBD over
  // bytes 0xA0..0xBC. Both bundled cartridges pass; files that are not
  // GBA cartridges fail and get the plain refusal on the screen.
  function isValidGba(data) {
    if (!data || data.length < 0xC0) return false;
    if (data[0xB2] !== 0x96) return false;
    var s = 0;
    for (var i = 0xA0; i < 0xBD; i++) s += data[i];
    return data[0xBD] === ((-0x19 - s) & 0xFF);
  }
  var fileInput = document.createElement("input");
  fileInput.type = "file";
  fileInput.id = "gc-file-input";
  fileInput.accept = ".gba";
  fileInput.style.display = "none";
  document.body.appendChild(fileInput);
  fileInput.addEventListener("change", function () {
    var f = fileInput.files && fileInput.files[0];
    fileInput.value = "";
    if (!f) return;
    f.arrayBuffer().then(function (buf) {
      var data = new Uint8Array(buf);
      if (!isValidGba(data)) {
        state = "error";
        message = UNSUPPORTED;
        drawError();
        return;
      }
      // Load once now so a core-level refusal also says so at once;
      // the boot sweep then re-loads the same bytes for a clean reset.
      if (loadBytes(data, null)) {
        var key = currentRom;
        startBoot(function () { return Promise.resolve(loadBytes(data, key)); });
      } else {
        state = "error";
        message = UNSUPPORTED;
        drawError();
      }
    }).catch(function (e) {
      log("file read error", e);
      state = "error";
      message = UNSUPPORTED;
      drawError();
    });
  });

  // ---- public API for the Godot handheld (and for tests) ----
  window.GCStats = function () {
    return JSON.stringify({
      fps: statFps, coreMs: statCoreMsAvg, frames: framesTotal,
      gameTitle: gameTitle, rom: currentRom || "", speed: speed, ready: ready,
      state: state, message: message
    });
  };
  window.GCKeys = function (mask) {
    touchMask = mask | 0;
    if (state === "boot" && touchMask !== 0) skipBoot();
  };
  window.GCSetSpeed = function (n) {
    if (n === 1 || n === 2 || n === 4) { speed = n; log("speed", n + "x"); }
  };
  window.GCBootRom = function (name) {
    if (!ready || !ROMS[name]) return false;
    startBoot(function () { return loadBundled(name); });
    return true;
  };
  window.GCBootFile = function () {
    fileInput.click();
    return true;
  };
  window.GCSkipBoot = function () { skipBoot(); };
  window.GCSetScreenRect = function (fx, fy, fw, fh) {
    screenRect = [fx, fy, fw, fh];
    window.__gcScreenRect = screenRect;
    applyScreen();
  };
  window.GCSetScreenVisible = function (v) {
    screenVisible = !!v;
    applyScreen();
  };
  window.GCRegisterLayout = function (json) {
    try {
      var raw = JSON.parse(json);
      var out = {};
      for (var k in raw) {
        var v = raw[k];
        if (typeof v === "string") { // "(x, y)" Vector2 string form
          var m = v.match(/\(\s*([-\d.]+)\s*,\s*([-\d.]+)\s*\)/);
          if (m) out[k] = { x: parseFloat(m[1]), y: parseFloat(m[2]) };
        } else if (v && typeof v.x === "number") {
          out[k] = { x: v.x, y: v.y };
        }
      }
      window.__gcLayout = out;
    } catch (e) { /* ignore */ }
  };
  window.GCSaveState = function () {
    if (!ready || !currentRom || state !== "game") return false;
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

  // ---- boot the core (the machine itself starts at the shelf) ----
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
      applyScreen();
      log("core ready; machine at shelf");
    })
    .catch(function (e) { log("core init failed", e); });
})();
