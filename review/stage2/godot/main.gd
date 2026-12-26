extends Control
## GameCast Stage 1 — the machine (hyper-real revision).
## The handheld body is a product PHOTOGRAPH of a clear-plastic
## console (shell_geometry.gd holds the measured geometry: screen
## glass, buttons). Godot draws the photo full-bleed, a tint wash over
## its silhouette, and invisible hit zones over the photographed
## buttons; PressFX shades a button while it is held, since the photo
## itself cannot move. The mGBA core lives in the page (glue.js,
## Route B); its screen is the #gc-screen canvas, aligned into the
## photo's screen window by fractional rects pushed through
## JavaScriptBridge (window.GCSetScreenRect). Deck controls feed
## window.GCKeys(mask) exactly like Stage 0. All bridge use is guarded
## so the project opens in the editor.

const K_A := 1
const K_B := 2
const K_SELECT := 4
const K_START := 8
const K_RIGHT := 16
const K_LEFT := 32
const K_UP := 64
const K_DOWN := 128
const K_R := 256
const K_L := 512

const TINTS := {
	"clear": Color(1.00, 1.00, 1.00, 0.14),
	"jade": Color(0.25, 0.95, 0.55, 0.30),
	"purple": Color(0.62, 0.35, 0.95, 0.30),
	"smoke": Color(0.07, 0.07, 0.09, 0.44),
}
const TINT_CHIPS := {
	"clear": Color(0.92, 0.94, 0.95),
	"jade": Color(0.30, 0.85, 0.50),
	"purple": Color(0.60, 0.38, 0.92),
	"smoke": Color(0.15, 0.15, 0.18),
}
const TINT_ORDER: Array[String] = ["clear", "jade", "purple", "smoke"]

const ART := "res://art/"

var _is_web := false
var _mask := 0
var _dpad_mask := 0
var _poll := 0.0
var _tint := "clear"
var _speed := 1
var _state := ""
var _landscape := false
var _last_frac := Rect2(-1, -1, -1, -1)
var _layout_reg := {}
var _bold: Font

var _shell: ShellView
var _fx: PressFX
var _photo_rect := Rect2()
var _fps_label: Label
var _status_label: Label
var _dpad: DPad
var _btn_a: HitZone
var _btn_b: HitZone
var _btn_select: HitZone
var _btn_start: HitZone
var _btn_l: HitZone
var _btn_r: HitZone
var _btn_shelf: TextureButton
var _btn_speed: TextureButton
var _btn_save: TextureButton
var _btn_load: TextureButton
var _btn_rewind: TextureButton
var _btn_menu: TextureButton
var _swatches := {}
# Stage 2: features panel (slots / filter / rewind info / game data)
var _panel: Control
var _panel_bg: ColorRect
var _panel_title: Label
var _panel_msg: Label
var _panel_close: TextureButton
var _sec_slots: Label
var _slot_rows := {}        # slot name -> {info, save, load}
var _note_label: Label
var _sec_screen: Label
var _filter_btns := {}      # filter name -> TextureButton
var _filter := "smoothed"
var _sec_rewind: Label
var _rewind_label: Label
var _rewind_seconds := -1
var _sec_data: Label
var _btn_export: TextureButton
var _btn_import: TextureButton
var _slots_info := {}
var _last_msg_seq := -1
var _msg_hold := 0.0
# Stage 2: game-save choice dialog (shown when a loaded save-anywhere
# point carries an older game save than the machine's current one)
var _choice: Control
var _choice_dim: ColorRect
var _choice_box: Panel
var _choice_text: Label
var _choice_keep: TextureButton
var _choice_use: TextureButton
var _choice_shown := false
var _shelf: Control
var _shelf_bg: ColorRect
var _shelf_title: Label
var _shelf_sub: Label
var _shelf_msg: Label
var _shelf_close: TextureButton
var _carts := {}
var _cart_labels := {}


func _ready() -> void:
	_is_web = OS.has_feature("web")
	_build()
	_wire()
	var saved: Variant = _js("window.GCStoreGet ? window.GCStoreGet('gamecast.tint') : ''")
	if saved is String and TINTS.has(saved):
		_tint = saved
	_apply_tint()
	get_tree().root.size_changed.connect(func() -> void: _layout())
	_layout()
	_open_shelf()
	if not _is_web:
		_status_label.text = "Editor / non-web build — core bridge inactive."
	call_deferred("_layout")


func _process(delta: float) -> void:
	_poll += delta
	if _msg_hold > 0.0:
		_msg_hold -= delta
	if _poll >= 0.25:
		_poll = 0.0
		_update_stats()
	_update_fx()


func _update_fx() -> void:
	## Shade the photographed buttons that are currently held.
	if _fx == null:
		return
	var e: Array = []
	var held := _mask | _dpad_mask
	if held & K_A:
		e.append({"rect": _btn_a.get_rect(), "round": true})
	if held & K_B:
		e.append({"rect": _btn_b.get_rect(), "round": true})
	if held & K_SELECT:
		e.append({"rect": _btn_select.get_rect(), "round": false})
	if held & K_START:
		e.append({"rect": _btn_start.get_rect(), "round": false})
	if held & K_L:
		e.append({"rect": _btn_l.get_rect(), "round": false})
	if held & K_R:
		e.append({"rect": _btn_r.get_rect(), "round": false})
	if _dpad_mask != 0:
		e.append({"rect": _dpad.get_rect(), "round": true,
			"off": _dpad.direction() * _dpad.size.x * 0.045})
	_fx.set_entries(e)


# ---------------------------------------------------------------- build ----
func _tex(p: String) -> Texture2D:
	return load(ART + p) as Texture2D


func _bold_font() -> Font:
	if _bold == null:
		var fv := FontVariation.new()
		fv.base_font = get_theme_default_font()
		fv.variation_embolden = 0.55
		_bold = fv
	return _bold


