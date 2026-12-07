extends Node

const TRANSIENT_MARKER_TEXT := "__GODOT_MCP_TRANSIENT__"

var _mutex := Mutex.new()
var _log_queue: Array = []
var _logger: Variant = null
var _error_seq := 0

var _peer := StreamPeerTCP.new()
var _connected := false
var _recv_bytes := PackedByteArray()
var _cmd_queue: Array = []
var _handling_cmd := false

var _want_freeze := false
var _is_frozen := false
var _frozen_scene: Node = null
var _saved_scene_process_mode: int = Node.PROCESS_MODE_INHERIT
var _last_mouse_pos := Vector2.ZERO
var _dispatching_event: InputEvent = null
var _event_reached_viewport := false


func _init() -> void:
	_restore_override_cfg()
	process_mode = Node.PROCESS_MODE_ALWAYS
	_setup_logger()


func _exit_tree() -> void:
	if _logger != null and OS.has_method("remove_logger"):
		OS.call("remove_logger", _logger)
		_logger = null
	if _peer != null:
		_peer.disconnect_from_host()


func _restore_override_cfg() -> void:
	var bak_abs := ProjectSettings.globalize_path("res://.godot/mcp/override.cfg.bak")
	var override_abs := ProjectSettings.globalize_path("res://override.cfg")
	if FileAccess.file_exists(bak_abs):
		# Windows MoveFileW fails if destination exists; remove transient file before rename.
		if FileAccess.file_exists(override_abs):
			DirAccess.remove_absolute(override_abs)
		if DirAccess.rename_absolute(bak_abs, override_abs) != OK:
			var raw := FileAccess.get_file_as_bytes(bak_abs)
			var out := FileAccess.open(override_abs, FileAccess.WRITE)
			if out != null:
				out.store_buffer(raw)
				out.close()
				DirAccess.remove_absolute(bak_abs)
		return
	if FileAccess.file_exists(override_abs):
		var content := FileAccess.get_file_as_string(override_abs)
		if TRANSIENT_MARKER_TEXT in content:
			DirAccess.remove_absolute(override_abs)


func _setup_logger() -> void:
	# Dynamic GDScript compilation keeps Godot 4.0-4.4 parse-clean where Logger does not exist.
	if not ClassDB.class_exists("Logger"):
		return
	var src := """extends Logger

var _mutex: Mutex
var _queue: Array

func _init(m: Mutex, q: Array) -> void:
	_mutex = m
	_queue = q

func _is_noise(text: String, fn_name: String) -> bool:
	if fn_name == "get_system_ca_certificates":
		return true
	return (
		"NSXPCSharedListener" in text
		or "IOSurfaceSharedEventAddEventListener" in text
		or "com.apple.hiservices-xpcservice" in text
	)

func _log_error(function: String, file: String, line: int, code: String, rationale: String, _editor_notify: bool, error_type: int, script_backtraces: Array) -> void:
	if _is_noise(code + " " + rationale, function):
		return
	var bt_parts: PackedStringArray = []
	for bt in script_backtraces:
		if bt != null and not bt.is_empty():
			bt_parts.append(bt.format())
	var etype := "error"
	var sev := "error"
	if error_type == 1:
		etype = "warning"
		sev = "warning"
	elif error_type == 2:
		etype = "script"
	elif error_type == 3:
		etype = "shader"
	var msg := rationale if not rationale.is_empty() else code
	var entry := {
		"type": "error",
		"timestamp": int(Time.get_unix_time_from_system() * 1000.0),
		"severity": sev,
		"errorType": etype,
		"message": msg,
		"file": file,
		"line": line,
		"function": function,
		"code": code,
		"rationale": rationale,
		"backtrace": "\\n".join(bt_parts),
	}
	_mutex.lock()
	_queue.append(entry)
	_mutex.unlock()

func _log_message(message: String, error: bool) -> void:
	var clean := message.strip_edges(false, true)
	if clean.is_empty() or _is_noise(clean, ""):
		return
	var entry := {
		"type": "error" if error else "log",
		"timestamp": int(Time.get_unix_time_from_system() * 1000.0),
		"severity": "error" if error else "info",
		"message": clean,
	}
	_mutex.lock()
	_queue.append(entry)
	_mutex.unlock()
"""
	var scr := GDScript.new()
	scr.source_code = src
	if scr.reload() == OK:
		_logger = scr.new(_mutex, _log_queue)
		if _logger != null and OS.has_method("add_logger"):
			OS.call("add_logger", _logger)


