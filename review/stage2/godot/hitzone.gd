class_name HitZone
extends Control
## An invisible touch/mouse hit zone over a photographed button.
## Emits button_down/button_up like a BaseButton, with per-touch
## tracking so multi-touch holds work (one finger per button, and a
## finger that slides off releases). Draws nothing — the machine's
## buttons are the photograph; press feedback is PressFX's job.

signal button_down
signal button_up

var _touches := {} # index -> bool (inside)


func _init() -> void:
	mouse_filter = MOUSE_FILTER_STOP


func _inside(p: Vector2) -> bool:
	return Rect2(Vector2.ZERO, size).has_point(p)


func _refresh() -> void:
	var held := false
	for k in _touches:
		if _touches[k]:
			held = true
	if held and not bool(get_meta("held", false)):
		set_meta("held", true)
		button_down.emit()
	elif not held and bool(get_meta("held", false)):
		set_meta("held", false)
		button_up.emit()


func _gui_input(event: InputEvent) -> void:
	if event is InputEventScreenTouch:
		var t := event as InputEventScreenTouch
		if t.pressed:
			_touches[t.index] = _inside(t.position)
		else:
			_touches.erase(t.index)
		_refresh()
		accept_event()
	elif event is InputEventScreenDrag:
		var dr := event as InputEventScreenDrag
		if _touches.has(dr.index):
			_touches[dr.index] = _inside(dr.position)
			_refresh()
		accept_event()
	elif event is InputEventMouseButton:
		var mb := event as InputEventMouseButton
		if mb.button_index == MOUSE_BUTTON_LEFT:
			if mb.pressed:
				_touches[-1] = _inside(mb.position)
			else:
				_touches.erase(-1)
			_refresh()
			accept_event()
	elif event is InputEventMouseMotion:
		var mm := event as InputEventMouseMotion
		if _touches.has(-1):
			_touches[-1] = _inside(mm.position)
			_refresh()