func _label(text: String, col := Color(0.88, 0.90, 0.92)) -> Label:
	var l := Label.new()
	l.text = text
	l.horizontal_alignment = HORIZONTAL_ALIGNMENT_CENTER
	l.vertical_alignment = VERTICAL_ALIGNMENT_CENTER
	l.mouse_filter = MOUSE_FILTER_IGNORE
	l.add_theme_color_override("font_color", col)
	l.add_theme_color_override("font_shadow_color", Color(0, 0, 0, 0.55))
	l.add_theme_constant_override("shadow_offset_x", 2)
	l.add_theme_constant_override("shadow_offset_y", 2)
	return l


func _tex_btn(normal: String, pressed: String, text := "") -> TextureButton:
	var b := TextureButton.new()
	b.texture_normal = _tex(normal)
	b.texture_pressed = _tex(pressed)
	b.ignore_texture_size = true
	b.stretch_mode = TextureButton.STRETCH_SCALE
	if text != "":
		var l := _label(text)
		l.set_anchors_preset(PRESET_FULL_RECT)
		b.add_child(l)
		b.set_meta("label", l)
	return b


func _build() -> void:
	_shell = ShellView.new()
	_shell.photo_tex_portrait = _tex("shell_portrait.webp")
	_shell.photo_tex_landscape = _tex("shell_landscape.webp")
	_shell.mask_tex_portrait = _tex("tint_mask_portrait.png")
	_shell.mask_tex_landscape = _tex("tint_mask_landscape.png")
	_shell.badge_tex = _tex("emblem_badge.png")
	add_child(_shell)

	_fps_label = _label("", Color(0.72, 0.78, 0.75, 0.85))
	_fps_label.horizontal_alignment = HORIZONTAL_ALIGNMENT_RIGHT
	add_child(_fps_label)

	_status_label = _label("", Color(0.80, 0.86, 0.82))
	add_child(_status_label)

	_fx = PressFX.new()
	_fx.shade_tex = _tex("fx_shade.png")
	_fx.ring_tex = _tex("fx_ring.png")
	add_child(_fx)

	_dpad = DPad.new()
	add_child(_dpad)

	_btn_a = HitZone.new()
	_btn_b = HitZone.new()
	_btn_select = HitZone.new()
	_btn_start = HitZone.new()
	_btn_l = HitZone.new()
	_btn_r = HitZone.new()
	for b in [_btn_a, _btn_b, _btn_select, _btn_start, _btn_l, _btn_r]:
		add_child(b)

	_btn_shelf = _tex_btn("util.png", "util_pressed.png", "SHELF")
	_btn_speed = _tex_btn("util.png", "util_pressed.png", "SPEED 1x")
	_btn_save = _tex_btn("util.png", "util_pressed.png", "SAVE")
	_btn_load = _tex_btn("util.png", "util_pressed.png", "LOAD")
	_btn_rewind = _tex_btn("util.png", "util_pressed.png", "REWIND")
	_btn_menu = _tex_btn("util.png", "util_pressed.png", "MENU")
	for b in [_btn_shelf, _btn_speed, _btn_save, _btn_load, _btn_rewind, _btn_menu]:
		add_child(b)

	for tname in TINT_ORDER:
		var sw := Button.new()
		sw.focus_mode = FOCUS_NONE
		_swatches[tname] = sw
		add_child(sw)

	_build_shelf()
	_build_panel()
	_build_choice()


func _build_shelf() -> void:
	_shelf = Control.new()
	_shelf.mouse_filter = MOUSE_FILTER_STOP
	_shelf_bg = ColorRect.new()
	_shelf_bg.color = Color(0.03, 0.045, 0.04, 0.94)
	_shelf_bg.mouse_filter = MOUSE_FILTER_STOP
	_shelf.add_child(_shelf_bg)
	_shelf_title = _label("CARTRIDGE SHELF", Color(0.85, 0.95, 0.88))
	_shelf_title.add_theme_font_override("font", _bold_font())
	_shelf.add_child(_shelf_title)
	_shelf_sub = _label("Tap a cartridge to play.", Color(0.70, 0.78, 0.72))
	_shelf.add_child(_shelf_sub)
	_shelf_msg = _label("", Color(1.0, 0.85, 0.60))
	_shelf.add_child(_shelf_msg)
	_shelf_close = _tex_btn("util.png", "util_pressed.png", "CLOSE")
	_shelf.add_child(_shelf_close)
	var defs := {
		"pp": ["cart_pp.png", "POCKET POSSE"],
		"lsl": ["cart_lsl.png", "LONE STAR LEGEND"],
		"own": ["cart_own.png", "LOAD YOUR OWN"],
	}
	for key in defs:
		var cb := TextureButton.new()
		cb.texture_normal = _tex(defs[key][0])
		cb.ignore_texture_size = true
		cb.stretch_mode = TextureButton.STRETCH_SCALE
		_shelf.add_child(cb)
		_carts[key] = cb
		var cl := _label(defs[key][1], Color(0.85, 0.90, 0.86))
		cl.add_theme_font_override("font", _bold_font())
		_shelf.add_child(cl)
		_cart_labels[key] = cl
	add_child(_shelf)


const SLOT_ORDER: Array[String] = ["quick", "1", "2", "3", "4"]
const SLOT_TITLES := {
	"quick": "Quick", "1": "Slot 1", "2": "Slot 2", "3": "Slot 3", "4": "Slot 4",
}
const FILTER_ORDER: Array[String] = ["smoothed", "sharp", "crt"]
const FILTER_TITLES := {
	"smoothed": "Smoothed", "sharp": "Sharp pixels", "crt": "Soft CRT",
}


func _section_label(text: String) -> Label:
	var l := _label(text, Color(0.62, 0.85, 0.70))
	l.horizontal_alignment = HORIZONTAL_ALIGNMENT_LEFT
	l.add_theme_font_override("font", _bold_font())
	return l