func _ready() -> void:
	var port_str := OS.get_environment("GODOT_MCP_PORT")
	if port_str.is_empty():
		return
	var port := int(port_str)
	if port <= 0:
		return

	if OS.get_environment("GODOT_MCP_START_PAUSED") == "1":
		_want_freeze = true

	var cs := get_tree().current_scene
	if cs != null and is_instance_valid(cs) and not cs.is_node_ready():
		await cs.ready

	if _want_freeze:
		_freeze_world()

	var err := _peer.connect_to_host("127.0.0.1", port)
	if err != OK:
		return

	var deadline := Time.get_ticks_msec() + 3000
	while Time.get_ticks_msec() < deadline:
		_peer.poll()
		var st := _peer.get_status()
		if st == StreamPeerTCP.STATUS_CONNECTED:
			_connected = true
			_peer.set_no_delay(true)
			break
		if st == StreamPeerTCP.STATUS_ERROR or st == StreamPeerTCP.STATUS_NONE:
			return
		OS.delay_msec(5)

	if not _connected:
		return

	_drain_logger()
	var cs_after := get_tree().current_scene
	var scene_path := cs_after.scene_file_path if (cs_after != null and is_instance_valid(cs_after)) else ""
	if scene_path.is_empty() and not ("--scene" in OS.get_cmdline_args()):
		scene_path = str(ProjectSettings.get_setting("application/run/main_scene", ""))
	_send_json({
		"type": "hello",
		"godotVersion": str(Engine.get_version_info().get("string", "")),
		"pid": OS.get_process_id(),
		"scene": scene_path,
		"paused": _is_frozen,
	})


func _sync_freeze_if_needed() -> void:
	if not _want_freeze:
		return
	var cs := get_tree().current_scene
	if not _is_frozen or (_frozen_scene != null and not is_instance_valid(_frozen_scene)) or cs != _frozen_scene:
		_freeze_world()


func _physics_process(_delta: float) -> void:
	_sync_freeze_if_needed()


func _process(_delta: float) -> void:
	if not _connected:
		return
	_drain_logger()
	_sync_freeze_if_needed()
	_poll_socket()
	if not _handling_cmd and not _cmd_queue.is_empty():
		_drain_cmd_queue()


func _drain_logger() -> void:
	_mutex.lock()
	if _log_queue.is_empty():
		_mutex.unlock()
		return
	var batch := _log_queue.duplicate()
	_log_queue.clear()
	_mutex.unlock()

	for entry in batch:
		if str(entry.get("severity", "")) == "error":
			_error_seq += 1
		_send_json(entry)


func _send_json(obj: Dictionary) -> void:
	if not _connected:
		return
	_peer.poll()
	if _peer.get_status() != StreamPeerTCP.STATUS_CONNECTED:
		_connected = false
		return
	var bytes := (JSON.stringify(obj) + "\n").to_utf8_buffer()
	var offset := 0
	var total := bytes.size()
	while offset < total:
		var chunk := bytes.slice(offset) if offset > 0 else bytes
		var res := _peer.put_partial_data(chunk)
		var err := int(res[0])
		var sent := int(res[1])
		if err != OK:
			_connected = false
			return
		offset += sent
		if offset < total:
			_peer.poll()
			OS.delay_msec(1)


func _poll_socket() -> void:
	_peer.poll()
	var st := _peer.get_status()
	if st != StreamPeerTCP.STATUS_CONNECTED:
		if st == StreamPeerTCP.STATUS_ERROR or st == StreamPeerTCP.STATUS_NONE:
			_connected = false
		return

	var avail := _peer.get_available_bytes()
	while avail > 0:
		var res := _peer.get_data(avail)
		if int(res[0]) != OK:
			_connected = false
			return
		var chunk: PackedByteArray = res[1]
		_recv_bytes.append_array(chunk)
		avail = _peer.get_available_bytes()

	while true:
		var nl := _recv_bytes.find(10)
		if nl == -1:
			break
		var line_bytes := _recv_bytes.slice(0, nl)
		_recv_bytes = _recv_bytes.slice(nl + 1)
		var line := line_bytes.get_string_from_utf8().strip_edges()
		if line.is_empty():
			continue
		var parsed: Variant = JSON.parse_string(line)
		if typeof(parsed) == TYPE_DICTIONARY and parsed.get("type", "") == "req":
			_cmd_queue.append(parsed)


func _drain_cmd_queue() -> void:
	_handling_cmd = true
	while not _cmd_queue.is_empty():
		var msg: Dictionary = _cmd_queue.pop_front()
		await _dispatch_request(msg)
	_handling_cmd = false


func _send_res(id: String, ok: bool, result: Variant = null, err_msg: String = "") -> void:
	_drain_logger()
	var frame := {"type": "res", "id": id, "ok": ok}
	if ok:
		frame["result"] = result
	else:
		frame["error"] = err_msg
	_send_json(frame)


