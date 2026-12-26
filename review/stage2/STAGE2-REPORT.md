# GameCast Stage 2 — Report (the features)

Built 2026-12-26 in `~/workspace/gamecast/stage2/` (Stage 1 untouched, mGBA
core not rebuilt). Verified scripted-only in headless Chromium (SwiftShader,
phone portrait 390x844) against the real staged `stage2/dist/`: **27/27
harness checks pass, zero page errors** (`verify/verify_stage2.log`,
`verify/verify_stage2_output.json`, screenshots in `verify/`). Filter pixel
metrics in `verify/filter_metrics.json`. Nothing published; the changed-files
list for republication is at the bottom. Feel is George's to verify; these
numbers are scripted-only evidence from a software-rendered VM, not a phone.

## What Stage 2 added

A MENU button and a REWIND (hold) button join the utility row. The MENU panel
(shelf-style overlay) holds: SAVE ANYWHERE slot rows (Quick + 1–4, each with
saved-at/frame info and SAVE/LOAD), the plain-words note ("Game save: the
save the game itself keeps. Save anywhere: a snapshot of this exact moment,
made by GameCast. Both live on this device."), SCREEN FILTER buttons, a
REWIND section whose label shows the measured window, and GAME DATA
export/import buttons. SAVE/LOAD on the utility row are quicksave/quickload.

## Per-feature results

### Save-anywhere slots (Pocket Posse + Lone Star Legend)
- Slot 1 and quicksave saved with the core paused; the stored bytes hash
  exactly to the live capture at that moment. After ~600 frames of play,
  loading restores the state **byte-exact** (hash match) on both games.
- Records are versioned (v=1) and tagged with the ROM game code
  (AGB-PPSE / AGB-LSLG). A Pocket Posse record planted under Lone Star
  Legend's key is refused with "That save-anywhere point belongs to a
  different game." and the running state is untouched.
- Storage: **IndexedDB** (database "gamecast", store "states", raw byte
  records). Justification: one state is 397,312 bytes; five slots per game
  plus a 32 KB SRAM copy each is ~2.1 MB per game before encoding, and
  localStorage's ~5 MB origin cap (with base64's +33% on top) cannot hold
  that for two games. IDB stores the bytes unencoded. SRAM (32 KB) and
  settings stay in localStorage, as Stage 1 proved.

### Game-save (SRAM) protection on load — as implemented
- Each slot record stores, alongside the state, **a copy of the SRAM at
  save time**, plus its FNV hash and the stored-save timestamp.
- On load: if the current SRAM's hash differs from the point's AND the
  current stored save is newer than the point's, the game pauses and the
  machine asks in a dialog: KEEP MY GAME SAVE / USE THE POINT'S SAVE.
  Keeping restores the current SRAM after the state applies; using the
  point's restores the point's stored SRAM copy. If there is no conflict,
  the point's SRAM copy is applied with the state. Nothing is ever
  overwritten silently. Both branches were exercised in the harness
  (keep: SRAM hash unchanged; use: SRAM hash becomes the point's,
  `2f3db35e`, exactly).
- **Two real bugs were found by the harness and fixed:**
  1. *Savestates do not contain SRAM in this build.* A Node probe against
     the shipped core flipped SRAM, loaded a state captured before the
     flip, and the SRAM stayed flipped. The original design assumed the
     state carried it; without the per-slot SRAM copy, "use the point's
     game save" could never have worked. Records, export and import now
     all carry the per-slot SRAM.
  2. *The game-save restore at ROM load ran too early.* mGBA allocates
     the savedata lazily (`gc_sram_size()` returns 0 until the game first
     touches SRAM), so Stage 1's restore-on-load was silently skipped —
     a latent bug that would have lost game saves across page reloads.
     The glue now flags the restore pending and the main loop retries it
     every tick until the savedata exists (the same path covers
     import-before-starting-the-game). Proven by a new check: play,
     persist, reload the page, start the game — the SRAM hash after
     reload equals the hash before (`pp.reload.sramSurvives`). This also
     closes the SRAM reload-and-continue check owed since Stage 0.

### Rewind
- Hold-to-rewind: the machine's REWIND button (position-tracked hold),
  the `__gc` hooks, and the Backspace key. The ring snapshots every 6
  core frames; each segment holds one full keyframe plus run-delta
  snapshots; segments drop whole at the cap. **Hard cap: 64 MB** of ring
  data. Releasing rewind resumes play from that point and truncates the
  ring there, so later snapshots never chain across the jump.