func _build_panel() -> void:
	_panel = Control.new()
	_panel.mouse_filter = MOUSE_FILTER_STOP
	_panel_bg = ColorRect.new()
	_panel_bg.color = Color(0.03, 0.045, 0.04, 0.96)
	_panel_bg.mouse_filter = MOUSE_FILTER_STOP
	_panel.add_child(_panel_bg)
	_panel_title = _label("GAMECAST MENU", Color(0.85, 0.95, 0.88))
	_panel_title.add_theme_font_override("font", _bold_font())
	_panel_title.horizontal_alignment = HORIZONTAL_ALIGNMENT_LEFT
	_panel.add_child(_panel_title)
	_panel_close = _tex_btn("util.png", "util_pressed.png", "CLOSE")
	_panel.add_child(_panel_close)
	_panel_msg = _label("", Color(1.0, 0.85, 0.60))
	_panel.add_child(_panel_msg)
	_sec_slots = _section_label("SAVE ANYWHERE — A SNAPSHOT OF THIS EXACT MOMENT")
	_panel.add_child(_sec_slots)
	for sname in SLOT_ORDER:
		var info := _label("", Color(0.85, 0.90, 0.86))
		info.horizontal_alignment = HORIZONTAL_ALIGNMENT_LEFT
		_panel.add_child(info)
		var sb := _tex_btn("util.png", "util_pressed.png", "SAVE")
		var lb := _tex_btn("util.png", "util_pressed.png", "LOAD")
		_panel.add_child(sb)
		_panel.add_child(lb)
		_slot_rows[sname] = {"info": info, "save": sb, "load": lb}
	_note_label = _label("Game save: the save the game itself keeps. Save anywhere: a snapshot of this exact moment, made by GameCast. Both live on this device.", Color(0.70, 0.78, 0.72))
	_note_label.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	_note_label.vertical_alignment = VERTICAL_ALIGNMENT_TOP
	_panel.add_child(_note_label)
	_sec_screen = _section_label("SCREEN FILTER")
	_panel.add_child(_sec_screen)
	for fname in FILTER_ORDER:
		var fb := _tex_btn("util.png", "util_pressed.png", FILTER_TITLES[fname])
		_panel.add_child(fb)
		_filter_btns[fname] = fb
	_sec_rewind = _section_label("REWIND")
	_panel.add_child(_sec_rewind)
	_rewind_label = _label("Hold REWIND on the machine (or the Backspace key) to go back.", Color(0.85, 0.90, 0.86))
	_rewind_label.horizontal_alignment = HORIZONTAL_ALIGNMENT_LEFT
	_rewind_label.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	_rewind_label.vertical_alignment = VERTICAL_ALIGNMENT_TOP
	_panel.add_child(_rewind_label)
	_sec_data = _section_label("GAME DATA — MOVE A GAME BETWEEN DEVICES")
	_panel.add_child(_sec_data)
	_btn_export = _tex_btn("util.png", "util_pressed.png", "EXPORT GAME DATA")
	_btn_import = _tex_btn("util.png", "util_pressed.png", "IMPORT GAME DATA")
	_panel.add_child(_btn_export)
	_panel.add_child(_btn_import)
	_panel.visible = false
	add_child(_panel)


func _build_choice() -> void:
	_choice = Control.new()
	_choice.mouse_filter = MOUSE_FILTER_STOP
	_choice_dim = ColorRect.new()
	_choice_dim.color = Color(0.0, 0.0, 0.0, 0.62)
	_choice_dim.mouse_filter = MOUSE_FILTER_STOP
	_choice.add_child(_choice_dim)
	_choice_box = Panel.new()
	var sb := StyleBoxFlat.new()
	sb.bg_color = Color(0.05, 0.08, 0.065, 0.98)
	sb.set_corner_radius_all(14)
	sb.set_border_width_all(2)
	sb.border_color = Color(0.35, 0.65, 0.45)
	_choice_box.add_theme_stylebox_override("panel", sb)
	_choice.add_child(_choice_box)
	_choice_text = _label("Your game save is newer than this save-anywhere point.\nWhich game save do you want to keep?", Color(0.90, 0.94, 0.90))
	_choice_text.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	_choice.add_child(_choice_text)
	_choice_keep = _tex_btn("util.png", "util_pressed.png", "KEEP MY GAME SAVE")
	_choice_use = _tex_btn("util.png", "util_pressed.png", "USE THE POINT'S SAVE")
	_choice.add_child(_choice_keep)
	_choice.add_child(_choice_use)
	_choice.visible = false
	add_child(_choice)