func _dispatch_request(msg: Dictionary) -> void:
	var id := str(msg.get("id", ""))
	var cmd := str(msg.get("cmd", ""))
	var raw_payload: Variant = msg.get("payload", {})
	var payload: Dictionary = raw_payload if typeof(raw_payload) == TYPE_DICTIONARY else {}

	match cmd:
		"freeze":
			_freeze_world()
			_send_res(id, true, {"paused": _is_frozen})
		"unfreeze":
			_unfreeze_world()
			_send_res(id, true, {"paused": _is_frozen})
		"step":
			var step_out := await _cmd_step(payload)
			if step_out.get("ok", false):
				_send_res(id, true, step_out)
			else:
				_send_res(id, false, null, str(step_out.get("error", "step failed")))
		"screenshot":
			var shot_out := await _cmd_screenshot(payload)
			_send_res(id, true, shot_out)
		"inspect":
			_send_res(id, true, _cmd_inspect(payload))
		"eval":
			var eval_out := await _cmd_eval(payload)
			_send_res(id, true, eval_out)
		"quit":
			_send_res(id, true, {"quitting": true})
			_connected = false
			get_tree().quit(0)
		_:
			_send_res(id, false, null, "Unknown pilot command: " + cmd)


func _freeze_world() -> void:
	var cs := get_tree().current_scene
	if _frozen_scene != null and not is_instance_valid(_frozen_scene):
		_frozen_scene = null
	if cs != null and is_instance_valid(cs):
		if _frozen_scene != cs:
			if _frozen_scene != null and is_instance_valid(_frozen_scene):
				_frozen_scene.process_mode = _saved_scene_process_mode
			_frozen_scene = cs
			_saved_scene_process_mode = cs.process_mode
		cs.process_mode = Node.PROCESS_MODE_DISABLED
	PhysicsServer2D.set_active(false)
	PhysicsServer3D.set_active(false)
	_is_frozen = true
	_want_freeze = true


func _unfreeze_world() -> void:
	_want_freeze = false
	if _frozen_scene != null and is_instance_valid(_frozen_scene):
		_frozen_scene.process_mode = _saved_scene_process_mode
	_frozen_scene = null
	PhysicsServer2D.set_active(true)
	PhysicsServer3D.set_active(true)
	_is_frozen = false


func _map_mouse_button(raw_btn: Variant) -> int:
	match str(raw_btn).to_lower():
		"left", "":
			return MOUSE_BUTTON_LEFT
		"right":
			return MOUSE_BUTTON_RIGHT
		"middle":
			return MOUSE_BUTTON_MIDDLE
		_:
			return MOUSE_BUTTON_LEFT


func _find_control(target: String, require_visible: bool = true) -> Control:
	var root := get_tree().current_scene
	if root == null or not is_instance_valid(root):
		root = get_tree().root

	var by_path := root.get_node_or_null(NodePath(target))
	if by_path is Control and (not require_visible or by_path.is_visible_in_tree()):
		return by_path

	var queue: Array[Node] = [root]
	var text_match: Control = null
	while not queue.is_empty():
		var cur: Node = queue.pop_front()
		if cur == self:
			continue
		if cur is Control:
			var ctrl := cur as Control
			if not require_visible or ctrl.is_visible_in_tree():
				if str(ctrl.name) == target:
					return ctrl
				if text_match == null:
					var txt: Variant = ctrl.get("text")
					if txt != null and str(txt) == target:
						text_match = ctrl
		for ch in cur.get_children():
			queue.append(ch)
	return text_match


func _find_canvas_item(target: String) -> CanvasItem:
	var root := get_tree().current_scene
	if root == null or not is_instance_valid(root):
		root = get_tree().root
	var by_path := root.get_node_or_null(NodePath(target))
	if by_path is CanvasItem:
		return by_path
	var queue: Array[Node] = [root]
	var text_match: CanvasItem = null
	while not queue.is_empty():
		var cur: Node = queue.pop_front()
		if cur == self:
			continue
		if cur is CanvasItem:
			if str(cur.name) == target:
				return cur
			if text_match == null and cur is Control:
				var txt: Variant = cur.get("text")
				if txt != null and str(txt) == target:
					text_match = cur
		for ch in cur.get_children():
			queue.append(ch)
	return text_match


func _input(event: InputEvent) -> void:
	if _dispatching_event != null and event == _dispatching_event:
		_event_reached_viewport = true


func _dispatch_input(ev: InputEvent) -> void:
	_dispatching_event = ev
	_event_reached_viewport = false
	Input.parse_input_event(ev)
	Input.flush_buffered_events()
	var reached := _event_reached_viewport
	_dispatching_event = null
	# Xvfb and unfocused background windows drop DisplayServer key dispatch; push directly to root once.
	if not reached and get_tree() != null and get_tree().root != null:
		get_tree().root.push_input(ev)


