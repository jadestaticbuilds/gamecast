class_name PressFX
extends Control
## Press feedback for the photographed buttons: the photo itself
## cannot move, so while a control is held this overlay draws a soft
## radial shade (slightly grown — the "pulse") and a light rim over
## the button. main.gd feeds it entries:
##   {"rect": Rect2, "round": bool, "off": Vector2 (dpad direction)}
## The dpad shade shifts a few px toward the pressed direction.

var shade_tex: Texture2D
var ring_tex: Texture2D
var entries: Array = []
var _pulse := 0.0


func _init() -> void:
	mouse_filter = MOUSE_FILTER_IGNORE


func _process(delta: float) -> void:
	_pulse += delta
	if not entries.is_empty():
		queue_redraw()


func set_entries(e: Array) -> void:
	entries = e
	queue_redraw()


func _draw() -> void:
	if shade_tex == null:
		return
	var grow := 1.05 + 0.02 * sin(_pulse * 9.0)
	for e in entries:
		var r: Rect2 = e["rect"]
		var c := r.get_center() + Vector2(e.get("off", Vector2.ZERO))
		var sz := r.size * grow
		if not bool(e.get("round", true)):
			sz = r.size * Vector2(grow, 1.0 + (grow - 1.0) * 0.6)
		var dr := Rect2(c - sz * 0.5, sz)
		draw_texture_rect(shade_tex, dr, false, Color(1, 1, 1, 0.95))
		if ring_tex:
			draw_texture_rect(ring_tex, dr, false, Color(1, 1, 1, 0.8))