func _wire() -> void:
	_dpad.mask_changed.connect(func(m: int) -> void:
		_dpad_mask = m
		_send_keys())
	var holds := {
		_btn_a: K_A, _btn_b: K_B, _btn_select: K_SELECT, _btn_start: K_START,
		_btn_l: K_L, _btn_r: K_R,
	}
	for b in holds:
		var bit: int = holds[b]
		b.button_down.connect(func() -> void: _press(bit))
		b.button_up.connect(func() -> void: _release(bit))
	_btn_shelf.pressed.connect(_open_shelf)
	_btn_speed.pressed.connect(_cycle_speed)
	# SAVE / LOAD on the deck are the quicksave slot; results come back
	# as player messages through GCStats (see _update_stats).
	_btn_save.pressed.connect(func() -> void:
		_js("window.GCSaveState && window.GCSaveState()"))
	_btn_load.pressed.connect(func() -> void:
		_js("window.GCLoadState && window.GCLoadState()"))
	_btn_rewind.button_down.connect(func() -> void:
		_js("window.GCRewindStart && window.GCRewindStart()"))
	_btn_rewind.button_up.connect(func() -> void:
		_js("window.GCRewindStop && window.GCRewindStop()"))
	_btn_menu.pressed.connect(_open_panel)
	_panel_close.pressed.connect(_close_panel)
	for sname in SLOT_ORDER:
		var sn: String = sname
		var row: Dictionary = _slot_rows[sn]
		(row["save"] as TextureButton).pressed.connect(func() -> void:
			_js("window.GCSaveSlot && window.GCSaveSlot('%s')" % sn))
		(row["load"] as TextureButton).pressed.connect(func() -> void:
			_js("window.GCLoadSlot && window.GCLoadSlot('%s')" % sn))
	for fname in FILTER_ORDER:
		var fn: String = fname
		(_filter_btns[fn] as TextureButton).pressed.connect(func() -> void:
			_filter = fn
			_js("window.GCSetFilter && window.GCSetFilter('%s')" % fn)
			_mark_filter_buttons())
	_btn_export.pressed.connect(func() -> void:
		_js("window.GCExportGame && window.GCExportGame()"))
	_btn_import.pressed.connect(func() -> void:
		_panel_msg.text = "Choose a GameCast export file…"
		_js("window.GCImportGame && window.GCImportGame()"))
	_choice_keep.pressed.connect(func() -> void:
		_js("window.GCResolveSramChoice && window.GCResolveSramChoice(true)"))
	_choice_use.pressed.connect(func() -> void:
		_js("window.GCResolveSramChoice && window.GCResolveSramChoice(false)"))
	_shelf_close.pressed.connect(_close_shelf)
	_carts["pp"].pressed.connect(func() -> void: _boot_rom("pocket-posse"))
	_carts["lsl"].pressed.connect(func() -> void: _boot_rom("lone-star-legend"))
	_carts["own"].pressed.connect(func() -> void:
		_shelf_msg.text = "Choose a .gba file on your device…"
		_js("window.GCBootFile && window.GCBootFile()"))
	for tname in TINT_ORDER:
		var sw: Button = _swatches[tname]
		var tn: String = tname
		sw.pressed.connect(func() -> void: _set_tint(tn))


# --------------------------------------------------------------- bridge ----
func _js(expr: String) -> Variant:
	if _is_web:
		return JavaScriptBridge.eval(expr)
	return null


func _press(bit: int) -> void:
	_mask |= bit
	_send_keys()


func _release(bit: int) -> void:
	_mask &= ~bit
	_send_keys()


func _send_keys() -> void:
	_js("window.GCKeys && window.GCKeys(%d)" % (_mask | _dpad_mask))


func _set_tint(tname: String) -> void:
	if not TINTS.has(tname):
		return
	_tint = tname
	_apply_tint()
	_js("window.GCStoreSet && window.GCStoreSet('gamecast.tint', '%s')" % tname)


func _apply_tint() -> void:
	_shell.tint_color = TINTS[_tint]
	_shell.queue_redraw()
	for tname in TINT_ORDER:
		var sw: Button = _swatches[tname]
		var normal := StyleBoxFlat.new()
		normal.bg_color = TINT_CHIPS[tname]
		normal.set_corner_radius_all(7)
		if tname == _tint:
			normal.set_border_width_all(3)
			normal.border_color = Color(0.95, 0.97, 0.96)
		else:
			normal.set_border_width_all(1)
			normal.border_color = Color(0.05, 0.05, 0.06)
		sw.add_theme_stylebox_override("normal", normal)
		var pressed := normal.duplicate() as StyleBoxFlat
		sw.add_theme_stylebox_override("pressed", pressed)
		sw.add_theme_stylebox_override("hover", normal)


func _cycle_speed() -> void:
	_speed = 2 if _speed == 1 else (4 if _speed == 2 else 1)
	_js("window.GCSetSpeed && window.GCSetSpeed(%d)" % _speed)
	var l: Label = _btn_speed.get_meta("label")
	l.text = "SPEED %dx" % _speed
	_status_label.text = "Speed %dx." % _speed


func _open_shelf() -> void:
	_shelf.visible = true
	_shell.screen_covered = true
	_shell.queue_redraw()
	_js("window.GCSetScreenVisible && window.GCSetScreenVisible(false)")


func _close_shelf() -> void:
	_shelf.visible = false
	_shell.screen_covered = false
	_shell.queue_redraw()
	_js("window.GCSetScreenVisible && window.GCSetScreenVisible(true)")


func _open_panel() -> void:
	_panel.visible = true
	_shell.screen_covered = true
	_shell.queue_redraw()
	_js("window.GCSetScreenVisible && window.GCSetScreenVisible(false)")
	_refresh_slot_rows()
	_mark_filter_buttons()


func _close_panel() -> void:
	_panel.visible = false
	if not _shelf.visible:
		_shell.screen_covered = false
		_shell.queue_redraw()
		_js("window.GCSetScreenVisible && window.GCSetScreenVisible(true)")


func _mark_filter_buttons() -> void:
	for fname in FILTER_ORDER:
		var b: TextureButton = _filter_btns[fname]
		var l: Label = b.get_meta("label")
		l.text = ("● " if fname == _filter else "") + FILTER_TITLES[fname]


func _ago_text(saved_at_ms: float) -> String:
	var delta := Time.get_unix_time_from_system() - saved_at_ms / 1000.0
	if delta < 90.0:
		return "just now"
	if delta < 5400.0:
		return "%d min ago" % int(delta / 60.0)
	if delta < 172800.0:
		return "%d h ago" % int(delta / 3600.0)
	return "%d d ago" % int(delta / 86400.0)


func _refresh_slot_rows() -> void:
	for sname in SLOT_ORDER:
		var row: Dictionary = _slot_rows[sname]
		var info: Label = row["info"]
		var meta: Variant = _slots_info.get(sname, null)
		if meta is Dictionary:
			info.text = "%s — saved %s" % [SLOT_TITLES[sname], _ago_text(float(meta.get("savedAt", 0)))]
		else:
			info.text = "%s — empty" % SLOT_TITLES[sname]