func _emit_mouse_motion(pos: Vector2) -> void:
	var ev := InputEventMouseMotion.new()
	ev.position = pos
	ev.global_position = pos
	ev.relative = pos - _last_mouse_pos
	_last_mouse_pos = pos
	_dispatch_input(ev)


func _emit_mouse_button(btn_idx: int, pos: Vector2, pressed: bool) -> void:
	var ev := InputEventMouseButton.new()
	ev.button_index = btn_idx
	ev.pressed = pressed
	ev.position = pos
	ev.global_position = pos
	_dispatch_input(ev)


func _emit_key(code: Key, unicode_val: int, pressed: bool) -> void:
	var ev := InputEventKey.new()
	ev.keycode = code
	ev.physical_keycode = code
	ev.unicode = unicode_val
	ev.pressed = pressed
	_dispatch_input(ev)


func _emit_action(action_name: StringName, pressed: bool) -> void:
	var ev := InputEventAction.new()
	ev.action = action_name
	ev.pressed = pressed
	ev.strength = 1.0 if pressed else 0.0
	_dispatch_input(ev)


func _release_list(items: Array) -> void:
	for item in items:
		var kind := str(item.get("kind", ""))
		match kind:
			"key":
				_emit_key(int(item["code"]) as Key, 0, false)
			"mouse_button":
				var rpos: Vector2 = item["pos"] as Vector2
				_emit_mouse_motion(rpos)
				_emit_mouse_button(int(item["button"]), rpos, false)
			"action":
				_emit_action(StringName(str(item["name"])), false)


func _dispatch_action_spec(act: Dictionary, tap_releases: Array, hold_releases: Array) -> String:
	var kind := str(act.get("type", ""))
	match kind:
		"key":
			var key_str := str(act.get("keycode", ""))
			var code := OS.find_keycode_from_string(key_str)
			if code == KEY_NONE:
				return "Unknown keycode: " + key_str
			var st := str(act.get("state", "tap"))
			if st == "release":
				_emit_key(code, 0, false)
			elif st == "press":
				_emit_key(code, 0, true)
			else:
				_emit_key(code, 0, true)
				tap_releases.append({"kind": "key", "code": code, "hold_ticks": 1})
		"mouse_button":
			var btn := _map_mouse_button(act.get("button", "left"))
			var pos_dict: Dictionary = act.get("position", {})
			var pos := Vector2(float(pos_dict.get("x", 0.0)), float(pos_dict.get("y", 0.0)))
			var st := str(act.get("state", "click"))
			_emit_mouse_motion(pos)
			if st == "release":
				_emit_mouse_button(btn, pos, false)
			elif st == "press":
				_emit_mouse_button(btn, pos, true)
			else:
				_emit_mouse_button(btn, pos, true)
				tap_releases.append({"kind": "mouse_button", "button": btn, "pos": pos, "hold_ticks": 1})
		"mouse_move":
			var pos_dict: Dictionary = act.get("position", {})
			var pos := Vector2(float(pos_dict.get("x", 0.0)), float(pos_dict.get("y", 0.0)))
			_emit_mouse_motion(pos)
		"action":
			var action_name := str(act.get("name", ""))
			if not InputMap.has_action(StringName(action_name)):
				return "Unknown InputMap action: " + action_name
			var st := str(act.get("state", "tap"))
			var sname := StringName(action_name)
			if st == "release":
				_emit_action(sname, false)
			elif st == "press":
				_emit_action(sname, true)
			elif st == "hold":
				_emit_action(sname, true)
				hold_releases.append({"kind": "action", "name": action_name})
			else:
				_emit_action(sname, true)
				tap_releases.append({"kind": "action", "name": action_name, "hold_ticks": 1})
		"text":
			var txt := str(act.get("text", ""))
			for i in range(txt.length()):
				var cp := txt.unicode_at(i)
				_emit_key(KEY_NONE, cp, true)
				_emit_key(KEY_NONE, cp, false)
		"click_control":
			var target := str(act.get("target", ""))
			var ctrl := _find_control(target, true)
			if ctrl == null:
				return "Visible Control not found: " + target
			var canvas_pos: Vector2 = ctrl.get_global_transform_with_canvas() * (ctrl.size * 0.5)
			var screen_pos: Vector2 = get_viewport().get_screen_transform() * canvas_pos
			_emit_mouse_motion(screen_pos)
			_emit_mouse_button(MOUSE_BUTTON_LEFT, screen_pos, true)
			tap_releases.append({"kind": "mouse_button", "button": MOUSE_BUTTON_LEFT, "pos": screen_pos, "hold_ticks": 1})
		_:
			return "Unknown action type: " + kind
	return ""


