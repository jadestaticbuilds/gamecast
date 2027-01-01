// GameCast Stage 2 — Route B page glue.
// The mGBA core (gc-core.js / gc-core.wasm, single-threaded, no
// SharedArrayBuffer) runs beside the Godot handheld in the same page.
// This file owns the core: ROM loading (bundled + load-your-own), the
// boot emblem sweep drawn on the screen canvas, frame pacing, drawing
// to the #gc-screen canvas, keyboard input, SRAM persistence, screen
// filters, the rewind ring, save-anywhere slots, export/import, and
// the window.GC* API the handheld calls through JavaScriptBridge.
//
// Stage 2 additions (SPEC section 4/6):
// - SAVE-ANYWHERE SLOTS: 4 slots + quicksave per game, stored in
//   IndexedDB (localStorage's ~5 MB string quota is too small for
//   5 x ~397 KB states per game and base64 would inflate them by a
//   third; IndexedDB stores raw bytes with a far larger quota).
//   Records are versioned (v=1) and tagged with the ROM's game code;
//   a state made by a different game is refused, never loaded.
// - GAME SAVE vs SAVE ANYWHERE: SRAM ("game save") stays in
//   localStorage as in Stage 1, now with a change-detected "updated
//   at" timestamp. A save-anywhere state carries the game save as of
//   its moment; loading one whose game save is OLDER than the current
//   game save asks the player which game save to keep
//   (window.GCResolveSramChoice), never silently overwrites.
// - REWIND: hold-to-rewind. Snapshot ring: a full keyframe plus
//   run-deltas every 6 core frames, in segments of 100 so old
//   segments drop whole. HARD CAP: 64 MB of ring data. GCStats
//   reports the measured span; the machine's label states the real
//   number (live span, capped by the measured bytes/frame rate).
// - FILTERS: smoothed (default) / sharp pixels / soft CRT (scanline
//   overlay). Display-only; persisted per device; never touches the
//   core.
// - EXPORT / IMPORT: one JSON file per game (magic "GAMECAST-EXPORT",
//   version 1) holding the game save, all save-anywhere slots, and
//   settings. Import validates magic, version, and game identity
//   before touching storage.
//
// FIX PASS (post Claude+Copilot review, all findings verified against
// this code): slot loads persist first and ask on ANY game-save hash
// difference (no timestamp gate); no persist while a boot restore is
// pending, and a failed restore marks the save broken instead of
// letting a later persist overwrite it; persistSram compares against
// an in-memory per-ROM baseline (second-tab safe); import is fully
// validated (identity, state/SRAM sizes), confirmed on the machine
// before replacing anything, writes slots transactionally-checked
// before SRAM, and routes a differing imported game save through the
// same keep/use choice as a slot load; slot records carry a ROM hash
// and file-ROM keys include it; rewind ring bytes are recomputed from
// the kept segments; catch-up backlog is dropped, not drained.
//
// NATIVE SLOT (SPEC section 10): the shelf also carries native
// cartridges — our own Godot-built games, starting with Pocket
// Posse Stage 1. A native cartridge is a page, not a ROM: selecting
// it loads the game's own page into an iframe fitted to the shell's
// full screen window (the glass rect), after the boot sweep. The
// shell's deck feeds the game synthetic keyboard events (D-pad =
// arrows, A = Z, B = X, Start = Enter; the game binds physical key
// codes). Save-anywhere, rewind, speed and filters are
// cartridge-only and are disabled while a native game runs; the
// native game keeps its own saves in its own storage, untouched.
// Native cartridges are same-origin by design (input feeding and
// the shared shelf presentation depend on it): the manifest names
// each game's canonical URL and the glue resolves it against the
// origin GameCast itself was served from.
//
// States: "idle" (shelf up, standby emblem on the screen), "boot"
// (emblem sweep playing), "game" (a cartridge is running), "native"
// (a native game is running in the frame), "error" (a cartridge was
// refused; message drawn on the screen).
(function () {
  "use strict";

  var W = 240, H = 160;
  var KEY = { A: 1, B: 2, SELECT: 4, START: 8, RIGHT: 16, LEFT: 32, UP: 64, DOWN: 128, R: 256, L: 512 };
  var ROMS = { "pocket-posse": "pocket-posse.gba", "lone-star-legend": "lone-star-legend.gba" };
  // The bundled games' real header codes (mGBA getGameCode form), so
  // an import file's claimed code can be checked against the ROM it
  // targets instead of being trusted.
  var BUNDLED_CODES = { "pocket-posse": "AGB-PPSE", "lone-star-legend": "AGB-LSLG" };
  var BUNDLED_SRAM = 32768; // both bundled games' savedata size
  function own(obj, k) { return Object.prototype.hasOwnProperty.call(obj, k); }

  // ---- native cartridges (SPEC section 10) ----
  // Adding a native game is a one-line entry here: a key, the title
  // the machine shows, and the game's canonical page URL. The URL is
  // resolved against GameCast's own origin at load time (native
  // cartridges are same-origin by design), so the same manifest
  // works on the live site and in local verification.
  var NATIVE_CARTS = [
    { key: "pocket-posse-native", title: "POCKET POSSE",
      url: "https://jadestaticbuilds.github.io/pocket-posse-2d/",
      saveNote: "self" },
    { key: "driven-native", title: "DRIVEN",
      url: "https://jadestaticbuilds.github.io/driven/",
      saveNote: "self" },
    { key: "glitch-snake-native", title: "GLITCH SNAKE",
      url: "https://jadestaticbuilds.github.io/glitch-snake/",
      saveNote: "self",
      stick4: true,
      keys: { START: ["Space", " "] } }
  ];
  // keys (optional) overrides the shared deck->keyboard map below
  // for one cartridge, named by deck button: { START: [code, key] }.
  // Glitch Snake needs it: the game starts a run on Space and does
  // not bind Enter at all, so the deck's Start (Enter everywhere
  // else) did nothing in it — George's phone report, Jan 1, 2027;
  // reproduced and proven in SNAKE-START-FIX-REPORT.md. Its arrows
  // already match the shared map, and Z/X are unbound in the game,
  // so START is the only override.
  // saveNote says, truthfully, what saving means for that game:
  // "self" — the game keeps its own saves in its own storage
  // (Pocket Posse; Driven since its Stage 1, which saves itself —
  // Stage 0 had no save and was "none" until then; Glitch Snake,
  // which keeps its own high scores and history in localStorage);
  // "none" — the game has no save at all, so the machine must
  // never tell the player it saves itself.
  function nativeCart(key) {
    for (var i = 0; i < NATIVE_CARTS.length; i++)
      if (NATIVE_CARTS[i].key === key) return NATIVE_CARTS[i];
    return null;
  }
  function nativeUrl(entry) {
    try {
      var u = new URL(entry.url);
      return location.origin + u.pathname + u.search + u.hash;
    } catch (e) { return entry.url; }
  }
  var UNSUPPORTED = "This cartridge isn't supported by GameCast";
  var SLOT_NAMES = ["quick", "1", "2", "3", "4"];
  var STATE_VERSION = 1;
  var EXPORT_MAGIC = "GAMECAST-EXPORT";
  var EXPORT_VERSION = 1;
  var GBA_FPS = 59.7275;

  var M = null;              // emscripten module
  var api = {};              // cwrapped core functions
  var ready = false;
  var currentRom = null;     // ROM key: bundled name or "file:<code>:<hash>"
  var currentCode = "";      // GBA game code of the loaded ROM
  var currentRomHash = "";   // FNV hash + length of the loaded ROM bytes
  var speed = 1;             // 1, 2 or 4 emulated frames per 60fps tick
  var touchMask = 0;         // keys held via Godot deck buttons
  var kbMask = 0;            // keys held via physical keyboard
  var framesTotal = 0;
  var statFrames = 0, statCoreMs = 0;
  var statFps = 0, statCoreMsAvg = 0, statLastT = performance.now();
  var gameTitle = "";
  var state = "idle";        // idle | boot | game | error
  var message = "";
  var screenRect = null;     // [fx, fy, fw, fh] fractions of the window
  var glassRect = null;      // the photo's full screen window, same form:
                             // native games fill it; cartridges use the
                             // 3:2 screenRect inside it
  var screenVisible = true;
  var pendingLoad = null;    // { fn, gen } — run after sweep; gen is the boot token
  var bootGen = 0;           // stale boot results are discarded (fix g)
  var sweepT0 = 0;
  var SWEEP_MS = 1500;

  // Player-facing one-shot messages (Godot polls GCStats for msgSeq).
  var msg = "", msgSeq = 0;
  function say(text) { msg = text; msgSeq++; log("say:", text); }

  var screen = document.getElementById("gc-screen");
  var sctx = screen ? screen.getContext("2d") : null;
  var off = document.createElement("canvas");
  off.width = W; off.height = H;
  var offCtx = off.getContext("2d");
  var img = offCtx.createImageData(W, H);

  // CRT overlay: scanlines, positioned with the screen by applyScreen.
  var crt = document.createElement("div");
  crt.id = "gc-crt";
  crt.style.cssText = "position:fixed;z-index:6;pointer-events:none;display:none;" +
    "border-radius:3px;background:repeating-linear-gradient(0deg," +
    "rgba(0,0,0,0.30) 0px, rgba(0,0,0,0.30) 1px, rgba(0,0,0,0) 1px, rgba(0,0,0,0) 3px);";
  if (screen && screen.parentNode) screen.parentNode.appendChild(crt);

  // The native game's frame: an iframe the glue positions over the
  // shell's FULL screen window (the glass rect the shell registers
  // via GCSetGlassRect; the cartridge canvas keeps the 3:2 rect
  // inside it). The game's own renderer expands to whatever window
  // it is given — measured standalone at the glass aspects it fills
  // them with no letterbox of its own — so filling the glass shows
  // more of the game, undistorted. Play input reaches the game as keyboard
  // events fed from the shell's deck (see the native input section
  // below). The frame itself also takes pointer input: the game's
  // own title and menu screens are pointer-driven by the game's
  // design (verified — even trusted keyboard events cannot start it
  // from its title), so its buttons stay tappable through the glass,
  // exactly as they are on the game's own page. The deck lives
  // outside the screen rect, so the two never compete for a press.
  var frame = document.createElement("iframe");
  frame.id = "gc-native";
  frame.style.cssText = "position:fixed;z-index:5;pointer-events:auto;display:none;" +
    "background:#000;border:0;border-radius:3px;";
  frame.setAttribute("title", "GameCast native game");
  if (screen && screen.parentNode) screen.parentNode.appendChild(frame);
  var nativeEntry = null;    // manifest entry of the loaded native game
  var bootFailMessage = "";  // one-shot failure text for finishBoot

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
  function lsGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function lsSet(k, v) { try { localStorage.setItem(k, v); return true; } catch (e) { return false; } }
  function lsDel(k) { try { localStorage.removeItem(k); } catch (e) { /* blocked */ } }

  function fnvHash(bytes) {
    var h = 0x811c9dc5;
    for (var i = 0; i < bytes.length; i++) {
      h ^= bytes[i];
      h = (h * 0x01000193) >>> 0;
    }
    return ("0000000" + h.toString(16)).slice(-8);
  }
  function bytesToB64(bytes) {
    var bin = "";
    for (var i = 0; i < bytes.length; i += 8192)
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
    return btoa(bin);
  }
  function b64ToBytes(b64) {
    var bin = atob(b64);
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  // ---- core state capture / restore (byte level) ----
  function captureState() {
    if (!ready || !currentRom) return null;
    var size = api.gc_state_size();
    var ptr = api.gc_alloc(size);
    var ok = api.gc_save_state(ptr);
    var out = null;
    if (ok) out = new Uint8Array(M.HEAPU8.subarray(ptr, ptr + size));
    api.gc_free(ptr);
    return out;
  }
  function applyState(bytes) {
    if (!bytes || !bytes.length) return false;
    var ptr = api.gc_alloc(bytes.length);
    M.HEAPU8.set(bytes, ptr);
    var ok = api.gc_load_state(ptr, bytes.length);
    api.gc_free(ptr);
    return !!ok;
  }
  function readSramBytes() {
    // gc_sram_size() clones the savedata out of the core (wrapper API);
    // gc_sram_ptr() points at that clone. Reading never disturbs play.
    var size = api.gc_sram_size();
    var ptr = api.gc_sram_ptr();
    if (!size || !ptr) return new Uint8Array(0);
    return new Uint8Array(M.HEAPU8.subarray(ptr, ptr + size));
  }
  function restoreSramBytes(bytes) {
    if (!bytes || !bytes.length) return false;
    var ptr = api.gc_alloc(bytes.length);
    M.HEAPU8.set(bytes, ptr);
    var ok = api.gc_sram_restore(ptr, bytes.length);
    api.gc_free(ptr);
    return !!ok;
  }

  // ---- SRAM persistence (guarded; browser storage can be unavailable) ----
  // "gamecast.sram.<rom>"    base64 game save
  // "gamecast.sramts.<rom>" ms timestamp of the last CHANGE to that save
  // "gamecast.sramhash.<rom>" FNV hash of the stored save
  //
  // Fix 3: persist decisions compare the core's SRAM against an
  // IN-MEMORY baseline of what this tab last loaded or wrote
  // (sramBaseline), never against storage another tab can move.
  // Fix 2: while a boot restore is pending, persist is fully blocked:
  // the core's not-yet-restored SRAM must never reach storage. If a
  // stored save cannot be restored (size mismatch / core refusal), it
  // is marked broken: storage is left untouched and persist stays
  // blocked for that ROM until a known-good save is loaded on purpose.
  var sramBaseline = {};   // romKey -> FNV hash this tab last loaded/wrote
  var sramBroken = {};     // romKey -> true when the stored save failed restore
  var sramSaveWarned = false;
  function sramKey() { return "gamecast.sram." + currentRom; }
  function sramTs() { return parseInt(lsGet("gamecast.sramts." + currentRom) || "0", 10) || 0; }
  function storeSram(rom, bytes) {
    // Write a game save to storage as one unit; the stored hash and
    // timestamp move only when the data write itself succeeded (fix 5).
    var h = fnvHash(bytes);
    if (!lsSet("gamecast.sram." + rom, bytesToB64(bytes))) return false;
    lsSet("gamecast.sramhash." + rom, h);
    lsSet("gamecast.sramts." + rom, String(Date.now()));
    sramBaseline[rom] = h;
    return true;
  }
  function persistSram() {
    if (!ready || !currentRom) return;
    if (sramRestorePending) return;          // fix 2: never while pending
    if (sramBroken[currentRom]) return;      // fix 2: never over a broken save
    var bytes;
    try { bytes = readSramBytes(); } catch (e) { return; }
    if (!bytes.length) return;
    var h = fnvHash(bytes);
    if (sramBaseline[currentRom] === h) return; // unchanged for THIS tab
    if (!storeSram(currentRom, bytes)) {
      if (!sramSaveWarned) {
        sramSaveWarned = true;
        say("Your game save could not be written. Device storage may be full.");
      }
    } else {
      sramSaveWarned = false;
    }
  }
  function noteSramBaseline() {
    var b = readSramBytes();
    if (b.length && currentRom) sramBaseline[currentRom] = fnvHash(b);
  }
  function currentSramBytes() {
    // The player's current game save. While a boot restore is still
    // pending, the core's SRAM is not it yet — the stored save is.
    if (sramRestorePending && currentRom) {
      var b64 = lsGet(sramKey());
      if (b64) { try { return b64ToBytes(b64); } catch (e) { /* fall through */ } }
    }
    return readSramBytes();
  }
  function markSramBroken() {
    if (currentRom && !sramBroken[currentRom]) {
      sramBroken[currentRom] = true;
      say("Your stored game save could not be restored. It has been left untouched, and GameCast will not overwrite it.");
    }
  }
  function restoreSram() {
    if (!currentRom) return false;
    var b64 = lsGet(sramKey());
    if (!b64) return false;
    var bytes;
    try { bytes = b64ToBytes(b64); } catch (e) { markSramBroken(); return false; }
    var size = api.gc_sram_size();
    if (!size) return false; // savedata not allocated yet; caller retries
    if (bytes.length !== size) { markSramBroken(); return false; }
    if (restoreSramBytes(bytes)) {
      sramBaseline[currentRom] = fnvHash(bytes);
      lsSet("gamecast.sramhash." + currentRom, fnvHash(bytes));
      log("SRAM restored for", currentRom, bytes.length, "bytes");
      return true;
    }
    markSramBroken();
    return false;
  }
  // mGBA allocates the savedata lazily: gc_sram_size() is 0 until the
  // game first touches SRAM, so the restore attempted at ROM load
  // finds nothing to write into. While this flag is set, the main
  // loop retries the restore every tick until the savedata exists.
  // The flag clears ONLY on a successful restore, when no save is
  // stored, or when the stored save is marked broken (fix 2).
  var sramRestorePending = false;

  // ---- IndexedDB: save-anywhere slots ----
  var idb = null;
  function idbOpen() {
    return new Promise(function (resolve, reject) {
      if (idb) { resolve(idb); return; }
      var rq;
      try { rq = indexedDB.open("gamecast", 1); } catch (e) { reject(e); return; }
      rq.onupgradeneeded = function () {
        if (!rq.result.objectStoreNames.contains("states"))
          rq.result.createObjectStore("states");
      };
      rq.onsuccess = function () { idb = rq.result; resolve(idb); };
      rq.onerror = function () { reject(rq.error); };
    });
  }
  function idbReq(mode, makeReq) {
    return idbOpen().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction("states", mode);
        var store = tx.objectStore("states");
        var rq = makeReq(store);
        var val;
        rq.onsuccess = function () { val = rq.result; };
        rq.onerror = function () { reject(rq.error); };
        tx.oncomplete = function () { resolve(val); };
        tx.onerror = function () { reject(tx.error); };
      });
    });
  }
  function stateKey(romKey, slot) { return "state|" + romKey + "|" + slot; }
  function idbGetState(romKey, slot) {
    // Resolves with the record, or null ONLY when no record exists.
    // Storage errors REJECT (fix e): callers must not mistake a
    // failed read for an empty slot.
    return idbReq("readonly", function (s) { return s.get(stateKey(romKey, slot)); })
      .then(function (r) { return r || null; });
  }
  function idbPutState(romKey, slot, rec) {
    return idbReq("readwrite", function (s) { return s.put(rec, stateKey(romKey, slot)); })
      .then(function () { return true; })
      .catch(function () { return false; });
  }

  // Slot metadata cache for the current game (Godot renders rows from it).
  var slotCache = { romKey: null, slots: {} };
  function refreshSlotCache() {
    var rom = currentRom;
    if (!rom) { slotCache = { romKey: null, slots: {} }; return Promise.resolve(); }
    var jobs = SLOT_NAMES.map(function (slot) {
      return idbGetState(rom, slot).then(function (rec) {
        return [slot, rec ? { savedAt: rec.savedAt, frame: rec.frame, v: rec.v } : null];
      }, function () { return [slot, null]; }); // display cache only; load/export paths surface errors themselves
    });
    return Promise.all(jobs).then(function (pairs) {
      if (currentRom !== rom) return; // game changed under us
      var slots = {};
      pairs.forEach(function (p) { slots[p[0]] = p[1]; });
      slotCache = { romKey: rom, slots: slots };
    });
  }

  // ---- save-anywhere slots ----
  var pendingSram = null; // { bytes, slot, curSram, recSram } awaiting the
                          // choice; importOnly variant has bytes === null
                          // and only decides the game save (fix 4e)

  function saveSlotInternal(slot) {
    slot = String(slot);
    if (!ready || !currentRom || state !== "game")
      return Promise.resolve({ ok: false, why: "nogame" });
    if (rewinding) return Promise.resolve({ ok: false, why: "rewinding" });
    var bytes = captureState();
    if (!bytes) return Promise.resolve({ ok: false, why: "capture" });
    persistSram();
    var sram = readSramBytes();
    var rec = {
      v: STATE_VERSION,
      gameCode: currentCode,
      romHash: currentRomHash,
      romKey: currentRom,
      slot: slot,
      savedAt: Date.now(),
      frame: framesTotal,
      sramTs: sramTs(),
      sramHash: fnvHash(sram),
      // The point's own game save, stored alongside the state: the
      // core's savestate bytes do NOT contain SRAM (verified against
      // the wrapper), so without this copy a load could never bring
      // the point's game save back.
      sram: sram,
      data: bytes
    };
    return idbPutState(currentRom, slot, rec).then(function (ok) {
      refreshSlotCache();
      if (ok) {
        say(slot === "quick"
          ? "Quicksaved. This moment is stored on this device."
          : "Saved to save-anywhere slot " + slot + ".");
      } else {
        say("Could not save. Device storage is unavailable.");
      }
      return { ok: ok };
    });
  }

  function finishLoad(bytes, slotName, rec) {
    if (!applyState(bytes)) {
      say("That save-anywhere point could not be loaded.");
      return { ok: false, why: "apply" };
    }
    ringClear();
    // The point's game save becomes the current one (records made by
    // this build carry their SRAM; older records without one leave
    // the current game save in place).
    if (rec && rec.sram && rec.sram.length) {
      // This load supersedes any boot restore still pending: the
      // late restore must never undo it (fix 2).
      sramRestorePending = false;
      restoreSramBytes(rec.sram);
      if (sramBroken[currentRom] && rec.sram.length === api.gc_sram_size()) {
        // A known-good save, loaded on purpose, replaces the broken
        // stored one; the player chose this point explicitly.
        delete sramBroken[currentRom];
      }
      if (!sramBroken[currentRom] && !storeSram(currentRom, rec.sram))
        say("The point loaded, but its game save could not be written to storage.");
    } else if (!sramRestorePending) {
      // No game save in the point: the current one stays. Pin the
      // baseline so it is not mistaken for a fresh change. (If a boot
      // restore IS pending, it applies the stored save on its own —
      // that stored save IS the current game save.)
      noteSramBaseline();
    }
    say("Save-anywhere point loaded" + (slotName ? " (slot " + slotName + ")." : "."));
    return { ok: true };
  }

  function loadSlotInternal(slot) {
    slot = String(slot);
    if (!ready || !currentRom || state !== "game")
      return Promise.resolve({ ok: false, why: "nogame" });
    if (rewinding) return Promise.resolve({ ok: false, why: "rewinding" });
    var rom0 = currentRom, code0 = currentCode, hash0 = currentRomHash;
    return idbGetState(rom0, slot).then(function (rec) {
      // Fix (d): recheck identity and state after the async read —
      // the player may have switched cartridges while it was in flight.
      if (currentRom !== rom0 || state !== "game") {
        say("The game changed while that point was loading. Nothing was loaded.");
        return { ok: false, why: "stale" };
      }
      if (!rec) {
        say(slot === "quick" ? "No quicksave yet." : "Save-anywhere slot " + slot + " is empty.");
        return { ok: false, why: "empty" };
      }
      if (rec.v !== STATE_VERSION) {
        say("That save-anywhere point was made by a different GameCast version.");
        return { ok: false, why: "version" };
      }
      if (rec.gameCode !== code0) {
        say("That save-anywhere point belongs to a different game.");
        return { ok: false, why: "wronggame" };
      }
      // Fix (a): records carry the ROM's content hash; a rebuilt or
      // different ROM with the same game code is refused the same
      // way. Pre-fix records carry no hash and still load (their
      // identity rests on the game code, as before).
      if (rec.romHash && hash0 && rec.romHash !== hash0) {
        say("That save-anywhere point belongs to a different game.");
        return { ok: false, why: "wronggame" };
      }
      // Fix 1: persist the live game save FIRST, then ask whenever
      // the current game save's hash differs from the point's — no
      // timestamp gate (timestamps lag the autosave and skew across
      // devices on imports).
      persistSram();
      var curSram = currentSramBytes();
      var curHash = fnvHash(curSram);
      var recHash = rec.sramHash || (rec.sram && rec.sram.length ? fnvHash(rec.sram) : "");
      if (rec.sram && rec.sram.length && curHash !== recHash) {
        pendingSram = { bytes: rec.data, slot: slot, curSram: curSram, recSram: rec.sram };
        paused = true; // the game waits while the player decides
        say("Your game save has changed since this save-anywhere point. Choose which game save to keep.");
        return { ok: false, why: "sram-choice" };
      }
      return finishLoad(rec.data, slot === "quick" ? "" : slot, rec);
    }, function () {
      say("That save-anywhere point could not be read. Device storage may be unavailable.");
      return { ok: false, why: "readerror" };
    });
  }

  function resolveSramChoice(keepCurrent) {
    if (!pendingSram) { paused = false; return Promise.resolve({ ok: false, why: "nopending" }); }
    var p = pendingSram;
    pendingSram = null;
    paused = false;
    if (p.importOnly) {
      // Import game-save choice (fix 4e): no state to apply; only
      // the game save is decided.
      if (keepCurrent) {
        say("Import finished. Your current game save was kept.");
      } else if (p.recSram && p.recSram.length) {
        sramRestorePending = false;
        restoreSramBytes(p.recSram);
        if (storeSram(currentRom, p.recSram))
          say("Import finished. The imported game save is now in use.");
        else
          say("Import finished, but the imported game save could not be written to storage.");
      }
      return Promise.resolve({ ok: true });
    }
    if (!applyState(p.bytes)) {
      say("That save-anywhere point could not be loaded.");
      return Promise.resolve({ ok: false, why: "apply" });
    }
    ringClear();
    if (keepCurrent) {
      restoreSramBytes(p.curSram);
      // The kept save stays the current one; pin this tab's baseline
      // to it so the next persist does not mistake it for a change.
      if (currentRom) sramBaseline[currentRom] = fnvHash(p.curSram);
      say("Point loaded. Your newer game save was kept.");
    } else {
      // Bring back the game save the point itself was saved with.
      if (p.recSram && p.recSram.length) {
        sramRestorePending = false;
        restoreSramBytes(p.recSram);
        if (!storeSram(currentRom, p.recSram))
          say("Point loaded, but its game save could not be written to storage.");
        else
          say("Point loaded with its own game save.");
      } else {
        if (!sramRestorePending) noteSramBaseline();
        say("Point loaded. Your game save was kept.");
      }
    }
    return Promise.resolve({ ok: true });
  }

  // ---- rewind ring ----
  // Snapshot every RW_EVERY core frames. Each segment holds one full
  // keyframe followed by run-deltas against the previous snapshot;
  // segments drop whole when the hard cap is exceeded, so a delta
  // chain is never orphaned. rwLastBytes is the newest snapshot.
  var RW_EVERY = 6;
  var RW_SEG = 100;
  var RW_CAP = 64 * 1024 * 1024; // hard cap on ring data bytes
  var ring = [];                 // [{key, deltas:[], frames:[], bytes}]
  var ringBytes = 0, ringSnaps = 0;
  var rwLastBytes = null, rwLastFrame = -1;
  var rewinding = false;
  var rwSi = 0, rwNi = 0, rwNextAt = 0;

  function encodeDelta(prev, cur) {
    // Runs of differing bytes; zero-gaps of <=8 bytes are folded into
    // the run (cheaper than a new run header). Format per run:
    // varint skip, varint len, len raw bytes of cur.
    var runs = [];
    var i = 0, n = cur.length, runStart = -1, lastDiff = -1;
    for (i = 0; i < n; i++) {
      if (cur[i] !== prev[i]) {
        if (runStart < 0) runStart = i;
        lastDiff = i;
      } else if (runStart >= 0 && i - lastDiff > 8) {
        runs.push([runStart, lastDiff + 1]);
        runStart = -1;
      }
    }
    if (runStart >= 0) runs.push([runStart, lastDiff + 1]);
    // Serialize: u32 run count, then per run varint skip (from the
    // previous run's end), varint length, and the raw bytes of cur.
    var parts = [];
    var prevEnd = 0;
    var total = 4;
    var head = new Uint8Array(4);
    new DataView(head.buffer).setUint32(0, runs.length, true);
    parts.push(head);
    runs.forEach(function (r) {
      var skip = r[0] - prevEnd;
      var len = r[1] - r[0];
      var hdr = [];
      var v = skip;
      do { var b = v & 0x7F; v >>>= 7; hdr.push(v ? b | 0x80 : b); } while (v);
      v = len;
      do { b = v & 0x7F; v >>>= 7; hdr.push(v ? b | 0x80 : b); } while (v);
      var hb = new Uint8Array(hdr);
      parts.push(hb);
      parts.push(cur.subarray(r[0], r[1]));
      total += hb.length + len;
      prevEnd = r[1];
    });
    var out = new Uint8Array(total);
    var off = 0;
    parts.forEach(function (p) { out.set(p, off); off += p.length; });
    return out;
  }
  function applyDelta(base, delta) {
    var count = new DataView(delta.buffer, delta.byteOffset).getUint32(0, true);
    var pos = 4, end = 0;
    function readVarint() {
      var v = 0, s = 0, b;
      do { b = delta[pos++]; v |= (b & 0x7F) << s; s += 7; } while (b & 0x80);
      return v >>> 0;
    }
    for (var i = 0; i < count; i++) {
      end += readVarint();
      var len = readVarint();
      base.set(delta.subarray(pos, pos + len), end);
      pos += len;
      end += len;
    }
    return base;
  }
  function ringClear() {
    ring = []; ringBytes = 0; ringSnaps = 0;
    rwLastBytes = null; rwLastFrame = -1;
    rewinding = false;
  }
  function ringPush(bytes, coreFrame) {
    var seg = ring[ring.length - 1];
    // Fix (j): a state-size change starts a fresh segment — a delta
    // is only ever encoded against a same-size previous snapshot.
    var sizeChanged = !!rwLastBytes && bytes.length !== rwLastBytes.length;
    if (!seg || seg.frames.length >= RW_SEG || sizeChanged) {
      seg = { key: bytes, deltas: [], frames: [coreFrame], bytes: bytes.length };
      ring.push(seg);
      ringBytes += bytes.length;
    } else {
      var d = encodeDelta(rwLastBytes, bytes);
      seg.deltas.push(d);
      seg.frames.push(coreFrame);
      seg.bytes += d.length;
      ringBytes += d.length;
    }
    ringSnaps++;
    rwLastBytes = bytes;
    rwLastFrame = coreFrame;
    while (ringBytes > RW_CAP && ring.length > 1) {
      var old = ring.shift();
      ringBytes -= old.bytes;
      ringSnaps -= old.frames.length;
    }
  }
  function ringBytesAt(si, ni) {
    var seg = ring[si];
    var out = new Uint8Array(seg.key);
    for (var i = 0; i < ni; i++) applyDelta(out, seg.deltas[i]);
    return out;
  }
  function ringSpanFrames() {
    if (!ring.length) return 0;
    var first = ring[0].frames[0];
    var lastSeg = ring[ring.length - 1];
    var last = lastSeg.frames[lastSeg.frames.length - 1];
    return Math.max(0, last - first);
  }
  function rewindInfo() {
    var span = ringSpanFrames();
    var seconds = span / GBA_FPS;
    var capSeconds = seconds;
    if (span > 0 && ringBytes > 0) {
      var bytesPerFrame = ringBytes / span;
      capSeconds = (RW_CAP / bytesPerFrame) / GBA_FPS;
    }
    return {
      snaps: ringSnaps, bytes: ringBytes, cap: RW_CAP,
      seconds: Math.floor(Math.min(seconds, capSeconds)),
      spanSeconds: +seconds.toFixed(1),
      capSeconds: +capSeconds.toFixed(1),
      active: rewinding
    };
  }
  function rewindShow() {
    var b = ringBytesAt(rwSi, rwNi);
    api.gc_set_keys(0);
    applyState(b);
    api.gc_run_frame();
    drawGameFrame();
  }
  function rewindStart() {
    if (!ready || !currentRom || state !== "game" || rewinding) return false;
    if (paused || pendingSram) return false; // fix (h): not during the game-save choice
    if (!ring.length) { say("Nothing to rewind yet."); return false; }
    rewinding = true;
    rwSi = ring.length - 1;
    rwNi = ring[rwSi].frames.length - 1;
    rwNextAt = performance.now();
    rewindShow();
    return true;
  }
  function rewindStepBack() {
    if (rwNi > 0) rwNi--;
    else if (rwSi > 0) { rwSi--; rwNi = ring[rwSi].frames.length - 1; }
    else return;
    rewindShow();
  }
  function rewindStop() {
    if (!rewinding) return false;
    rewinding = false;
    var b = ringBytesAt(rwSi, rwNi);
    applyState(b);
    // Truncate the ring at the resume point: the "future" snapshots
    // belong to a timeline the player just left; new play branches
    // from here and must never mix with them.
    var seg = ring[rwSi];
    var keptBytes = seg.key.length;
    for (var i = 0; i < rwNi; i++) keptBytes += seg.deltas[i].length;
    seg.deltas.length = rwNi;
    seg.frames.length = rwNi + 1;
    seg.bytes = keptBytes;
    ring.length = rwSi + 1;
    // Fix 6: recompute the byte total from the segments that remain.
    // The old code subtracted only the resume segment's tail, so
    // segments dropped by the ring.length cut kept phantom bytes in
    // ringBytes and the cap trimmed real segments early. (The trim
    // path in ringPush already subtracts whole dropped segments.)
    ringBytes = 0;
    ring.forEach(function (sg) { ringBytes += sg.bytes; });
    ringSnaps = 0;
    ring.forEach(function (s) { ringSnaps += s.frames.length; });
    rwLastBytes = b;
    rwLastFrame = seg.frames[rwNi];
    lastT = 0; acc = 0;
    drawGameFrame();
    return true;
  }

  // ---- screen filters ----
  var FILTERS = ["smoothed", "sharp", "crt"];
  var filter = (function () {
    var f = lsGet("gamecast.filter");
    return FILTERS.indexOf(f) >= 0 ? f : "smoothed";
  })();
  function applyFilter() {
    if (!screen) return;
    screen.style.imageRendering = filter === "sharp" ? "pixelated" : "auto";
    screen.style.filter = filter === "crt" ? "saturate(1.18) contrast(1.06)" : "";
    // Filters are cartridge-only: the overlay never covers a native game.
    crt.style.display = filter === "crt" && screenVisible && screenRect && state !== "native" ? "block" : "none";
  }
  function setFilter(name) {
    if (FILTERS.indexOf(name) < 0) return false;
    filter = name;
    lsSet("gamecast.filter", name);
    applyFilter();
    say(name === "smoothed" ? "Screen filter: Smoothed."
      : name === "sharp" ? "Screen filter: Sharp pixels."
      : "Screen filter: Soft CRT.");
    return true;
  }

  // ---- ROM loading ----
  function loadBytes(data, key) {
    stopNative(); // a cartridge takes the machine over from any native game
    if (currentRom) persistSram();
    var romHash = fnvHash(data) + "-" + data.length;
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
    if (!title) {
      // Fix (f): the core has already swapped to this cartridge, but
      // it has no title and is refused. Resync the glue to "no game"
      // so nothing (above all persistSram) can ever write the
      // rejected ROM's data under the previous game's keys.
      currentRom = null; currentCode = ""; gameTitle = ""; currentRomHash = "";
      pendingSram = null; paused = false; sramRestorePending = false;
      ringClear();
      refreshSlotCache();
      return false;
    }
    gameTitle = title;
    currentCode = code || "";
    currentRomHash = romHash;
    // Fix (a): a load-your-own key carries the ROM hash, so two
    // different ROMs that share a game code never share saves or
    // slots. (Bundled keys are the fixed names, as before.)
    currentRom = key || ("file:" + (code || title) + ":" + romHash.slice(0, 8));
    framesTotal = 0; statFrames = 0; statCoreMs = 0;
    pendingSram = null;
    paused = false; // fix (h): a fresh boot never inherits a pause
    lastT = 0; acc = 0; // fix 8: no catch-up burst after a switch
    ringClear();
    restoreSram();
    sramRestorePending = true; // retried in the loop once SRAM exists
    refreshSlotCache();
    log("ROM loaded:", currentRom, "title:", gameTitle, "code:", currentCode);
    return true;
  }
  function loadBundled(name, gen) {
    var file = ROMS[name];
    if (!file) return Promise.resolve(false);
    return fetch(file).then(function (r) {
      if (!r.ok) throw new Error("fetch " + file + " -> " + r.status);
      return r.arrayBuffer();
    }).then(function (buf) {
      // Fix (g): a superseded boot's fetch must not load its ROM.
      if (gen != null && gen !== bootGen) { log("stale boot fetch discarded:", name); return false; }
      return loadBytes(new Uint8Array(buf), name);
    }).catch(function (e) { log("loadBundled error", e); return false; });
  }

  // ---- native games: input feeding, load, unload ----
  // The deck speaks GBA key bits; a native game speaks keyboard.
  // The map is the games' own controls — both native cartridges
  // bind the same keys (Pocket Posse: arrows/WASD walk, Z
  // talk/confirm, X menu; Driven: arrows/WASD drive, Z handbrake /
  // get in, X get out / run, Enter pause): D-pad = arrows, A = Z,
  // B = X, Start = Enter (a cartridge whose game binds different
  // keys overrides its pair in its manifest entry — see
  // nativeKeyFor). Select, L and R have no keyboard meaning
  // in these games and stay unmapped. Events carry the physical
  // `code` the game's InputMap binds (physical_keycode), plus the
  // matching `key`, and are dispatched on the game's canvas so they
  // travel the same path a real key press takes inside that page.
  var NATIVE_KEYS = {};
  NATIVE_KEYS[KEY.RIGHT] = ["ArrowRight", "ArrowRight"];
  NATIVE_KEYS[KEY.LEFT] = ["ArrowLeft", "ArrowLeft"];
  NATIVE_KEYS[KEY.UP] = ["ArrowUp", "ArrowUp"];
  NATIVE_KEYS[KEY.DOWN] = ["ArrowDown", "ArrowDown"];
  NATIVE_KEYS[KEY.A] = ["KeyZ", "z"];
  NATIVE_KEYS[KEY.B] = ["KeyX", "x"];
  NATIVE_KEYS[KEY.START] = ["Enter", "Enter"];
  var nativeFedMask = 0; // deck bits currently held down in the game
  function nativeKeyEvent(code, key, down) {
    var doc = null;
    try { doc = frame.contentDocument; } catch (e) { /* not ready */ }
    if (!doc) return;
    armGlassTaps();
    var target = doc.getElementById("canvas") || doc.body || doc;
    var ev;
    try {
      ev = new KeyboardEvent(down ? "keydown" : "keyup",
        { code: code, key: key, bubbles: true, cancelable: true });
    } catch (e) { return; }
    target.dispatchEvent(ev);
  }
  // The key pair a deck bit feeds for the running cartridge: the
  // cartridge's own manifest override when it declares one for that
  // button, else the shared NATIVE_KEYS map.
  function nativeKeyFor(bit) {
    var o = nativeEntry && nativeEntry.keys;
    if (o) {
      for (var name in KEY)
        if (KEY[name] === bit && o[name]) return o[name];
    }
    return NATIVE_KEYS[bit];
  }
  // stick4 cartridges (Glitch Snake): the deck stick quantizes to
  // 8 ways, so it can present diagonal bit pairs (Up+Right). Snake
  // reads plain arrow keys and queues every turn it hears, so a
  // diagonal split into two keydowns can queue a junk turn ahead of
  // the intended one (a flick into the NE sector while running Right
  // fired Right then Up in bit order — two queued turns, the second
  // unmeant). For a stick4 cartridge the feed collapses diagonals
  // before diffing, so the game only ever hears one cardinal at a
  // time:
  // - one new bit (a sweep into a diagonal): the new bit is the
  //   latest intent; the diagonal collapses to it.
  // - both bits new in one step (a tap straight into a corner
  //   sector): of the pair, exactly one is neither the last
  //   direction actually fed nor its opposite — that one is the
  //   turn the flick means, and it alone is fed. With no direction
  //   history yet, the pair passes through unchanged.
  var s4prevDir = 0, s4lastDir = 0, s4fedDir = 0;
  var DIRBITS = KEY.RIGHT | KEY.LEFT | KEY.UP | KEY.DOWN;
  var S4OPP = {};
  S4OPP[KEY.RIGHT] = KEY.LEFT; S4OPP[KEY.LEFT] = KEY.RIGHT;
  S4OPP[KEY.UP] = KEY.DOWN; S4OPP[KEY.DOWN] = KEY.UP;
  function stick4Collapse(mask) {
    var d = mask & DIRBITS;
    var nd = d & ~s4prevDir;
    s4prevDir = d;
    if (nd && (nd & (nd - 1)) === 0) {
      s4lastDir = nd;
      if (d && (d & (d - 1)) !== 0) return (mask & ~DIRBITS) | nd;
      return mask;
    }
    if (nd && (nd & (nd - 1)) !== 0) {
      if (s4fedDir) {
        var bits = [KEY.RIGHT, KEY.LEFT, KEY.UP, KEY.DOWN];
        for (var i = 0; i < bits.length; i++) {
          var b = bits[i];
          if ((d & b) && b !== s4fedDir && b !== S4OPP[s4fedDir]) {
            s4lastDir = b;
            return (mask & ~DIRBITS) | b;
          }
        }
      }
      return mask;
    }
    if (d && (d & (d - 1)) !== 0 && s4lastDir && (d & s4lastDir))
      return (mask & ~DIRBITS) | s4lastDir;
    return mask;
  }
  function nativeFeedMask(mask) {
    if (!nativeEntry) return;
    if (nativeEntry.stick4) mask = stick4Collapse(mask);
    var diff = mask ^ nativeFedMask;
    for (var bit in NATIVE_KEYS) {
      var b = +bit;
      if (diff & b) {
        var kd = nativeKeyFor(b);
        nativeKeyEvent(kd[0], kd[1], !!(mask & b));
      }
    }
    nativeFedMask = mask;
    var fd = mask & DIRBITS;
    if (fd && (fd & (fd - 1)) === 0) s4fedDir = fd;
  }
  function nativeReleaseAll() {
    if (nativeFedMask) nativeFeedMask(0);
    nativeFedMask = 0;
    s4prevDir = 0; s4lastDir = 0; s4fedDir = 0;
  }
  // ---- analog stick feed (for games that take a steering vector) ----
  // The shell's joystick computes a continuous vector, not just the
  // 8-way mask: window.GCSetAnalog(x, y) carries it here in screen
  // coordinates (+x right, +y DOWN, (0,0) inside the dead zone,
  // length 1 at the rim). Driven is the game built for it: its input
  // layer reads a steering vector via G.set_analog(v, active) with
  // x = steer (-1 left .. +1 right) and y = throttle(+) / brake(-),
  // so delivery converts y (throttle is up on the stick, which is
  // negative screen y) and marks the feed active while the stick is
  // deflected — while active, Driven's own design gives the vector
  // priority over its keyboard path, so the feed must go quiet at
  // center or the deck's arrow keys would stop driving.
  //
  // DELIVERY BOUNDARY (honest): the last hop is a receiver the GAME
  // must register on its own window — a JavaScriptBridge callback
  // the game publishes as window.GCSetAnalog(x, y, active), which
  // forwards to G.set_analog. Driven Stage 0's shipped build
  // registers NO JavaScriptBridge surface at all (verified in its
  // source), so today this feed reaches the game's window and finds
  // no receiver: the cartridge plays on the digital key path above.
  // The moment a Driven build registers that receiver, this same
  // feed drives it with no GameCast change. __gc.analogState()
  // reports whether a receiver is present, and verification
  // installs a recorder at exactly this boundary to prove what
  // GameCast delivers (see DRIVEN-CART-REPORT.md).
  var analogVec = { x: 0, y: 0 };   // latest shell vector, screen coords
  var analogDelivered = 0;          // successful deliveries to a receiver
  function deliverAnalog() {
    if (!nativeEntry || nativeEntry.key !== "driven-native") return;
    var win = null;
    try { win = frame.contentWindow; } catch (e) { /* not ready */ }
    if (!win || typeof win.GCSetAnalog !== "function") return;
    var mag = Math.sqrt(analogVec.x * analogVec.x + analogVec.y * analogVec.y);
    try {
      win.GCSetAnalog(analogVec.x, -analogVec.y, mag > 0.001);
      analogDelivered++;
    } catch (e) { /* a receiver that throws is the game's side */ }
  }
  // Glass taps. The native game's title and menu screens are built
  // for mouse presses, and its project turns touch-to-mouse
  // emulation OFF — a finger tap on its own page does nothing to its
  // buttons (verified against the shipped build). So GameCast arms
  // a small translator inside the game's document (same origin):
  // a tap (touch down/up within a few px) is re-fed to the game's
  // canvas as the mousedown/mouseup pair those screens expect. It
  // is the pointer counterpart of the keyboard feeding: page-level,
  // the game itself untouched. Real mouse input is not translated —
  // it reaches the game directly and needs no help.
  function armGlassTaps() {
    var doc = null, win = null;
    try { doc = frame.contentDocument; win = frame.contentWindow; } catch (e) { return; }
    if (!doc || !win || doc.__gcTapArmed) return;
    doc.__gcTapArmed = true;
    var downPt = null;
    doc.addEventListener("touchstart", function (e) {
      var t = e.changedTouches && e.changedTouches[0];
      if (t) downPt = { x: t.clientX, y: t.clientY };
    }, { passive: true });
    doc.addEventListener("touchend", function (e) {
      if (!downPt) return;
      var t = e.changedTouches && e.changedTouches[0];
      var p = downPt;
      downPt = null;
      if (!t) return;
      if (Math.abs(t.clientX - p.x) > 24 || Math.abs(t.clientY - p.y) > 24) return;
      var target = doc.getElementById("canvas") || doc.body || doc;
      ["mousedown", "mouseup"].forEach(function (type) {
        var ev;
        try {
          ev = new win.MouseEvent(type, {
            clientX: p.x, clientY: p.y, button: 0,
            buttons: type === "mousedown" ? 1 : 0,
            bubbles: true, cancelable: true, view: win
          });
        } catch (err) { return; }
        target.dispatchEvent(ev);
      });
    }, { passive: true });
  }
  // The game's page navigates once internally (its bootstrap hands
  // over to its game page), so the translator is (re)armed on every
  // frame load; the guard makes repeats no-ops. A frame load is also
  // a layout-settle moment (see settleScreen above).
  frame.addEventListener("load", function () { armGlassTaps(); settleScreen(); deliverAnalog(); });
  // Begin loading a native game's page (called when the cartridge is
  // tapped, so the page loads while the boot sweep plays). Resolves
  // true when the frame document has loaded; false on timeout, with
  // bootFailMessage set for the screen.
  var nativeLoadPromise = null;
  function beginNativeLoad(entry) {
    nativeEntry = entry;
    nativeReleaseAll();
    var url = nativeUrl(entry);
    nativeLoadPromise = new Promise(function (resolve) {
      var settled = false;
      var to = setTimeout(function () {
        if (settled) return;
        settled = true;
        frame.onload = null;
        bootFailMessage = "That game could not be loaded. Check your connection and try again.";
        resolve(false);
      }, 45000);
      frame.onload = function () {
        if (settled) return;
        settled = true;
        clearTimeout(to);
        frame.onload = null;
        log("native page loaded:", url);
        resolve(true);
      };
      // Assign (or re-assign) src last: a fresh navigation every
      // insertion, like a cartridge reset.
      try { frame.src = url; } catch (e) {
        clearTimeout(to);
        bootFailMessage = "That game could not be loaded. Check your connection and try again.";
        resolve(false);
      }
    });
    return nativeLoadPromise;
  }
  function loadNative(entry) {
    // Runs as the boot sweep's load step. The outgoing cartridge's
    // game save is persisted before the machine changes hands, and
    // the core's identity is cleared: while a native game runs,
    // nothing in the machine may act on the old cartridge's data.
    if (currentRom) persistSram();
    currentRom = null; currentCode = ""; currentRomHash = "";
    pendingSram = null; paused = false; sramRestorePending = false;
    ringClear();
    refreshSlotCache();
    gameTitle = entry.title;
    return (nativeLoadPromise || beginNativeLoad(entry)).then(function (ok) {
      if (ok) {
        say(entry.saveNote === "none"
          ? "Native game loaded. This game has no saves."
          : "Native game loaded. This game saves itself.");
      }
      return ok;
    });
  }
  function stopNative() {
    if (!nativeEntry) return;
    nativeReleaseAll();
    analogVec = { x: 0, y: 0 };
    deliverAnalog(); // a final centered, inactive value if a receiver exists
    nativeEntry = null;
    nativeLoadPromise = null;
    frame.onload = null;
    // Give keyboard focus back to the machine's page: while the
    // frame held it, the cartridge keyboard map would go unheard.
    try { frame.blur(); } catch (e) { /* no-op */ }
    if (window.focus) window.focus();
    try { frame.src = "about:blank"; } catch (e) { /* already gone */ }
    applyScreen();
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
    if (state === "native") return; // the frame shows the picture, not the canvas
    if (state === "idle") drawStandby();
    else if (state === "error") drawError();
    else if (state === "game") drawGameFrame();
  }
  function drawGameFrame() {
    if (!sctx || !currentRom) return;
    var p = api.gc_frame_rgba();
    img.data.set(M.HEAPU8.subarray(p, p + W * H * 4));
    offCtx.putImageData(img, 0, 0);
    sctx.imageSmoothingEnabled = filter !== "sharp";
    sctx.drawImage(off, 0, 0, screen.width, screen.height);
  }

  // ---- boot sequence ----
  function startBoot(loadFn, kind) {
    var gen = ++bootGen;
    pendingLoad = { fn: loadFn, gen: gen, kind: kind || "game" };
    state = "boot";
    message = "";
    bootFailMessage = "";
    sweepT0 = performance.now();
    applyScreen();
    return gen;
  }
  function finishBoot() {
    if (state !== "boot" || !pendingLoad) return;
    var p = pendingLoad;
    pendingLoad = null;
    p.fn().then(function (ok) {
      if (p.gen !== bootGen) { log("stale boot result discarded"); return; }
      if (ok) {
        state = p.kind === "native" ? "native" : "game";
      } else {
        state = "error";
        message = bootFailMessage || UNSUPPORTED;
        bootFailMessage = "";
        drawError();
      }
      applyScreen();
      if (p.kind === "native") settleScreen();
    });
  }
  function skipBoot() {
    if (state === "boot") finishBoot();
  }

  // ---- frame loop ----
  var acc = 0, lastT = 0;
  var paused = false; // set while the SRAM-keep choice is on screen
  function loop(t) {
    requestAnimationFrame(loop);
    if (!ready) return;
    if (state === "boot") { drawSweep(t); return; }
    if (state !== "game" || !currentRom) return;
    if (sramRestorePending) {
      if (!lsGet(sramKey())) { sramRestorePending = false; noteSramBaseline(); }
      else if (readSramBytes().length) {
        // Clear the flag ONLY on a successful restore — or when the
        // stored save is marked broken, in which case it stays in
        // storage untouched and persist stays blocked (fix 2).
        if (restoreSram()) sramRestorePending = false;
        else if (sramBroken[currentRom]) sramRestorePending = false;
      }
    }
    if (paused) { lastT = 0; return; }
    if (rewinding) {
      var now = performance.now();
      if (now >= rwNextAt) {
        rewindStepBack();
        rwNextAt = now + 66; // ~15 snapshots/s back (~1.5x reverse)
      }
      return;
    }
    if (!lastT) lastT = t;
    var elapsed = t - lastT;
    lastT = t;
    acc += elapsed * 60 / 1000 * speed;
    var n = Math.floor(acc);
    if (n > 8 * speed) n = 8 * speed;
    // Fix 8: drop the whole accumulated backlog, keeping only the
    // fractional remainder. The old code subtracted only the frames
    // it ran, so after a hidden tab (or the boot sweep) the game
    // drained the backlog at up to 8x for seconds.
    acc -= Math.floor(acc);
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
    // Rewind snapshot: at most one per tick, spacing recorded honestly
    // from the core frame counter.
    var cf = api.gc_frame_counter();
    if (rwLastFrame < 0 || cf - rwLastFrame >= RW_EVERY) {
      var snap = captureState();
      if (snap) ringPush(snap, cf);
    }
  }

  // ---- keyboard ----
  var KB = {
    ArrowRight: KEY.RIGHT, ArrowLeft: KEY.LEFT, ArrowUp: KEY.UP, ArrowDown: KEY.DOWN,
    KeyZ: KEY.B, KeyX: KEY.A, Enter: KEY.START, ShiftRight: KEY.SELECT, ShiftLeft: KEY.SELECT,
    KeyA: KEY.L, KeyS: KEY.R
  };
  window.addEventListener("keydown", function (e) {
    if (state === "native" && nativeEntry && screenVisible) {
      // Native game running and on screen: the physical keyboard is
      // the game's keyboard — forward the press as-is (the game maps
      // the codes it knows) and keep the page itself out of the way.
      nativeKeyEvent(e.code, e.key, true);
      if (e.code.indexOf("Arrow") === 0 || e.code === "Space" || e.code === "Backspace")
        e.preventDefault();
      return;
    }
    if (e.code === "Backspace") {
      e.preventDefault();
      if (!e.repeat && !paused && !pendingSram) rewindStart();
      return;
    }
    if (state === "boot") { skipBoot(); return; }
    var bit = KB[e.code];
    if (bit) { kbMask |= bit; e.preventDefault(); }
  });
  window.addEventListener("keyup", function (e) {
    if (state === "native" && nativeEntry && screenVisible) {
      nativeKeyEvent(e.code, e.key, false);
      if (e.code.indexOf("Arrow") === 0 || e.code === "Space" || e.code === "Backspace")
        e.preventDefault();
      return;
    }
    if (e.code === "Backspace") {
      e.preventDefault();
      rewindStop();
      return;
    }
    var bit = KB[e.code];
    if (bit) { kbMask &= ~bit; e.preventDefault(); }
  });

  setInterval(persistSram, 5000);
  document.addEventListener("visibilitychange", function () {
    if (document.hidden) persistSram();
    else { lastT = 0; acc = 0; } // fix 8: no catch-up burst on return
  });

  // ---- screen rect sync with the Godot shell ----
  function applyScreen() {
    if (!screen) return;
    if (!screenRect) {
      screen.style.display = "none"; crt.style.display = "none";
      frame.style.display = "none";
      return;
    }
    var x = screenRect[0] * window.innerWidth;
    var y = screenRect[1] * window.innerHeight;
    var w = screenRect[2] * window.innerWidth;
    var h = screenRect[3] * window.innerHeight;
    screen.style.left = x + "px";
    screen.style.top = y + "px";
    screen.style.width = w + "px";
    screen.style.height = h + "px";
    crt.style.left = x + "px";
    crt.style.top = y + "px";
    crt.style.width = w + "px";
    crt.style.height = h + "px";
    // The native frame fills the shell's whole screen window (the
    // glass rect), not the cartridge's 3:2 rect: the game expands
    // to fill its window, so the picture reaches the glass edges.
    // Same visibility rule as the canvas (the shelf and the menu
    // hide it through GCSetScreenVisible). Falls back to the 3:2
    // rect if a shell ever runs without registering the glass.
    var fr = glassRect || screenRect;
    frame.style.left = (fr[0] * window.innerWidth) + "px";
    frame.style.top = (fr[1] * window.innerHeight) + "px";
    frame.style.width = (fr[2] * window.innerWidth) + "px";
    frame.style.height = (fr[3] * window.innerHeight) + "px";
    frame.style.display = (nativeEntry && state === "native" && screenVisible) ? "block" : "none";
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    var bw = Math.max(2, Math.round(w * dpr));
    var bh = Math.max(2, Math.round(h * dpr));
    if (screen.width !== bw || screen.height !== bh) {
      screen.width = bw;
      screen.height = bh;
    }
    screen.style.display = state === "native" ? "none" : (screenVisible ? "block" : "none");
    applyFilter();
    redrawStatic();
  }
  window.addEventListener("resize", applyScreen);
  window.addEventListener("orientationchange", function () {
    setTimeout(applyScreen, 60);
  });
  // White-strip hardening (Dec 27, 2026): a live cloud-browser check
  // showed the native picture short of the glass top by ~8% while
  // every local measurement has the frame exactly on the glass (see
  // WHITE-STRIP-REPORT.md). One GameCast-side mechanism that can
  // produce a stale layout in a real browser — a rect registered
  // against a still-settling window (URL-bar collapse, window
  // manager resize, compositor lag) — is invisible to the headless
  // harness, so the layout is re-applied whenever the page
  // resurfaces and on a short settle series after a native boot.
  // applyScreen is idempotent: when nothing moved, nothing changes.
  var settleTimers = [];
  function settleScreen() {
    applyScreen();
    settleTimers.forEach(clearTimeout);
    settleTimers = [250, 900, 2500].map(function (ms) {
      return setTimeout(applyScreen, ms);
    });
  }
  window.addEventListener("pageshow", settleScreen);
  window.addEventListener("focus", settleScreen);
  if (window.visualViewport)
    window.visualViewport.addEventListener("resize", applyScreen);

  // ---- safe-area bottom clearance (layout option 2, Dec 30, 2026) ----
  // The shell pins its utility deck to the bottom of the viewport
  // with real clearance for the phone's gesture bar / home
  // indicator: max(34px, 10px + env(safe-area-inset-bottom)) — the
  // standing rule (env() alone reads 0 on Android Chrome, so the
  // 34px floor is baked in here, never the raw inset). A hidden
  // probe element measures the inset the CSS way; the shell polls
  // window.GCSafeBottom() and re-runs its layout when it changes.
  var safeProbe = document.createElement("div");
  safeProbe.style.cssText = "position:fixed;left:0;bottom:0;width:1px;" +
    "height:env(safe-area-inset-bottom, 0px);visibility:hidden;pointer-events:none;";
  document.body.appendChild(safeProbe);
  var safeBottomCache = -1;
  function measureSafeBottom() {
    var inset = safeProbe.offsetHeight || 0;
    safeBottomCache = Math.max(34, 10 + Math.round(inset));
    return safeBottomCache;
  }
  window.GCSafeBottom = function () {
    return safeBottomCache < 0 ? measureSafeBottom() : safeBottomCache;
  };
  window.addEventListener("resize", measureSafeBottom);
  window.addEventListener("orientationchange", function () {
    setTimeout(measureSafeBottom, 60);
  });
  if (window.visualViewport)
    window.visualViewport.addEventListener("resize", measureSafeBottom);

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

  // ---- export / import ----
  // One JSON file per game:
  // { magic, version, gameCode, romKey, gameTitle, exportedAt,
  //   sram: base64|null, sramTs,
  //   slots: { quick|1..4: { v, savedAt, frame, sramTs, sramHash,
  //                          data: base64, sram: base64|null } },
  //   settings: { tint, filter } }
  // A slot's sram is that point's own game save (older exports may
  // not carry it; import treats it as optional).
  function buildExport(romKey) {
    var jobs = SLOT_NAMES.map(function (slot) {
      return idbGetState(romKey, slot).then(function (rec) { return [slot, rec]; });
    });
    // A failed slot read REJECTS the whole export (fix e): an export
    // that silently omits a slot is not a backup.
    return Promise.all(jobs).then(function (pairs) {
      var slots = {};
      pairs.forEach(function (p) {
        var rec = p[1];
        if (!rec) return;
        slots[p[0]] = {
          v: rec.v, savedAt: rec.savedAt, frame: rec.frame,
          sramTs: rec.sramTs, sramHash: rec.sramHash,
          romHash: rec.romHash || null,
          data: bytesToB64(rec.data),
          sram: rec.sram ? bytesToB64(rec.sram) : null
        };
      });
      var obj = {
        magic: EXPORT_MAGIC,
        version: EXPORT_VERSION,
        gameCode: romKey === currentRom ? currentCode : null,
        romHash: romKey === currentRom ? currentRomHash : null,
        romKey: romKey,
        gameTitle: romKey === currentRom ? gameTitle : "",
        exportedAt: Date.now(),
        sram: lsGet("gamecast.sram." + romKey),
        sramTs: parseInt(lsGet("gamecast.sramts." + romKey) || "0", 10) || 0,
        slots: slots,
        settings: {
          tint: window.GCStoreGet("gamecast.tint") || "clear",
          filter: filter
        }
      };
      return obj;
    });
  }
  function exportGame() {
    if (state === "native") {
      say(nativeEntry && nativeEntry.saveNote === "none"
        ? "Game data export works with cartridge games. This game has no saves to export."
        : "Game data export works with cartridge games. This game keeps its own saves.");
      return Promise.resolve(null);
    }
    if (!currentRom) { say("Load a game first, then export its data."); return Promise.resolve(null); }
    persistSram();
    return buildExport(currentRom).then(function (obj) {
      // Fill the game code from a live read if it is still missing.
      if (!obj.gameCode) obj.gameCode = currentCode;
      if (!obj.romHash) obj.romHash = currentRomHash;
      var str = JSON.stringify(obj);
      window.__gcLastExport = str;
      try {
        var blob = new Blob([str], { type: "application/json" });
        var url = URL.createObjectURL(blob);
        var a = document.createElement("a");
        a.href = url;
        a.download = "gamecast-" + currentRom.replace(/[^a-z0-9-]/gi, "_") + ".gamecast.json";
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
      } catch (e) { log("export download failed", e); }
      say("Game data exported. Keep the file safe; it is your backup.");
      return obj;
    }, function (err) {
      log("export failed", err);
      say("A save-anywhere point could not be read, so the export was not made.");
      return null;
    });
  }
  // Import (fix 4): EVERYTHING is validated before storage is
  // touched — identity against the real ROM, state and SRAM sizes
  // against the core's. If the import would replace existing data,
  // the machine asks first (pendingImport; GCResolveImport). Slot
  // records are all written and every result checked; the game save
  // is written only after every slot write succeeded. An import for
  // the running game whose game save differs goes through the same
  // keep/use choice as a slot load (fix 4e).
  var pendingImport = null; // { target, slotRecs, sramBytes, obj }
  function expectedStateSize(target) {
    if (target === currentRom && ready) {
      var sz = api.gc_state_size();
      if (sz) return sz;
    }
    // Both bundled games measure exactly this on this core
    // (Stage 2 report); a load-your-own target is always currentRom.
    return 397312;
  }
  function expectedSramSize(target) {
    if (target === currentRom && ready) {
      var sz = api.gc_sram_size();
      if (sz) return sz;
    }
    if (own(ROMS, target)) return BUNDLED_SRAM;
    return 0;
  }
  function importFromObject(obj) {
    // Validate EVERYTHING before touching storage.
    if (!obj || typeof obj !== "object") return { ok: false, why: "notjson" };
    if (obj.magic !== EXPORT_MAGIC) return { ok: false, why: "magic" };
    if (obj.version !== EXPORT_VERSION) return { ok: false, why: "version" };
    // Fix (b): identity is the game code, or — for a cartridge whose
    // header code field is blank — the ROM hash. A file with neither
    // cannot be verified and is refused.
    if (typeof obj.gameCode !== "string") obj.gameCode = "";
    if (!obj.gameCode && !obj.romHash) return { ok: false, why: "nogame" };
    var target = null;
    if (typeof obj.romKey === "string" && own(ROMS, obj.romKey)) target = obj.romKey; // fix (c): own-property only
    else if (currentRom && obj.romKey === currentRom) target = currentRom;
    else if (currentRom && obj.gameCode && obj.gameCode === currentCode) target = currentRom;
    if (!target) return { ok: false, why: "wronggame" };
    // Fix 4b: the claimed code must match the ROM the file targets.
    var expCode = own(ROMS, target) ? (BUNDLED_CODES[target] || "") : (target === currentRom ? currentCode : "");
    if (expCode) {
      if (obj.gameCode !== expCode) return { ok: false, why: "wronggame" };
    } else if (!obj.romHash || obj.romHash !== currentRomHash) {
      return { ok: false, why: "wronggame" }; // code-less ROM: hash is the identity
    }
    if (obj.romHash && target === currentRom && obj.romHash !== currentRomHash)
      return { ok: false, why: "wronggame" };
    var stateSize = expectedStateSize(target);
    var sramSize = expectedSramSize(target);
    var slotRecs = [];
    var slots = obj.slots || {};
    for (var k in slots) {
      if (SLOT_NAMES.indexOf(k) < 0) continue;
      var s = slots[k];
      if (!s || typeof s.data !== "string") return { ok: false, why: "badslot" };
      var data;
      try { data = b64ToBytes(s.data); } catch (e) { return { ok: false, why: "badslot" }; }
      // Fix 4c / Copilot P1c: a state that is not exactly the core's
      // state size is refused here — never written over a good point.
      if (data.length !== stateSize) return { ok: false, why: "badslot" };
      var slotSram = null;
      if (s.sram) {
        try { slotSram = b64ToBytes(s.sram); } catch (e) { return { ok: false, why: "badslot" }; }
        if (sramSize && slotSram.length !== sramSize) return { ok: false, why: "badslot" };
        if (!slotSram.length) slotSram = null;
      }
      slotRecs.push([k, {
        v: STATE_VERSION, gameCode: obj.gameCode, romHash: s.romHash || obj.romHash || null,
        romKey: target, slot: k,
        savedAt: s.savedAt || 0, frame: s.frame || 0,
        sramTs: s.sramTs || 0, sramHash: s.sramHash || "",
        sram: slotSram,
        data: data
      }]);
    }
    var sramBytes = null;
    if (obj.sram) {
      try { sramBytes = b64ToBytes(obj.sram); } catch (e) { return { ok: false, why: "badsram" }; }
      if (sramSize && sramBytes.length !== sramSize) return { ok: false, why: "badsram" };
      if (!sramBytes.length) sramBytes = null;
    }
    var payload = { target: target, slotRecs: slotRecs, sramBytes: sramBytes, obj: obj };
    // Fix 4a: if anything would be replaced, the machine asks first.
    return importWouldReplace(payload).then(function (replaces) {
      if (replaces) {
        pendingImport = payload;
        say("Importing will replace the game save and save-anywhere points for " +
          (obj.gameTitle || target) + ". Choose IMPORT AND REPLACE to continue, or cancel.");
        return { ok: false, why: "confirm" };
      }
      return doImportWrites(payload);
    }, function () {
      say("GameCast could not read its own storage, so nothing was imported.");
      return { ok: false, why: "readerror" };
    });
  }
  function importWouldReplace(payload) {
    if (payload.sramBytes && lsGet("gamecast.sram." + payload.target)) return Promise.resolve(true);
    var jobs = payload.slotRecs.map(function (p) {
      return idbGetState(payload.target, p[0]);
    });
    return Promise.all(jobs).then(function (recs) {
      return recs.some(function (r) { return !!r; });
    });
  }
  function doImportWrites(payload) {
    var target = payload.target, obj = payload.obj, sramBytes = payload.sramBytes;
    var jobs = payload.slotRecs.map(function (p) { return idbPutState(target, p[0], p[1]); });
    return Promise.all(jobs).then(function (results) {
      // Fix 4d: every slot write is checked. Any failure means the
      // game save is NOT written and success is NOT announced.
      if (results.some(function (r) { return !r; })) {
        say("The import failed partway, so the game save was not replaced. Some save-anywhere points may not have been written.");
        return { ok: false, why: "writefail" };
      }
      if (obj.settings) {
        if (typeof obj.settings.tint === "string")
          window.GCStoreSet("gamecast.tint", obj.settings.tint);
        if (typeof obj.settings.filter === "string" &&
            FILTERS.indexOf(obj.settings.filter) >= 0) {
          filter = obj.settings.filter;
          lsSet("gamecast.filter", filter);
          applyFilter();
        }
      }
      if (target === currentRom) refreshSlotCache();
      if (!sramBytes) {
        say("Game data imported for " + (obj.gameTitle || target) + ".");
        return { ok: true, target: target };
      }
      if (target === currentRom && state === "game") {
        // Fix 4e: the running game's save is protected by the same
        // keep/use choice a slot load gets.
        persistSram();
        var cur = currentSramBytes();
        if (fnvHash(cur) !== fnvHash(sramBytes)) {
          pendingSram = { importOnly: true, bytes: null, slot: null, curSram: cur, recSram: sramBytes };
          paused = true;
          say("Save-anywhere points imported. Your current game save differs from the imported one. Choose which game save to keep.");
          return { ok: true, target: target, sramChoice: true };
        }
        say("Game data imported for " + (obj.gameTitle || target) + ".");
        return { ok: true, target: target };
      }
      if (!storeSram(target, sramBytes)) {
        say("The save-anywhere points were imported, but the game save could not be written to storage.");
        return { ok: false, why: "writefail" };
      }
      if (target === currentRom) sramRestorePending = true; // applied when the game runs
      say("Game data imported for " + (obj.gameTitle || target) + ".");
      return { ok: true, target: target };
    });
  }
  function resolveImportChoice(yes) {
    if (!pendingImport) return Promise.resolve({ ok: false, why: "nopending" });
    var p = pendingImport;
    pendingImport = null;
    if (!yes) {
      say("Import cancelled. Nothing was changed.");
      return Promise.resolve({ ok: false, why: "cancelled" });
    }
    return doImportWrites(p);
  }
  function importFromString(str) {
    var obj;
    try { obj = JSON.parse(str); } catch (e) {
      say("That file is not a GameCast export.");
      return Promise.resolve({ ok: false, why: "notjson" });
    }
    var pre = importFromObject(obj);
    if (pre && typeof pre.then === "function") {
      return pre.then(function (r) {
        if (!r.ok && r.why !== "confirm" && r.why !== "cancelled") sayImportFail(r.why);
        return r;
      });
    }
    sayImportFail(pre.why);
    return Promise.resolve(pre);
  }
  function sayImportFail(why) {
    if (why === "wronggame") say("That file belongs to a different game.");
    else if (why === "version") say("That export was made by a different GameCast version.");
    else if (why === "badslot") say("That file's save-anywhere data is not the right size for this game, so nothing was imported.");
    else if (why === "badsram") say("That file's game save is not the right size for this game, so nothing was imported.");
    else if (why === "nogame") say("That file does not say which game it belongs to, so nothing was imported.");
    else say("That file is not a GameCast export.");
  }
  var importInput = document.createElement("input");
  importInput.type = "file";
  importInput.id = "gc-import-input";
  importInput.accept = ".json,.gcx,application/json";
  importInput.style.display = "none";
  document.body.appendChild(importInput);
  importInput.addEventListener("change", function () {
    var f = importInput.files && importInput.files[0];
    importInput.value = "";
    if (!f) return;
    f.text().then(function (str) { return importFromString(str); })
      .catch(function (e) {
        log("import read error", e);
        say("That file could not be read.");
      });
  });

  // ---- public API for the Godot handheld (and for tests) ----
  window.GCStats = function () {
    return JSON.stringify({
      fps: statFps, coreMs: statCoreMsAvg, frames: framesTotal,
      coreFrame: ready && currentRom ? api.gc_frame_counter() : 0,
      gameTitle: gameTitle, rom: currentRom || "", gameCode: currentCode,
      speed: speed, ready: ready,
      state: state, message: message,
      native: state === "native",
      nativeKey: nativeEntry ? nativeEntry.key : "",
      nativeTitle: nativeEntry ? nativeEntry.title : "",
      nativeSaveNote: nativeEntry ? (nativeEntry.saveNote || "self") : "",
      nativeManifest: NATIVE_CARTS.map(function (c) { return c.key; }),
      msg: msg, msgSeq: msgSeq,
      paused: paused,
      importChoice: !!pendingImport,
      romHash: currentRomHash,
      filter: filter,
      rewind: rewindInfo(),
      sramChoice: !!pendingSram,
      slots: slotCache.romKey === currentRom ? slotCache.slots : {}
    });
  };
  window.GCKeys = function (mask) {
    touchMask = mask | 0;
    if (state === "boot" && touchMask !== 0) skipBoot();
    // While a native game runs, the deck IS its keyboard.
    if (state === "native" && nativeEntry) nativeFeedMask(touchMask);
  };
  // The shell joystick's continuous vector (screen coords: +x
  // right, +y down, (0,0) in the dead zone). Stored always; it is
  // delivered into the native frame only while the Driven cartridge
  // runs, and only if the game registered a receiver (see the
  // analog feed section above for the honest boundary).
  window.GCSetAnalog = function (x, y) {
    analogVec = { x: +x || 0, y: +y || 0 };
    deliverAnalog();
    return true;
  };
  window.GCSetSpeed = function (n) {
    if (n === 1 || n === 2 || n === 4) { speed = n; log("speed", n + "x"); }
  };
  window.GCBootRom = function (name) {
    if (!ready || !own(ROMS, name)) return false;
    var gen = startBoot(function () { return loadBundled(name, gen); });
    return true;
  };
  window.GCBootNative = function (key) {
    var entry = nativeCart(key);
    if (!entry) return false;
    // The page starts loading at the tap, so it loads while the
    // boot sweep plays; the sweep's load step waits for it.
    beginNativeLoad(entry);
    var gen = startBoot(function () { return loadNative(entry); }, "native");
    return true;
  };
  window.GCStopNative = function () { stopNative(); return true; };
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
  window.GCSetGlassRect = function (fx, fy, fw, fh) {
    glassRect = [fx, fy, fw, fh];
    window.__gcGlassRect = glassRect;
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
          // Rect entries (shelf cart labels) carry their size too,
          // so checks can prove the labels never overlap.
          if (typeof v.w === "number") { out[k].w = v.w; out[k].h = v.h; }
        }
      }
      window.__gcLayout = out;
    } catch (e) { /* ignore */ }
  };
  // Save-anywhere: fire-and-forget for the bridge; results arrive as
  // player messages in GCStats (msg/msgSeq). The legacy names drive
  // the quicksave slot.
  window.GCSaveState = function () { saveSlotInternal("quick"); return true; };
  window.GCLoadState = function () { loadSlotInternal("quick"); return true; };
  window.GCSaveSlot = function (n) { saveSlotInternal(n); return true; };
  window.GCLoadSlot = function (n) { loadSlotInternal(n); return true; };
  window.GCSlotInfo = function () {
    return JSON.stringify(slotCache.romKey === currentRom ? slotCache.slots : {});
  };
  window.GCResolveSramChoice = function (keepCurrent) {
    resolveSramChoice(!!keepCurrent);
    return true;
  };
  window.GCResolveImport = function (yes) {
    resolveImportChoice(!!yes);
    return true;
  };
  window.GCPause = function (v) { paused = !!v; return true; };
  window.GCRewindStart = function () { return rewindStart(); };
  window.GCRewindStop = function () { return rewindStop(); };
  window.GCSetFilter = function (name) { return setFilter(name); };
  window.GCExportGame = function () { exportGame(); return true; };
  window.GCImportGame = function () { importInput.click(); return true; };

  // Test hooks: promise-based internals for scripted verification.
  window.__gc = {
    saveSlot: saveSlotInternal,
    loadSlot: loadSlotInternal,
    resolveSram: resolveSramChoice,
    captureState: captureState,
    sramBytes: readSramBytes,
    sramRestore: restoreSramBytes,
    persistSram: persistSram,
    slotRecord: idbGetState,
    rewindStart: rewindStart,
    rewindStop: rewindStop,
    rewindInfo: rewindInfo,
    ringDebug: function () {
      var sum = 0;
      ring.forEach(function (sg) { sum += sg.bytes; });
      return { ringBytes: ringBytes, segSum: sum, segs: ring.length, snaps: ringSnaps };
    },
    setRewindCap: function (bytes) { RW_CAP = bytes; },
    setFilter: setFilter,
    setPaused: function (v) { paused = !!v; },
    isPaused: function () { return paused; },
    exportGame: exportGame,
    importString: importFromString,
    resolveImport: resolveImportChoice,
    romHash: function () { return currentRomHash; },
    sramPending: function () { return sramRestorePending; },
    sramBroken: function () { return !!(currentRom && sramBroken[currentRom]); },
    refreshSlots: refreshSlotCache,
    bootNative: function (key) { return window.GCBootNative(key); },
    stopNative: stopNative,
    setAnalog: function (x, y) { return window.GCSetAnalog(x, y); },
    analogState: function () {
      var receiver = false;
      try {
        receiver = !!frame.contentWindow &&
          typeof frame.contentWindow.GCSetAnalog === "function";
      } catch (e) { /* frame not ready */ }
      return {
        vec: { x: analogVec.x, y: analogVec.y },
        delivered: analogDelivered,
        receiverPresent: receiver,
        forCart: nativeEntry ? nativeEntry.key : ""
      };
    },
    nativeInfo: function () {
      return {
        active: !!nativeEntry && state === "native",
        key: nativeEntry ? nativeEntry.key : "",
        url: nativeEntry ? nativeUrl(nativeEntry) : "",
        fedMask: nativeFedMask,
        frameDisplay: frame.style.display,
        frameFrac: glassRect || screenRect,
        frameSrc: frame.getAttribute("src") || ""
      };
    },
    hash: fnvHash,
    state: function () { return state; },
    currentRom: function () { return currentRom; },
    currentCode: function () { return currentCode; }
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
      applyFilter();
      log("core ready; machine at shelf");
    })
    .catch(function (e) { log("core init failed", e); });
})();