func _show_choice() -> void:
	_choice.visible = true
	_choice_shown = true


func _hide_choice() -> void:
	_choice.visible = false
	_choice_shown = false


func _boot_rom(name: String) -> void:
	_close_shelf()
	_status_label.text = "Inserting cartridge…"
	_js("window.GCBootRom && window.GCBootRom('%s')" % name)


func _update_stats() -> void:
	if not _is_web:
		return
	var s: Variant = _js("window.GCStats ? window.GCStats() : ''")
	if not (s is String) or s == "":
		return
	var data: Variant = JSON.parse_string(s)
	if not (data is Dictionary):
		return
	_state = str(data.get("state", ""))
	_fps_label.text = "FPS %s · CORE %s MS" % [str(data.get("fps", "-")), str(data.get("coreMs", "-"))]
	# Stage 2 plumbing: one-shot player messages win the status line
	# for a few seconds; slot info, rewind measure, filter, and the
	# game-save choice all ride the same poll.
	var seq := int(data.get("msgSeq", 0))
	if seq != _last_msg_seq:
		_last_msg_seq = seq
		var m := str(data.get("msg", ""))
		if m != "":
			_status_label.text = m
			_panel_msg.text = m
			_msg_hold = 5.0
		_slots_info = data.get("slots", {})
		_refresh_slot_rows()
	var rw: Variant = data.get("rewind", {})
	if rw is Dictionary:
		_rewind_seconds = int(rw.get("seconds", -1))
		if _rewind_seconds >= 0:
			_rewind_label.text = "Hold REWIND on the machine (or the Backspace key) to go back. Rewind currently holds about %d seconds." % _rewind_seconds
	var f := str(data.get("filter", ""))
	if f != "" and f != _filter:
		_filter = f
		_mark_filter_buttons()
	if bool(data.get("sramChoice", false)):
		if not _choice_shown:
			_show_choice()
	elif _choice_shown:
		_hide_choice()
	if _state == "game":
		# The shelf closes when a boot starts (below), never just because
		# a game is running — the shelf may be open over a running game.
		var title := str(data.get("gameTitle", ""))
		if title != "" and _msg_hold <= 0.0:
			_status_label.text = "Now playing: %s" % title
	elif _state == "boot":
		if _shelf.visible:
			_close_shelf()
	elif _state == "error":
		var emsg := str(data.get("message", ""))
		_shelf_msg.text = emsg
		_status_label.text = emsg


# --------------------------------------------------------------- layout ----
func _place(c: Control, center: Vector2, sz: Vector2) -> void:
	c.position = center - sz * 0.5
	c.size = sz


func _reg(nm: String, rect: Rect2, vp: Vector2) -> void:
	var c := rect.get_center() / vp
	_layout_reg[nm] = {"x": c.x, "y": c.y}


func _btn_label(b: TextureButton, px: int) -> void:
	if b.has_meta("label"):
		var l: Label = b.get_meta("label")
		l.add_theme_font_size_override("font_size", px)


func _geo() -> Dictionary:
	## Measured photo geometry for the active layout family.
	if _landscape:
		return {
			"aspect": ShellGeometry.LANDSCAPE_ASPECT,
			"glass": ShellGeometry.LANDSCAPE_GLASS,
			"game": ShellGeometry.LANDSCAPE_GAME,
			"dpad": ShellGeometry.LANDSCAPE_DPAD, "dpad_r": ShellGeometry.LANDSCAPE_DPAD_R,
			"a": ShellGeometry.LANDSCAPE_A, "a_r": ShellGeometry.LANDSCAPE_A_R,
			"b": ShellGeometry.LANDSCAPE_B, "b_r": ShellGeometry.LANDSCAPE_B_R,
			"select": ShellGeometry.LANDSCAPE_SELECT, "select_size": ShellGeometry.LANDSCAPE_SELECT_SIZE,
			"start": ShellGeometry.LANDSCAPE_START, "start_size": ShellGeometry.LANDSCAPE_START_SIZE,
		}
	return {
		"aspect": ShellGeometry.PORTRAIT_ASPECT,
		"glass": ShellGeometry.PORTRAIT_GLASS,
		"game": ShellGeometry.PORTRAIT_GAME,
		"dpad": ShellGeometry.PORTRAIT_DPAD, "dpad_r": ShellGeometry.PORTRAIT_DPAD_R,
		"a": ShellGeometry.PORTRAIT_A, "a_r": ShellGeometry.PORTRAIT_A_R,
		"b": ShellGeometry.PORTRAIT_B, "b_r": ShellGeometry.PORTRAIT_B_R,
		"select": ShellGeometry.PORTRAIT_SELECT, "select_size": ShellGeometry.PORTRAIT_SELECT_SIZE,
		"start": ShellGeometry.PORTRAIT_START, "start_size": ShellGeometry.PORTRAIT_START_SIZE,
	}


func _photo_pt(frac: Vector2) -> Vector2:
	return _photo_rect.position + frac * _photo_rect.size