func _compile_eval_runner(code: String, wrap_expr_fallback: bool = false) -> Dictionary:
	var clean := code.replace("\r\n", "\n")
	if wrap_expr_fallback and not ("\n" in clean) and not ("return " in clean):
		clean = "return (" + clean + ")"
	var lines := clean.split("\n")
	var use_tabs := false
	for line in lines:
		if line.begins_with("\t"):
			use_tabs = true
			break
	var indent := "\t" if use_tabs else "    "
	var body_lines: PackedStringArray = []
	for line in lines:
		if line.strip_edges().is_empty():
			body_lines.append("")
		else:
			body_lines.append(indent + line)
	if body_lines.is_empty():
		body_lines.append(indent + "pass")

	var source := (
		"extends RefCounted\n\nvar _tree: SceneTree\n\nfunc _init(t: SceneTree) -> void:\n"
		+ indent + "_tree = t\n\nfunc get_tree() -> SceneTree:\n"
		+ indent + "return _tree\n\nfunc run(tree: SceneTree):\n"
		+ "\n".join(body_lines)
		+ "\n"
	)
	var scr := GDScript.new()
	scr.source_code = source
	var reload_err := scr.reload()
	if reload_err != OK:
		return {"ok": false, "error": "GDScript compilation failed (error " + str(reload_err) + ")"}
	var runner: Variant = scr.new(get_tree())
	if runner == null:
		return {"ok": false, "error": "Failed to instantiate dynamic GDScript"}
	return {"ok": true, "runner": runner}


func _check_until(until_cfg: Dictionary, until_runner: Variant, base_error_seq: int) -> String:
	# shortcut: until.onNewError requires Godot >= 4.5 Logger, tail stderr in pilot if 4.0-4.4 onNewError is needed.
	if bool(until_cfg.get("onNewError", false)) and _error_seq > base_error_seq:
		return "until_error"
	var ui_target := str(until_cfg.get("uiNodeVisible", ""))
	if not ui_target.is_empty():
		var item := _find_canvas_item(ui_target)
		if item != null and item.is_visible_in_tree():
			return "until_ui_visible"
	if until_runner != null:
		var cond_val: Variant = until_runner.call("run", get_tree())
		if bool(cond_val):
			return "until_expression"
	return ""


func _capture_viewport_image(max_width: int = 0) -> Image:
	var img := get_viewport().get_texture().get_image()
	if max_width > 0 and img.get_width() > max_width:
		var new_h := maxi(1, int(round(float(img.get_height()) * (float(max_width) / float(img.get_width())))))
		img.resize(max_width, new_h, Image.INTERPOLATE_BILINEAR)
	return img


func _build_filmstrip_image(samples: Array) -> Image:
	var count := samples.size()
	var cols := 1 if count <= 1 else (2 if count <= 4 else 3)
	var rows := maxi(1, ceili(float(count) / float(cols)))
	var first: Image = samples[0]
	var src_w := maxi(1, first.get_width())
	var src_h := maxi(1, first.get_height())
	var tile_w := mini(src_w, maxi(240, int(960 / cols)))
	var tile_h := maxi(1, int(round(float(src_h) * (float(tile_w) / float(src_w)))))

	var sheet := Image.create(cols * tile_w, rows * tile_h, false, Image.FORMAT_RGBA8)
	sheet.fill(Color(0.08, 0.08, 0.1, 1.0))

	for idx in range(count):
		var frame_img: Image = (samples[idx] as Image).duplicate()
		if frame_img.get_format() != Image.FORMAT_RGBA8:
			frame_img.convert(Image.FORMAT_RGBA8)
		if frame_img.get_width() != tile_w or frame_img.get_height() != tile_h:
			frame_img.resize(tile_w, tile_h, Image.INTERPOLATE_BILINEAR)
		var col := idx % cols
		var row := int(idx / cols)
		sheet.blit_rect(frame_img, Rect2i(0, 0, tile_w, tile_h), Vector2i(col * tile_w, row * tile_h))
	return sheet


func _step_one_frame(tap_releases: Array, has_until: bool, until_cfg: Dictionary, until_runner: Variant, base_error_seq: int) -> String:
	await get_tree().physics_frame
	if not tap_releases.is_empty():
		var ready: Array = []
		var remaining: Array = []
		for item in tap_releases:
			var left := int(item.get("hold_ticks", 0))
			if left > 0:
				item["hold_ticks"] = left - 1
				remaining.append(item)
			else:
				ready.append(item)
		tap_releases.clear()
		for rem in remaining:
			tap_releases.append(rem)
		if not ready.is_empty():
			_release_list(ready)
	_drain_logger()
	if has_until:
		return _check_until(until_cfg, until_runner, base_error_seq)
	return ""