- Measured (Pocket Posse, scripted): ring grew to 121 snapshots /
  808,693 bytes over a **62.3-second live span**; at that measured byte
  rate (~216 bytes/frame) the 64 MB cap projects to **~5,168 seconds
  (~86 minutes)**. The machine's label states the real number as
  "about N seconds" = the smaller of the live span and the cap
  projection, measured on the device as it plays; it never promises
  30 s, it reports what the ring actually holds.
- Cap machinery proven: with the cap temporarily set to 300 KB, the
  ring trimmed 808,693 → 401,333 bytes (whole segments dropped; the
  residue above 300 KB is the one-segment granularity, ~0.4 MB at
  measured rates — at the real 64 MB cap that is under 1% overshoot).
- Holding REWIND moved the core frame counter back 129 frames (Pocket
  Posse) and 40 frames in the Lone Star Legend spot-check.
- Delta codec unit test (Node): 50/50 randomized round-trips exact; a
  representative delta (clusters + 2,000 scattered byte changes on a
  397,312-byte state) encodes to ~13 KB; identical-state delta is 4 B.

### Filters
- Smoothed (default) / Sharp pixels / Soft CRT, switchable instantly
  from the MENU panel, persisted per device (`gamecast.filter`),
  display-only (the core is never touched). CRT is an honest scanline
  overlay div aligned to the screen rect plus a slight CSS filter.
- Pixel metrics on the game screen (same scene, three filters):
  Smoothed 2,085 distinct colors, blend fraction 0.0244, row energy
  7.97. Sharp 465 colors, blend 0.0006 (true nearest-neighbor). CRT
  2,573 colors, row energy 16.08 — double Smoothed's, the scanline
  periodicity. All three analysis verdicts true.

### Export / import (the phone ↔ iPad path)
- One JSON file per game: header magic `GAMECAST-EXPORT`, version 1,
  game code + ROM key, the current game save (base64 SRAM + timestamp),
  every slot (state + that point's own SRAM + metadata), and settings
  (tint, filter). A real browser download was captured in the harness
  (1,764,598 bytes for Pocket Posse with three slots filled).
- Import validates magic, version and game identity **before** touching
  storage; a wrong-magic file is refused ("That file is not a GameCast
  export.") and a wrong-game file is refused ("That file belongs to a
  different game.").
- Fresh browser context (the "second device"): storage starts empty,
  the file imports, all slots return, the game save returns (hash match
  after starting the game), and imported slot 1 loads **byte-exact**
  against the original device's record (hash `a5865f40` both sides).
  A separate Node probe confirmed the exported state bytes also load
  byte-identical into a fresh core process (frame counter lands on the
  recorded frame, 520 in the probe run).

### Kept from Stage 1, unchanged
Hyper-real shell in both layouts, boot sweep, shelf + load-your-own with
the header check and the exact refusal "This cartridge isn't supported by
GameCast", speed 1x/2x/4x, tints, discreet FPS readout. The dist diff
against Stage 1 confirms only the four files below changed.

## Honest limitations
- All evidence is scripted-only, from a software-rendered VM. On-phone
  speed, touch feel and real-browser storage behavior are George's to
  verify, as with every stage.
- The rewind window the UI quotes is live-measured, not a guarantee: it
  grows as the ring fills and is bounded by the 64 MB cap. In the test
  the observed span was 62 s with a ~86-minute cap projection; a game
  whose states change more per frame will hold less.
- The ring cap is enforced to within one segment (~0.4 MB at measured
  delta rates), not to the byte.
- Slot records written by earlier builds carry no per-slot SRAM copy;
  loading one keeps the current game save (the state itself still
  loads). Every record written by this build carries its SRAM.
- During a rewind of a static/idle scene the picture may not visibly
  change; the frame counter is the reliable proof, and the harness
  treats it as such.
- Sound remains Stage 4, unbuilt, per spec.

## Changed files for republication
Against the Stage 1 publish, exactly four dist files differ; everything
else is byte-identical:

- `glue.js` — all Stage 2 glue (17,437 → 45,729 bytes)
- `index.pck` — Godot scene: MENU panel, REWIND hold button, SRAM-choice
  dialog (2,639,704 → 2,651,224 bytes)
- `game.html` — stage comment + new `index.pck` size in GODOT_CONFIG
- `sw.js` — stage comment only

`stage2/dist/` total: 19 files, 43,919,299 bytes, split-wasm stitch
verified (STITCH MATCH). Publishing was out of scope for this task.