func _layout() -> void:
	var vp := get_viewport_rect().size
	if vp.x <= 0 or vp.y <= 0:
		return
	_landscape = vp.x > vp.y
	_shell.landscape = _landscape
	_shell.position = Vector2.ZERO
	_shell.size = vp
	_fx.position = Vector2.ZERO
	_fx.size = vp
	var g := _geo()
	# Fit the photograph into the viewport (small margin), centered
	# horizontally; vertically centered in the space above the utility
	# strip when the strip sits below the machine, else centered.
	var margin := minf(vp.x, vp.y) * 0.016
	var avail := Vector2(vp.x - margin * 2.0, vp.y - margin * 2.0)
	var strip_h := clampf(vp.y * 0.075, 40.0, 64.0)
	var pw := avail.x
	var ph := pw / float(g["aspect"])
	if ph > avail.y:
		ph = avail.y
		pw = ph * float(g["aspect"])
	var strip_below := (avail.y - ph) >= strip_h * 0.92
	var area_h := avail.y - (strip_h if strip_below else 0.0)
	if ph > area_h:
		ph = area_h
		pw = ph * float(g["aspect"])
	var px := margin + (avail.x - pw) * 0.5
	var py := margin + (area_h - ph) * 0.5
	_photo_rect = Rect2(px, py, pw, ph)
	_shell.photo_rect = _photo_rect
	var glass := Rect2(_photo_pt((g["glass"] as Rect2).position),
		(g["glass"] as Rect2).size * _photo_rect.size)
	_shell.glass_rect = glass
	_shell.queue_redraw()
	# Hit zones over the photographed controls.
	var dpad_r := float(g["dpad_r"]) * pw
	_place(_dpad, _photo_pt(g["dpad"]), Vector2(dpad_r, dpad_r) * 2.0)
	_place(_btn_a, _photo_pt(g["a"]), Vector2.ONE * float(g["a_r"]) * pw * 2.0)
	_place(_btn_b, _photo_pt(g["b"]), Vector2.ONE * float(g["b_r"]) * pw * 2.0)
	_place(_btn_select, _photo_pt(g["select"]), (g["select_size"] as Vector2) * _photo_rect.size)
	_place(_btn_start, _photo_pt(g["start"]), (g["start_size"] as Vector2) * _photo_rect.size)
	# L/R: the photos are front views (no visible shoulders), so the
	# shoulder zones run along the body's top edge, left and right.
	var sh := Rect2(px + pw * 0.055, py - margin * 0.35, pw * 0.27, ph * 0.052 + margin * 0.7)
	_btn_l.position = sh.position
	_btn_l.size = sh.size
	var sh2 := Rect2(px + pw * 0.675, sh.position.y, sh.size.x, sh.size.y)
	_btn_r.position = sh2.position
	_btn_r.size = sh2.size
	# Utility strip: below the machine when there is room, otherwise
	# overlaid along the machine's bottom edge.
	var strip: Rect2
	if strip_below:
		strip = Rect2(margin, py + ph + (avail.y - ph - strip_h) * 0.28, avail.x, strip_h)
	else:
		strip = Rect2(px + pw * 0.10, py + ph - strip_h * 1.06, pw * 0.80, strip_h)
	_layout_util_row(strip.position.x, strip.position.y, strip.size.x, strip.size.y,
		strip.position.y + strip.size.y * 0.14, strip.size.y * 0.72)
	# Status: centered in the gap under the machine, else just above
	# the utility strip.
	if strip_below:
		_status_label.position = Vector2(margin, strip.position.y - vp.y * 0.034)
		_status_label.size = Vector2(avail.x, vp.y * 0.030)
	else:
		_status_label.position = Vector2(px + pw * 0.2, strip.position.y - vp.y * 0.036)
		_status_label.size = Vector2(pw * 0.6, vp.y * 0.032)
	_status_label.horizontal_alignment = HORIZONTAL_ALIGNMENT_CENTER
	_status_label.add_theme_font_size_override("font_size", int(clampf(vp.y * 0.019, 11.0, 20.0)))
	# FPS: discreet, top-right corner of the page.
	_fps_label.position = Vector2(vp.x * 0.53, vp.y * 0.006)
	_fps_label.size = Vector2(vp.x * 0.455, vp.y * 0.024)
	_fps_label.add_theme_font_size_override("font_size", int(clampf(vp.y * 0.0155, 10.0, 16.0)))
	# Screen window: push the 3:2 game rect to the page as fractions.
	var game := Rect2(_photo_pt((g["game"] as Rect2).position),
		(g["game"] as Rect2).size * _photo_rect.size)
	var frac := Rect2(game.position / vp, game.size / vp)
	if frac.position.distance_to(_last_frac.position) > 0.0005 or frac.size.distance_to(_last_frac.size) > 0.0005:
		_last_frac = frac
		_js("window.GCSetScreenRect && window.GCSetScreenRect(%f, %f, %f, %f)" % [frac.position.x, frac.position.y, frac.size.x, frac.size.y])
	_reg("screen", game, vp)
	_reg("dpad", _dpad.get_rect(), vp)
	_reg("a", _btn_a.get_rect(), vp)
	_reg("b", _btn_b.get_rect(), vp)
	_reg("select", _btn_select.get_rect(), vp)
	_reg("start", _btn_start.get_rect(), vp)
	_reg("l", _btn_l.get_rect(), vp)
	_reg("r", _btn_r.get_rect(), vp)
	_js("window.GCRegisterLayout && window.GCRegisterLayout('%s')" % JSON.stringify(_layout_reg))
	_layout_shelf(vp.x * 0.02, vp.y * 0.02, vp.x * 0.96, vp.y * 0.96)
	_layout_panel(vp.x * 0.02, vp.y * 0.02, vp.x * 0.96, vp.y * 0.96)
	_layout_choice(vp)


func _layout_util_row(sx: float, sy: float, sw: float, sh: float, row_y: float, row_h: float) -> void:
	var items: Array = [
		[_btn_shelf, 0.118], [_btn_speed, 0.118], [_btn_save, 0.092], [_btn_load, 0.092],
		[_btn_rewind, 0.118], [_btn_menu, 0.098],
	]
	var gap := sw * 0.014
	var total := gap * 3.0
	for it in items:
		total += sw * it[1]
	var swatch_sz := minf(row_h * 0.85, sw * 0.055)
	total += gap * 1.4 + swatch_sz * 4.0 + gap * 3.0
	var x := sx + (sw - total) * 0.5
	for it in items:
		var b: TextureButton = it[0]
		var w: float = sw * float(it[1])
		_place(b, Vector2(x + w * 0.5, row_y + row_h * 0.5), Vector2(w, row_h))
		_btn_label(b, int(row_h * 0.36))
		x += w + gap
	x += gap * 0.4
	for tname in TINT_ORDER:
		var swb: Button = _swatches[tname]
		_place(swb, Vector2(x + swatch_sz * 0.5, row_y + row_h * 0.5), Vector2(swatch_sz, swatch_sz))
		x += swatch_sz + gap
	var vp := get_viewport_rect().size
	_reg("shelf_btn", _btn_shelf.get_rect(), vp)
	_reg("speed_btn", _btn_speed.get_rect(), vp)
	_reg("save_btn", _btn_save.get_rect(), vp)
	_reg("load_btn", _btn_load.get_rect(), vp)
	_reg("rewind_btn", _btn_rewind.get_rect(), vp)
	_reg("menu_btn", _btn_menu.get_rect(), vp)
	_reg("swatch_jade", (_swatches["jade"] as Button).get_rect(), vp)
	_reg("swatch_smoke", (_swatches["smoke"] as Button).get_rect(), vp)