func _cmd_step(payload: Dictionary) -> Dictionary:
	var actions: Array = payload.get("actions", []) if typeof(payload.get("actions", [])) == TYPE_ARRAY else []
	var has_frames := payload.has("frames") and payload["frames"] != null and int(payload["frames"]) > 0
	var has_duration := payload.has("durationMs") and payload["durationMs"] != null and float(payload["durationMs"]) > 0.0
	var raw_until: Variant = payload.get("until", null)
	var until_cfg: Dictionary = raw_until if typeof(raw_until) == TYPE_DICTIONARY else {}
	var has_until := not until_cfg.is_empty()

	var target_frames := int(payload.get("frames", 0)) if has_frames else 0
	var target_duration_ms := float(payload.get("durationMs", 0.0)) if has_duration else 0.0
	var until_timeout_ms := float(until_cfg.get("timeoutMs", 5000.0)) if has_until else 0.0

	var capture_mode := str(payload.get("capture", "final"))
	var filmstrip_count := clampi(int(payload.get("filmstripFrames", 4)), 1, 9)
	var freeze_after := bool(payload.get("freezeAfter", true))

	var until_runner: Variant = null
	if until_cfg.has("expression") and not str(until_cfg["expression"]).strip_edges().is_empty():
		var compiled := _compile_eval_runner(str(until_cfg["expression"]), true)
		if not compiled.get("ok", false):
			return compiled
		until_runner = compiled["runner"]

	var prev_time_scale := Engine.time_scale
	if payload.has("timeScale") and payload["timeScale"] != null and float(payload["timeScale"]) > 0.0:
		Engine.time_scale = float(payload["timeScale"])

	_drain_logger()
	var base_error_seq := _error_seq

	_unfreeze_world()

	var tap_releases: Array = []
	var hold_releases: Array = []
	var action_segments: Array = [[]]
	for raw_act in actions:
		if typeof(raw_act) != TYPE_DICTIONARY:
			Engine.time_scale = prev_time_scale
			if freeze_after:
				_freeze_world()
			return {"ok": false, "error": "Each action must be an object"}
		var act: Dictionary = raw_act
		if str(act.get("type", "")) == "wait":
			action_segments.append(act)
			action_segments.append([])
		else:
			(action_segments[action_segments.size() - 1] as Array).append(act)

	if not has_frames and not has_duration and not has_until:
		target_frames = 1

	var frames_advanced := 0
	var stopped_by := "completed"
	var start_ms := Time.get_ticks_msec()
	var samples: Array = []

	for seg in action_segments:
		if typeof(seg) == TYPE_ARRAY:
			for act in seg:
				var act_err := _dispatch_action_spec(act, tap_releases, hold_releases)
				if not act_err.is_empty():
					_release_list(tap_releases)
					_release_list(hold_releases)
					Engine.time_scale = prev_time_scale
					if freeze_after:
						_freeze_world()
					return {"ok": false, "error": act_err}
		elif typeof(seg) == TYPE_DICTIONARY:
			var wait_frames := int(seg.get("frames", 0))
			var wait_ms := float(seg.get("durationMs", 0.0))
			if wait_frames > 0:
				for _i in range(wait_frames):
					var trig := await _step_one_frame(tap_releases, has_until, until_cfg, until_runner, base_error_seq)
					frames_advanced += 1
					if not trig.is_empty():
						stopped_by = trig
						break
			elif wait_ms > 0.0:
				var wait_end := Time.get_ticks_msec() + int(wait_ms)
				while Time.get_ticks_msec() < wait_end:
					var trig := await _step_one_frame(tap_releases, has_until, until_cfg, until_runner, base_error_seq)
					frames_advanced += 1
					if not trig.is_empty():
						stopped_by = trig
						break
		if stopped_by != "completed":
			break

	# Ensure any pending tap/click_control press+release gets at least 2 frames if frames was unspecified.
	if stopped_by == "completed" and not tap_releases.is_empty() and not has_frames and not has_duration:
		target_frames = maxi(target_frames, 2)

	if stopped_by == "completed":
		var loop_idx := 0
		while true:
			var done_frames := has_frames and frames_advanced >= target_frames
			var done_default := (not has_frames and not has_duration and not has_until) and frames_advanced >= target_frames
			var elapsed_now := Time.get_ticks_msec() - start_ms
			var done_duration := has_duration and elapsed_now >= int(target_duration_ms)
			if done_frames or done_default or done_duration:
				break
			if has_until and not has_frames and not has_duration and elapsed_now >= int(until_timeout_ms):
				stopped_by = "timeout"
				break
			if has_until and until_cfg.has("timeoutMs") and elapsed_now >= int(until_timeout_ms):
				stopped_by = "timeout"
				break

			var trig := await _step_one_frame(tap_releases, has_until, until_cfg, until_runner, base_error_seq)
			frames_advanced += 1
			loop_idx += 1
			if capture_mode == "filmstrip" and samples.size() < filmstrip_count:
				var should_sample := false
				if samples.is_empty():
					should_sample = true
				elif has_frames and target_frames > 1:
					var next_target_frame := int(round(float(samples.size()) * float(target_frames) / float(filmstrip_count)))
					should_sample = frames_advanced >= next_target_frame
				elif has_duration and filmstrip_count > 1:
					var next_ms := float(samples.size()) * target_duration_ms / float(filmstrip_count - 1)
					should_sample = float(Time.get_ticks_msec() - start_ms) >= next_ms
				else:
					should_sample = (loop_idx % 2 == 0)
				if should_sample:
					await RenderingServer.frame_post_draw
					samples.append(_capture_viewport_image())

			if not trig.is_empty():
				stopped_by = trig
				break

	# Flush the last simulated physics tick's _physics_process/_process before disabling current_scene.
	if frames_advanced > 0 and stopped_by == "completed":
		await get_tree().process_frame

	_release_list(tap_releases)
	_release_list(hold_releases)
	Engine.time_scale = prev_time_scale

	if freeze_after:
		_freeze_world()

	var elapsed_ms := Time.get_ticks_msec() - start_ms
	var out := {
		"ok": true,
		"framesAdvanced": frames_advanced,
		"elapsedMs": elapsed_ms,
		"stoppedBy": stopped_by,
		"paused": _is_frozen,
	}

	if capture_mode == "final":
		await RenderingServer.frame_post_draw
		var img := _capture_viewport_image()
		out["imageBase64"] = Marshalls.raw_to_base64(img.save_png_to_buffer())
		out["width"] = img.get_width()
		out["height"] = img.get_height()
	elif capture_mode == "filmstrip":
		await RenderingServer.frame_post_draw
		var final_img := _capture_viewport_image()
		if samples.size() < filmstrip_count:
			samples.append(final_img)
		elif not samples.is_empty():
			samples[samples.size() - 1] = final_img
		var strip := _build_filmstrip_image(samples)
		out["imageBase64"] = Marshalls.raw_to_base64(strip.save_png_to_buffer())
		out["width"] = strip.get_width()
		out["height"] = strip.get_height()

	_drain_logger()
	return out


