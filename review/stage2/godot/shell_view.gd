class_name ShellView
extends Control
## Draws the GameCast body — hyper-real revision: the body is a
## product PHOTOGRAPH of a clear-plastic handheld (generated art,
## measured in tools/make_photo_art.py; geometry in shell_geometry.gd).
## This view draws the photo into photo_rect, the tint wash over it
## (a silhouette mask that excludes the screen glass, so a tint never
## touches the screen), and — while the cartridge shelf covers the
## machine and the page screen canvas is hidden — dark glass with the
## emblem in the photo's screen window. Geometry is fed by main.gd.

var photo_tex_portrait: Texture2D
var photo_tex_landscape: Texture2D
var mask_tex_portrait: Texture2D
var mask_tex_landscape: Texture2D
var landscape := false
var badge_tex: Texture2D
var tint_color := Color(1, 1, 1, 0.14)
var photo_rect := Rect2()
var glass_rect := Rect2()
var screen_covered := true


func _init() -> void:
	mouse_filter = MOUSE_FILTER_IGNORE


func _draw() -> void:
	if photo_rect.size == Vector2.ZERO:
		return
	var photo := photo_tex_landscape if landscape else photo_tex_portrait
	if photo:
		draw_texture_rect(photo, photo_rect, false)
	# Tint wash: silhouette mask (screen already cut out of it).
	var mask := mask_tex_landscape if landscape else mask_tex_portrait
	if mask:
		draw_texture_rect(mask, photo_rect, false, tint_color)
	if screen_covered and glass_rect.size != Vector2.ZERO:
		# The page screen is hidden while the shelf is up; show the
		# standby emblem on the photo's glass instead.
		var glass := StyleBoxFlat.new()
		glass.bg_color = Color(0.008, 0.010, 0.009, 0.88)
		glass.set_corner_radius_all(6)
		draw_style_box(glass, glass_rect)
		if badge_tex:
			var bs := minf(glass_rect.size.x, glass_rect.size.y) * 0.62
			var br := Rect2(glass_rect.get_center() - Vector2(bs, bs) * 0.5, Vector2(bs, bs))
			draw_texture_rect(badge_tex, br, false, Color(1, 1, 1, 0.85))