func _layout_shelf(sx: float, sy: float, sw: float, sh: float) -> void:
	_shelf.position = Vector2(sx, sy)
	_shelf.size = Vector2(sw, sh)
	_shelf_bg.position = Vector2.ZERO
	_shelf_bg.size = Vector2(sw, sh)
	var pw := sw
	var ph := sh
	_shelf_title.position = Vector2(pw * 0.015, ph * 0.035)
	_shelf_title.size = Vector2(pw * 0.73, ph * 0.075)
	_shelf_title.add_theme_font_size_override("font_size", int(ph * (0.052 if not _landscape else 0.068)))
	_shelf_sub.position = Vector2(0, ph * 0.105)
	_shelf_sub.size = Vector2(pw, ph * 0.045)
	_shelf_sub.add_theme_font_size_override("font_size", int(ph * (0.024 if not _landscape else 0.034)))
	var close_w := pw * (0.20 if not _landscape else 0.13)
	var close_h := ph * (0.048 if not _landscape else 0.075)
	_place(_shelf_close, Vector2(pw - close_w * 0.5 - pw * 0.025, ph * 0.055), Vector2(close_w, close_h))
	_btn_label(_shelf_close, int(close_h * 0.38))
	_shelf_msg.position = Vector2(pw * 0.08, ph * 0.90)
	_shelf_msg.size = Vector2(pw * 0.84, ph * 0.055)
	_shelf_msg.add_theme_font_size_override("font_size", int(ph * (0.024 if not _landscape else 0.034)))
	var cart_h_max := ph * (0.335 if not _landscape else 0.58)
	var centers := {}
	if not _landscape:
		var cw := pw * 0.415
		centers = {
			"pp": Vector2(pw * 0.268, ph * 0.335),
			"lsl": Vector2(pw * 0.732, ph * 0.335),
			"own": Vector2(pw * 0.5, ph * 0.685),
		}
		var ch := cw * 680.0 / 600.0
		if ch > cart_h_max:
			ch = cart_h_max
			cw = ch * 600.0 / 680.0
		for key in centers:
			_place(_carts[key], centers[key], Vector2(cw, ch))
			var cl: Label = _cart_labels[key]
			cl.position = Vector2(centers[key].x - cw * 0.62, centers[key].y + ch * 0.5 + ph * 0.008)
			cl.size = Vector2(cw * 1.24, ph * 0.042)
			cl.add_theme_font_size_override("font_size", int(ph * 0.0235))
	else:
		var cw2 := pw * 0.255
		centers = {
			"pp": Vector2(pw * 0.175, ph * 0.50),
			"lsl": Vector2(pw * 0.5, ph * 0.50),
			"own": Vector2(pw * 0.825, ph * 0.50),
		}
		var ch2 := cw2 * 680.0 / 600.0
		if ch2 > cart_h_max:
			ch2 = cart_h_max
			cw2 = ch2 * 600.0 / 680.0
		for key in centers:
			_place(_carts[key], centers[key], Vector2(cw2, ch2))
			var cl2: Label = _cart_labels[key]
			cl2.position = Vector2(centers[key].x - cw2 * 0.62, centers[key].y + ch2 * 0.5 + ph * 0.012)
			cl2.size = Vector2(cw2 * 1.24, ph * 0.06)
			cl2.add_theme_font_size_override("font_size", int(ph * 0.034))
	var vp := get_viewport_rect().size
	for key in _carts:
		var r: Rect2 = (_carts[key] as TextureButton).get_rect()
		_reg("cart_" + key, Rect2(r.position + _shelf.position, r.size), vp)
	_reg("shelf_close", Rect2(_shelf_close.get_rect().position + _shelf.position, _shelf_close.get_rect().size), vp)