func _cmd_screenshot(payload: Dictionary) -> Dictionary:
	await RenderingServer.frame_post_draw
	var max_width := int(payload.get("maxWidth", 0)) if payload.has("maxWidth") and payload["maxWidth"] != null else 0
	var img := _capture_viewport_image(max_width)
	return {
		"base64": Marshalls.raw_to_base64(img.save_png_to_buffer()),
		"width": img.get_width(),
		"height": img.get_height(),
	}


func _rel_path(base: Node, node: Node) -> String:
	if node == base:
		return "."
	if base != null and base.is_ancestor_of(node):
		return str(base.get_path_to(node))
	return str(node.get_path())


func _serialize_node_tree(node: Node, base: Node, depth: int, max_depth: int) -> Dictionary:
	var groups: Array = []
	for g in node.get_groups():
		var gs := str(g)
		if not gs.begins_with("_"):
			groups.append(gs)

	var entry := {
		"name": str(node.name),
		"type": node.get_class(),
		"path": _rel_path(base, node),
		"groups": groups,
		"children": [],
	}
	if node.get_script() is Script:
		entry["script"] = str(node.get_script().resource_path)
	if node is CanvasItem:
		entry["visible"] = (node as CanvasItem).is_visible_in_tree()
	elif node is Node3D:
		entry["visible"] = (node as Node3D).is_visible_in_tree()

	if max_depth < 0 or depth < max_depth:
		var children: Array = []
		for ch in node.get_children():
			if ch == self:
				continue
			children.append(_serialize_node_tree(ch, base, depth + 1, max_depth))
		entry["children"] = children
	return entry


func _collect_controls(node: Node, base: Node, screen_xform: Transform2D, out: Array) -> void:
	if node == self:
		return
	if node is Control:
		var ctrl := node as Control
		if ctrl.is_visible_in_tree():
			var xform := screen_xform * ctrl.get_global_transform_with_canvas()
			var top_left := xform * Vector2.ZERO
			var bot_right := xform * ctrl.size
			var center := xform * (ctrl.size * 0.5)
			var item := {
				"name": str(ctrl.name),
				"type": ctrl.get_class(),
				"path": _rel_path(base, ctrl),
				"visible": true,
				"rect": {
					"x": top_left.x,
					"y": top_left.y,
					"w": bot_right.x - top_left.x,
					"h": bot_right.y - top_left.y,
				},
				"center": {"x": center.x, "y": center.y},
			}
			var txt: Variant = ctrl.get("text")
			if txt != null:
				item["text"] = str(txt)
			var dis: Variant = ctrl.get("disabled")
			if typeof(dis) == TYPE_BOOL:
				item["disabled"] = dis
			out.append(item)
	for ch in node.get_children():
		_collect_controls(ch, base, screen_xform, out)


