class_name DPad
extends Control
## The D-pad hit zone over the photographed cross (hyper-real
## revision: the pad itself is the photo, so this draws nothing).
## Tracks touch and mouse drags by position (sliding across the cross
## changes direction, like a real pivoting pad) and supports
## diagonals. Emits the GBA direction bits it reads; main.gd turns the
## held direction into press-feedback shading via PressFX.

signal mask_changed(mask: int)

const B_RIGHT := 16
const B_LEFT := 32
const B_UP := 64
const B_DOWN := 128

var mask := 0
var _touches := {} # index -> local position


func _init() -> void:
	mouse_filter = MOUSE_FILTER_STOP
	custom_minimum_size = Vector2(120, 120)


func _gui_input(event: InputEvent) -> void:
	if event is InputEventScreenTouch:
		var t := event as InputEventScreenTouch
		if t.pressed:
			_touches[t.index] = t.position
		else:
			_touches.erase(t.index)
		_recompute()
		accept_event()
	elif event is InputEventScreenDrag:
		var dr := event as InputEventScreenDrag
		if _touches.has(dr.index):
			_touches[dr.index] = dr.position
			_recompute()
		accept_event()
	elif event is InputEventMouseButton:
		var mb := event as InputEventMouseButton
		if mb.button_index == MOUSE_BUTTON_LEFT:
			if mb.pressed:
				_touches[-1] = mb.position
			else:
				_touches.erase(-1)
			_recompute()
			accept_event()
	elif event is InputEventMouseMotion:
		var mm := event as InputEventMouseMotion
		if _touches.has(-1):
			_touches[-1] = mm.position
			_recompute()


func release_all() -> void:
	_touches.clear()
	_recompute()


func _recompute() -> void:
	var m := 0
	var c := size * 0.5
	for k in _touches:
		var v: Vector2 = _touches[k] - c
		if v.length() < size.x * 0.13:
			continue
		if v.x > size.x * 0.09:
			m |= B_RIGHT
		elif v.x < -size.x * 0.09:
			m |= B_LEFT
		if v.y > size.x * 0.09:
			m |= B_DOWN
		elif v.y < -size.x * 0.09:
			m |= B_UP
	if m != mask:
		mask = m
		mask_changed.emit(mask)
	queue_redraw()


func direction() -> Vector2:
	## Held direction as a unit-ish vector, for press-feedback shading.
	var v := Vector2.ZERO
	if mask & B_RIGHT:
		v.x += 1.0
	if mask & B_LEFT:
		v.x -= 1.0
	if mask & B_DOWN:
		v.y += 1.0
	if mask & B_UP:
		v.y -= 1.0
	return v