func _layout_panel(sx: float, sy: float, sw: float, sh: float) -> void:
	_panel.position = Vector2(sx, sy)
	_panel.size = Vector2(sw, sh)
	_panel_bg.position = Vector2.ZERO
	_panel_bg.size = Vector2(sw, sh)
	var pw := sw
	var ph := sh
	var big := 1.35 if _landscape else 1.0
	_panel_title.position = Vector2(pw * 0.015, ph * 0.028)
	_panel_title.size = Vector2(pw * 0.73, ph * 0.062)
	_panel_title.add_theme_font_size_override("font_size", int(ph * 0.048 * big))
	var close_w := pw * (0.20 if not _landscape else 0.13)
	var close_h := ph * (0.048 if not _landscape else 0.075)
	_place(_panel_close, Vector2(pw - close_w * 0.5 - pw * 0.025, ph * 0.052), Vector2(close_w, close_h))
	_btn_label(_panel_close, int(close_h * 0.38))
	_panel_msg.position = Vector2(pw * 0.03, ph * 0.098)
	_panel_msg.size = Vector2(pw * 0.94, ph * 0.038)
	_panel_msg.horizontal_alignment = HORIZONTAL_ALIGNMENT_LEFT
	_panel_msg.add_theme_font_size_override("font_size", int(ph * 0.024 * big))
	_sec_slots.position = Vector2(pw * 0.03, ph * 0.148)
	_sec_slots.size = Vector2(pw * 0.94, ph * 0.034)
	_sec_slots.add_theme_font_size_override("font_size", int(ph * 0.024 * big))
	var row_y := ph * 0.188
	var row_h := ph * 0.056
	var row_gap := ph * 0.007
	for sname in SLOT_ORDER:
		var row: Dictionary = _slot_rows[sname]
		var info: Label = row["info"]
		info.position = Vector2(pw * 0.03, row_y)
		info.size = Vector2(pw * 0.50, row_h)
		info.add_theme_font_size_override("font_size", int(ph * 0.023 * big))
		_place(row["save"], Vector2(pw * 0.645, row_y + row_h * 0.5), Vector2(pw * 0.20, row_h))
		_place(row["load"], Vector2(pw * 0.855, row_y + row_h * 0.5), Vector2(pw * 0.20, row_h))
		_btn_label(row["save"], int(row_h * 0.36))
		_btn_label(row["load"], int(row_h * 0.36))
		row_y += row_h + row_gap
	_note_label.position = Vector2(pw * 0.03, row_y + ph * 0.006)
	_note_label.size = Vector2(pw * 0.94, ph * 0.052)
	_note_label.add_theme_font_size_override("font_size", int(ph * 0.020 * big))
	var y := row_y + ph * 0.066
	_sec_screen.position = Vector2(pw * 0.03, y)
	_sec_screen.size = Vector2(pw * 0.94, ph * 0.034)
	_sec_screen.add_theme_font_size_override("font_size", int(ph * 0.024 * big))
	y += ph * 0.040
	var fb_h := ph * 0.052
	for i in FILTER_ORDER.size():
		var fb: TextureButton = _filter_btns[FILTER_ORDER[i]]
		_place(fb, Vector2(pw * (0.17 + 0.33 * i), y + fb_h * 0.5), Vector2(pw * 0.30, fb_h))
		_btn_label(fb, int(fb_h * 0.34))
	y += fb_h + ph * 0.014
	_sec_rewind.position = Vector2(pw * 0.03, y)
	_sec_rewind.size = Vector2(pw * 0.94, ph * 0.034)
	_sec_rewind.add_theme_font_size_override("font_size", int(ph * 0.024 * big))
	y += ph * 0.040
	_rewind_label.position = Vector2(pw * 0.03, y)
	_rewind_label.size = Vector2(pw * 0.94, ph * 0.042)
	_rewind_label.add_theme_font_size_override("font_size", int(ph * 0.021 * big))
	y += ph * 0.052
	_sec_data.position = Vector2(pw * 0.03, y)
	_sec_data.size = Vector2(pw * 0.94, ph * 0.034)
	_sec_data.add_theme_font_size_override("font_size", int(ph * 0.024 * big))
	y += ph * 0.040
	var db_h := ph * 0.052
	_place(_btn_export, Vector2(pw * 0.255, y + db_h * 0.5), Vector2(pw * 0.45, db_h))
	_place(_btn_import, Vector2(pw * 0.745, y + db_h * 0.5), Vector2(pw * 0.45, db_h))
	_btn_label(_btn_export, int(db_h * 0.32))
	_btn_label(_btn_import, int(db_h * 0.32))
	var vp := get_viewport_rect().size
	_reg("menu_close", Rect2(_panel_close.get_rect().position + _panel.position, _panel_close.get_rect().size), vp)
	for sname in SLOT_ORDER:
		var row2: Dictionary = _slot_rows[sname]
		var pre := "quick" if sname == "quick" else "slot" + sname
		_reg(pre + "_save", Rect2((row2["save"] as TextureButton).get_rect().position + _panel.position, (row2["save"] as TextureButton).get_rect().size), vp)
		_reg(pre + "_load", Rect2((row2["load"] as TextureButton).get_rect().position + _panel.position, (row2["load"] as TextureButton).get_rect().size), vp)
	for fname in FILTER_ORDER:
		_reg("filter_" + fname, Rect2((_filter_btns[fname] as TextureButton).get_rect().position + _panel.position, (_filter_btns[fname] as TextureButton).get_rect().size), vp)
	_reg("export_btn", Rect2(_btn_export.get_rect().position + _panel.position, _btn_export.get_rect().size), vp)
	_reg("import_btn", Rect2(_btn_import.get_rect().position + _panel.position, _btn_import.get_rect().size), vp)


func _layout_choice(vp: Vector2) -> void:
	_choice.position = Vector2.ZERO
	_choice.size = vp
	_choice_dim.position = Vector2.ZERO
	_choice_dim.size = vp
	var bw := minf(vp.x * 0.88, 620.0)
	var bh := clampf(vp.y * 0.30, 170.0, 300.0)
	var bp := Vector2((vp.x - bw) * 0.5, (vp.y - bh) * 0.5)
	_choice_box.position = bp
	_choice_box.size = Vector2(bw, bh)
	_choice_text.position = bp + Vector2(bw * 0.06, bh * 0.07)
	_choice_text.size = Vector2(bw * 0.88, bh * 0.44)
	_choice_text.add_theme_font_size_override("font_size", int(clampf(bh * 0.085, 13.0, 22.0)))
	var btn_h := bh * 0.26
	_place(_choice_keep, bp + Vector2(bw * 0.26, bh * 0.76), Vector2(bw * 0.44, btn_h))
	_place(_choice_use, bp + Vector2(bw * 0.74, bh * 0.76), Vector2(bw * 0.44, btn_h))
	_btn_label(_choice_keep, int(btn_h * 0.30))
	_btn_label(_choice_use, int(btn_h * 0.30))
	_reg("sram_keep", _choice_keep.get_rect(), vp)
	_reg("sram_use", _choice_use.get_rect(), vp)