func _cmd_inspect(payload: Dictionary) -> Dictionary:
	var cs := get_tree().current_scene
	var base: Node = cs if (cs != null and is_instance_valid(cs)) else get_tree().root
	var root_path := str(payload.get("rootPath", ""))
	if not root_path.is_empty() and root_path != ".":
		var resolved := base.get_node_or_null(NodePath(root_path))
		if resolved == null:
			resolved = get_tree().root.get_node_or_null(NodePath(root_path))
		if resolved != null:
			base = resolved

	var max_depth := int(payload.get("maxDepth", 6)) if payload.has("maxDepth") and payload["maxDepth"] != null else 6
	var include_controls := bool(payload.get("includeControls", true))
	var include_perf := bool(payload.get("includePerformance", true))

	var vp_size := get_viewport().get_visible_rect().size
	var win_size := DisplayServer.window_get_size()
	var out := {
		"scene": cs.scene_file_path if (cs != null and is_instance_valid(cs)) else "",
		"paused": _is_frozen,
		"treePaused": get_tree().paused,
		"viewport": {
			"width": vp_size.x,
			"height": vp_size.y,
			"windowWidth": win_size.x,
			"windowHeight": win_size.y,
		},
		"root": _serialize_node_tree(base, base, 0, max_depth),
	}

	if include_controls:
		var controls: Array = []
		_collect_controls(base, base, get_viewport().get_screen_transform(), controls)
		out["controls"] = controls

	if include_perf:
		out["performance"] = {
			"fps": Performance.get_monitor(Performance.TIME_FPS),
			"processTimeSec": Performance.get_monitor(Performance.TIME_PROCESS),
			"physicsTimeSec": Performance.get_monitor(Performance.TIME_PHYSICS_PROCESS),
			"staticMemoryBytes": Performance.get_monitor(Performance.MEMORY_STATIC),
			"objectCount": Performance.get_monitor(Performance.OBJECT_COUNT),
			"nodeCount": Performance.get_monitor(Performance.OBJECT_NODE_COUNT),
			"drawCalls": Performance.get_monitor(Performance.RENDER_TOTAL_DRAW_CALLS_IN_FRAME),
		}
	return out


func _to_json_safe(val: Variant) -> Variant:
	match typeof(val):
		TYPE_NIL, TYPE_BOOL, TYPE_INT, TYPE_STRING:
			return val
		TYPE_FLOAT:
			var f := float(val)
			return null if (is_nan(f) or is_inf(f)) else f
		TYPE_STRING_NAME, TYPE_NODE_PATH:
			return str(val)
		TYPE_VECTOR2:
			var v: Vector2 = val
			return {"x": v.x, "y": v.y}
		TYPE_VECTOR2I:
			var v: Vector2i = val
			return {"x": v.x, "y": v.y}
		TYPE_VECTOR3:
			var v: Vector3 = val
			return {"x": v.x, "y": v.y, "z": v.z}
		TYPE_VECTOR3I:
			var v: Vector3i = val
			return {"x": v.x, "y": v.y, "z": v.z}
		TYPE_RECT2:
			var r: Rect2 = val
			return {"x": r.position.x, "y": r.position.y, "w": r.size.x, "h": r.size.y}
		TYPE_COLOR:
			return "#" + (val as Color).to_html(true)
		TYPE_ARRAY, TYPE_PACKED_BYTE_ARRAY, TYPE_PACKED_INT32_ARRAY, TYPE_PACKED_FLOAT32_ARRAY, TYPE_PACKED_STRING_ARRAY, TYPE_PACKED_VECTOR2_ARRAY, TYPE_PACKED_VECTOR3_ARRAY:
			var arr: Array = []
			for item in val:
				arr.append(_to_json_safe(item))
			return arr
		TYPE_DICTIONARY:
			var dict: Dictionary = {}
			for k in val.keys():
				dict[str(k)] = _to_json_safe(val[k])
			return dict
		TYPE_OBJECT:
			if val == null:
				return null
			if val is Node:
				return {"name": str((val as Node).name), "type": val.get_class(), "path": str((val as Node).get_path())}
			if val is Resource:
				var res := val as Resource
				return res.resource_path if not res.resource_path.is_empty() else res.get_class()
			return str(val)
		_:
			return str(val)


func _cmd_eval(payload: Dictionary) -> Dictionary:
	var code := str(payload.get("code", ""))
	var compiled := _compile_eval_runner(code, false)
	if not compiled.get("ok", false):
		_drain_logger()
		return {"ok": false, "result": null, "error": str(compiled.get("error", "Compilation failed"))}
	var runner: Variant = compiled["runner"]
	var result: Variant = await runner.call("run", get_tree())
	_drain_logger()
	return {
		"ok": true,
		"result": _to_json_safe(result),
	}
