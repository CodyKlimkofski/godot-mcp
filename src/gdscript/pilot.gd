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
	if OS.get_environment("GODOT_MCP_DISABLE_LOGGER") == "1":
		return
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
		"hasLogger": _logger != null,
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
		if typeof(parsed) == TYPE_DICTIONARY:
			var d: Dictionary = parsed
			var mtype := str(d.get("type", ""))
			if mtype == "req":
				_cmd_queue.append(d)
			elif mtype == "event" and str(d.get("event", "")) == "stderr_error":
				var ev_payload: Variant = d.get("payload", {})
				var cnt := 1
				if typeof(ev_payload) == TYPE_DICTIONARY:
					cnt = maxi(1, int((ev_payload as Dictionary).get("count", 1)))
				_error_seq += cnt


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
			if shot_out.has("error"):
				_send_res(id, false, null, str(shot_out["error"]))
			else:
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
	if _dispatching_event == null:
		return
	if event == _dispatching_event:
		_event_reached_viewport = true
	elif _dispatching_event is InputEventMouse and event.get_class() == _dispatching_event.get_class():
		# Godot clones/transforms InputEventMouse instances inside parse_input_event(); match synchronously by class.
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


func _mouse_button_to_mask(btn_idx: int) -> int:
	match btn_idx:
		MOUSE_BUTTON_LEFT:
			return MOUSE_BUTTON_MASK_LEFT
		MOUSE_BUTTON_RIGHT:
			return MOUSE_BUTTON_MASK_RIGHT
		MOUSE_BUTTON_MIDDLE:
			return MOUSE_BUTTON_MASK_MIDDLE
		_:
			return 0


func _emit_mouse_motion(pos: Vector2, button_mask: int = 0) -> void:
	var ev := InputEventMouseMotion.new()
	ev.position = pos
	ev.global_position = pos
	ev.relative = pos - _last_mouse_pos
	if button_mask != 0:
		ev.button_mask = button_mask as MouseButtonMask
	_last_mouse_pos = pos
	_dispatch_input(ev)


func _emit_mouse_button(btn_idx: int, pos: Vector2, pressed: bool) -> void:
	var ev := InputEventMouseButton.new()
	ev.button_index = btn_idx as MouseButton
	ev.pressed = pressed
	ev.position = pos
	ev.global_position = pos
	_dispatch_input(ev)


func _emit_mouse_wheel(direction: String, pos: Vector2, steps: int, factor: float) -> String:
	var btn_idx := MOUSE_BUTTON_NONE
	match direction.to_lower():
		"up":
			btn_idx = MOUSE_BUTTON_WHEEL_UP
		"down":
			btn_idx = MOUSE_BUTTON_WHEEL_DOWN
		"left":
			btn_idx = MOUSE_BUTTON_WHEEL_LEFT
		"right":
			btn_idx = MOUSE_BUTTON_WHEEL_RIGHT
		_:
			return "Unknown scroll direction: " + direction
	_emit_mouse_motion(pos)
	var count := clampi(steps, 1, 50)
	var eff_factor := factor if factor > 0.0 else 1.0
	for _i in range(count):
		var down := InputEventMouseButton.new()
		down.button_index = btn_idx as MouseButton
		down.factor = eff_factor
		down.position = pos
		down.global_position = pos
		down.pressed = true
		_dispatch_input(down)
		var up := InputEventMouseButton.new()
		up.button_index = btn_idx as MouseButton
		up.factor = eff_factor
		up.position = pos
		up.global_position = pos
		up.pressed = false
		_dispatch_input(up)
	return ""


func _map_joy_button(raw_btn: Variant) -> int:
	if typeof(raw_btn) == TYPE_INT or typeof(raw_btn) == TYPE_FLOAT:
		var n := int(raw_btn)
		if n >= 0 and n < JOY_BUTTON_MAX:
			return n
		return -1
	match str(raw_btn).strip_edges().to_lower():
		"a":
			return JOY_BUTTON_A
		"b":
			return JOY_BUTTON_B
		"x":
			return JOY_BUTTON_X
		"y":
			return JOY_BUTTON_Y
		"back":
			return JOY_BUTTON_BACK
		"guide":
			return JOY_BUTTON_GUIDE
		"start":
			return JOY_BUTTON_START
		"left_stick":
			return JOY_BUTTON_LEFT_STICK
		"right_stick":
			return JOY_BUTTON_RIGHT_STICK
		"left_shoulder":
			return JOY_BUTTON_LEFT_SHOULDER
		"right_shoulder":
			return JOY_BUTTON_RIGHT_SHOULDER
		"dpad_up":
			return JOY_BUTTON_DPAD_UP
		"dpad_down":
			return JOY_BUTTON_DPAD_DOWN
		"dpad_left":
			return JOY_BUTTON_DPAD_LEFT
		"dpad_right":
			return JOY_BUTTON_DPAD_RIGHT
		"misc1":
			return JOY_BUTTON_MISC1
		"paddle1":
			return JOY_BUTTON_PADDLE1
		"paddle2":
			return JOY_BUTTON_PADDLE2
		"paddle3":
			return JOY_BUTTON_PADDLE3
		"paddle4":
			return JOY_BUTTON_PADDLE4
		"touchpad":
			return JOY_BUTTON_TOUCHPAD
		_:
			return -1


func _map_joy_axis(raw_axis: Variant) -> int:
	if typeof(raw_axis) == TYPE_INT or typeof(raw_axis) == TYPE_FLOAT:
		var n := int(raw_axis)
		if n >= 0 and n < JOY_AXIS_MAX:
			return n
		return -1
	match str(raw_axis).strip_edges().to_lower():
		"left_x":
			return JOY_AXIS_LEFT_X
		"left_y":
			return JOY_AXIS_LEFT_Y
		"right_x":
			return JOY_AXIS_RIGHT_X
		"right_y":
			return JOY_AXIS_RIGHT_Y
		"trigger_left":
			return JOY_AXIS_TRIGGER_LEFT
		"trigger_right":
			return JOY_AXIS_TRIGGER_RIGHT
		_:
			return -1


func _emit_joypad_button(btn_idx: int, device: int, pressed: bool) -> void:
	var ev := InputEventJoypadButton.new()
	ev.device = device
	ev.button_index = btn_idx as JoyButton
	ev.pressed = pressed
	ev.pressure = 1.0 if pressed else 0.0
	_dispatch_input(ev)


func _emit_joypad_axis(axis_idx: int, device: int, val: float) -> void:
	var ev := InputEventJoypadMotion.new()
	ev.device = device
	ev.axis = axis_idx as JoyAxis
	ev.axis_value = val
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
			"joypad_button":
				_emit_joypad_button(int(item["button"]), int(item.get("device", 0)), false)
			"joypad_axis":
				_emit_joypad_axis(int(item["axis"]), int(item.get("device", 0)), 0.0)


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
		"scroll":
			var pos_dict: Dictionary = act.get("position", {})
			var pos := Vector2(float(pos_dict.get("x", 0.0)), float(pos_dict.get("y", 0.0)))
			var dir := str(act.get("direction", "down"))
			var steps := int(act.get("steps", 1))
			var factor := float(act.get("factor", 1.0))
			return _emit_mouse_wheel(dir, pos, steps, factor)
		"joypad_button":
			var btn_idx := _map_joy_button(act.get("button", -1))
			if btn_idx < 0:
				return "Unknown joypad button: " + str(act.get("button", ""))
			var dev := int(act.get("device", 0))
			var st := str(act.get("state", "tap"))
			if st == "release":
				_emit_joypad_button(btn_idx, dev, false)
			elif st == "press":
				_emit_joypad_button(btn_idx, dev, true)
			elif st == "hold":
				_emit_joypad_button(btn_idx, dev, true)
				hold_releases.append({"kind": "joypad_button", "button": btn_idx, "device": dev})
			else:
				_emit_joypad_button(btn_idx, dev, true)
				tap_releases.append({"kind": "joypad_button", "button": btn_idx, "device": dev, "hold_ticks": 1})
		"joypad_axis":
			var axis_idx := _map_joy_axis(act.get("axis", -1))
			if axis_idx < 0:
				return "Unknown joypad axis: " + str(act.get("axis", ""))
			var dev := int(act.get("device", 0))
			var val := clampf(float(act.get("value", 0.0)), -1.0, 1.0)
			_emit_joypad_axis(axis_idx, dev, val)
			if bool(act.get("hold", false)):
				hold_releases.append({"kind": "joypad_axis", "axis": axis_idx, "device": dev})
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
	var vp := get_viewport()
	if vp == null:
		return null
	var tex := vp.get_texture()
	if tex == null:
		return null
	var img := tex.get_image()
	if img == null:
		return null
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
	_poll_socket()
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
		var act_type := str(act.get("type", ""))
		if act_type == "wait" or act_type == "drag":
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
			var seg_type := str(seg.get("type", ""))
			if seg_type == "drag":
				var from_d: Variant = seg.get("from", null)
				var to_d: Variant = seg.get("to", null)
				if typeof(from_d) != TYPE_DICTIONARY or typeof(to_d) != TYPE_DICTIONARY:
					_release_list(tap_releases)
					_release_list(hold_releases)
					Engine.time_scale = prev_time_scale
					if freeze_after:
						_freeze_world()
					return {"ok": false, "error": "drag requires 'from' and 'to' point objects"}
				var fd: Dictionary = from_d
				var td: Dictionary = to_d
				var from_pos := Vector2(float(fd.get("x", 0.0)), float(fd.get("y", 0.0)))
				var to_pos := Vector2(float(td.get("x", 0.0)), float(td.get("y", 0.0)))
				var drag_btn := _map_mouse_button(seg.get("button", "left"))
				var drag_mask := _mouse_button_to_mask(drag_btn)
				var drag_steps := clampi(int(seg.get("steps", 6)), 1, 60)
				_emit_mouse_motion(from_pos)
				_emit_mouse_button(drag_btn, from_pos, true)
				for i in range(1, drag_steps + 1):
					var p := from_pos.lerp(to_pos, float(i) / float(drag_steps))
					_emit_mouse_motion(p, drag_mask)
					var trig := await _step_one_frame(tap_releases, has_until, until_cfg, until_runner, base_error_seq)
					frames_advanced += 1
					if not trig.is_empty():
						stopped_by = trig
						break
				# Always release the dragged mouse button even if an until trigger fired mid-drag.
				_emit_mouse_motion(to_pos, drag_mask)
				_emit_mouse_button(drag_btn, to_pos, false)
			else:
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
					var sample_img := _capture_viewport_image()
					if sample_img != null:
						samples.append(sample_img)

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
		if img == null:
			_drain_logger()
			return {"ok": false, "error": "Viewport texture unavailable (cannot capture PNG in --headless mode; pass capture='none' or run under xvfb-run)"}
		out["imageBase64"] = Marshalls.raw_to_base64(img.save_png_to_buffer())
		out["width"] = img.get_width()
		out["height"] = img.get_height()
	elif capture_mode == "filmstrip":
		await RenderingServer.frame_post_draw
		var final_img := _capture_viewport_image()
		if final_img == null:
			_drain_logger()
			return {"ok": false, "error": "Viewport texture unavailable (cannot capture filmstrip in --headless mode; pass capture='none' or run under xvfb-run)"}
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
	if img == null:
		return {"error": "Viewport texture unavailable (cannot capture PNG in --headless mode; run under xvfb-run or with a display)"}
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


func _vec2_from_dict(raw: Variant) -> Vector2:
	if typeof(raw) == TYPE_DICTIONARY:
		var d: Dictionary = raw
		return Vector2(float(d.get("x", 0.0)), float(d.get("y", 0.0)))
	return Vector2.ZERO


func _vec3_from_dict(raw: Variant) -> Vector3:
	if typeof(raw) == TYPE_DICTIONARY:
		var d: Dictionary = raw
		return Vector3(float(d.get("x", 0.0)), float(d.get("y", 0.0)), float(d.get("z", 0.0)))
	return Vector3.ZERO


func _transform_aabb(xform: Transform3D, box: AABB) -> AABB:
	var p := box.position
	var s := box.size
	var corners := [
		xform * p,
		xform * (p + Vector3(s.x, 0.0, 0.0)),
		xform * (p + Vector3(0.0, s.y, 0.0)),
		xform * (p + Vector3(0.0, 0.0, s.z)),
		xform * (p + Vector3(s.x, s.y, 0.0)),
		xform * (p + Vector3(s.x, 0.0, s.z)),
		xform * (p + Vector3(0.0, s.y, s.z)),
		xform * (p + s),
	]
	var min_v: Vector3 = corners[0]
	var max_v: Vector3 = corners[0]
	for i in range(1, corners.size()):
		var c: Vector3 = corners[i]
		min_v = Vector3(minf(min_v.x, c.x), minf(min_v.y, c.y), minf(min_v.z, c.z))
		max_v = Vector3(maxf(max_v.x, c.x), maxf(max_v.y, c.y), maxf(max_v.z, c.z))
	return AABB(min_v, max_v - min_v)


func _rect_from_points(points: Array) -> Rect2:
	var first: Vector2 = points[0]
	var min_x := first.x
	var max_x := first.x
	var min_y := first.y
	var max_y := first.y
	for i in range(1, points.size()):
		var p: Vector2 = points[i]
		min_x = minf(min_x, p.x)
		max_x = maxf(max_x, p.x)
		min_y = minf(min_y, p.y)
		max_y = maxf(max_y, p.y)
	return Rect2(min_x, min_y, max_x - min_x, max_y - min_y)


func _collect_spatial(node: Node, base: Node, screen_xform: Transform2D, screen_rect: Rect2, cam3d: Camera3D, out: Array) -> void:
	if node == self:
		return
	if node is Node3D and not (node is Control):
		var n3 := node as Node3D
		var local_box := AABB(Vector3.ZERO, Vector3.ZERO)
		var has_box := false
		if n3 is VisualInstance3D:
			local_box = (n3 as VisualInstance3D).get_aabb()
			has_box = true
		elif n3 is CollisionShape3D:
			var col_sh := (n3 as CollisionShape3D).shape
			if col_sh != null:
				var dbg := col_sh.get_debug_mesh()
				if dbg != null:
					local_box = dbg.get_aabb()
					has_box = true
		var world_box := _transform_aabb(n3.global_transform, local_box) if has_box else AABB(n3.global_position, Vector3.ZERO)
		var in_frustum := false
		var proj_rect: Variant = null
		var proj_center: Variant = null
		if cam3d != null:
			var center_3d := world_box.position + world_box.size * 0.5
			var sample_pts: Array = [center_3d]
			if world_box.size != Vector3.ZERO:
				var bp := world_box.position
				var bs := world_box.size
				sample_pts.append(bp)
				sample_pts.append(bp + Vector3(bs.x, 0.0, 0.0))
				sample_pts.append(bp + Vector3(0.0, bs.y, 0.0))
				sample_pts.append(bp + Vector3(0.0, 0.0, bs.z))
				sample_pts.append(bp + Vector3(bs.x, bs.y, 0.0))
				sample_pts.append(bp + Vector3(bs.x, 0.0, bs.z))
				sample_pts.append(bp + Vector3(0.0, bs.y, bs.z))
				sample_pts.append(bp + bs)
			var screen_pts: Array = []
			for pt in sample_pts:
				var v3: Vector3 = pt
				if cam3d.is_position_in_frustum(v3):
					in_frustum = true
				if not cam3d.is_position_behind(v3):
					screen_pts.append(screen_xform * cam3d.unproject_position(v3))
			if not screen_pts.is_empty():
				var sr := _rect_from_points(screen_pts)
				if sr.intersects(screen_rect, true):
					in_frustum = true
				proj_rect = {"x": sr.position.x, "y": sr.position.y, "w": sr.size.x, "h": sr.size.y}
				var sc := sr.position + sr.size * 0.5
				proj_center = {"x": sc.x, "y": sc.y}
		var gp := n3.global_position
		var entry := {
			"name": str(n3.name),
			"type": n3.get_class(),
			"path": _rel_path(base, n3),
			"dimension": "3d",
			"visible": n3.is_visible_in_tree(),
			"inCameraFrustum": in_frustum,
			"position": {"x": gp.x, "y": gp.y, "z": gp.z},
		}
		if world_box.size != Vector3.ZERO:
			entry["worldBounds"] = {
				"min": {"x": world_box.position.x, "y": world_box.position.y, "z": world_box.position.z},
				"max": {"x": world_box.end.x, "y": world_box.end.y, "z": world_box.end.z},
			}
		if proj_rect != null:
			entry["screenRect"] = proj_rect
		if proj_center != null:
			entry["screenCenter"] = proj_center
		out.append(entry)
	elif node is Node2D and not (node is Control):
		var n2 := node as Node2D
		var local_rect := Rect2(Vector2.ZERO, Vector2.ZERO)
		if n2 is Sprite2D:
			local_rect = (n2 as Sprite2D).get_rect()
		elif n2 is CollisionShape2D:
			var s2 := (n2 as CollisionShape2D).shape
			if s2 != null:
				local_rect = s2.get_rect()
		var xform2 := screen_xform * n2.get_global_transform_with_canvas()
		var c0 := xform2 * local_rect.position
		var c1 := xform2 * (local_rect.position + Vector2(local_rect.size.x, 0.0))
		var c2 := xform2 * (local_rect.position + Vector2(0.0, local_rect.size.y))
		var c3 := xform2 * local_rect.end
		var sr2 := _rect_from_points([c0, c1, c2, c3])
		var sc2 := sr2.position + sr2.size * 0.5
		var gp2 := n2.global_position
		var in_view := sr2.intersects(screen_rect, true) or screen_rect.has_point(sc2)
		out.append({
			"name": str(n2.name),
			"type": n2.get_class(),
			"path": _rel_path(base, n2),
			"dimension": "2d",
			"visible": n2.is_visible_in_tree(),
			"inCameraFrustum": in_view,
			"position": {"x": gp2.x, "y": gp2.y},
			"screenRect": {"x": sr2.position.x, "y": sr2.position.y, "w": sr2.size.x, "h": sr2.size.y},
			"screenCenter": {"x": sc2.x, "y": sc2.y},
		})
	for ch in node.get_children():
		_collect_spatial(ch, base, screen_xform, screen_rect, cam3d, out)


func _collider_summary(collider: Variant, base: Node) -> Dictionary:
	if collider == null or not (collider is Node):
		return {"name": str(collider), "type": "Object", "path": ""}
	var cn := collider as Node
	return {"name": str(cn.name), "type": cn.get_class(), "path": _rel_path(base, cn)}


func _run_raycasts(queries: Array, base: Node) -> Array:
	var results: Array = []
	var count := mini(queries.size(), 16)
	var vp := get_viewport()
	for i in range(count):
		if typeof(queries[i]) != TYPE_DICTIONARY:
			results.append({"hit": false, "error": "Raycast query must be an object"})
			continue
		var q: Dictionary = queries[i]
		var dim := str(q.get("dimension", "3d")).to_lower()
		var excl: Array[RID] = []
		if q.has("excludePaths") and typeof(q["excludePaths"]) == TYPE_ARRAY:
			for ep in (q["excludePaths"] as Array):
				var en := base.get_node_or_null(NodePath(str(ep)))
				if en == null:
					en = get_tree().root.get_node_or_null(NodePath(str(ep)))
				if en is CollisionObject3D:
					excl.append((en as CollisionObject3D).get_rid())
				elif en is CollisionObject2D:
					excl.append((en as CollisionObject2D).get_rid())
		if dim == "2d":
			if vp == null or vp.world_2d == null:
				results.append({"hit": false, "error": "No 2D world available"})
				continue
			var qp2 := PhysicsRayQueryParameters2D.create(_vec2_from_dict(q.get("from", {})), _vec2_from_dict(q.get("to", {})))
			if q.has("collisionMask") and q["collisionMask"] != null:
				qp2.collision_mask = int(q["collisionMask"])
			if q.has("collideWithAreas") and q["collideWithAreas"] != null:
				qp2.collide_with_areas = bool(q["collideWithAreas"])
			if q.has("collideWithBodies") and q["collideWithBodies"] != null:
				qp2.collide_with_bodies = bool(q["collideWithBodies"])
			if not excl.is_empty():
				qp2.exclude = excl
			var hit2 := vp.world_2d.direct_space_state.intersect_ray(qp2)
			if hit2.is_empty():
				results.append({"hit": false})
			else:
				var hp2: Vector2 = hit2.get("position", Vector2.ZERO)
				var hn2: Vector2 = hit2.get("normal", Vector2.ZERO)
				results.append({
					"hit": true,
					"position": {"x": hp2.x, "y": hp2.y},
					"normal": {"x": hn2.x, "y": hn2.y},
					"collider": _collider_summary(hit2.get("collider"), base),
				})
		else:
			if vp == null or vp.world_3d == null:
				results.append({"hit": false, "error": "No 3D world available"})
				continue
			var qp3 := PhysicsRayQueryParameters3D.create(_vec3_from_dict(q.get("from", {})), _vec3_from_dict(q.get("to", {})))
			if q.has("collisionMask") and q["collisionMask"] != null:
				qp3.collision_mask = int(q["collisionMask"])
			if q.has("collideWithAreas") and q["collideWithAreas"] != null:
				qp3.collide_with_areas = bool(q["collideWithAreas"])
			if q.has("collideWithBodies") and q["collideWithBodies"] != null:
				qp3.collide_with_bodies = bool(q["collideWithBodies"])
			if not excl.is_empty():
				qp3.exclude = excl
			var hit3 := vp.world_3d.direct_space_state.intersect_ray(qp3)
			if hit3.is_empty():
				results.append({"hit": false})
			else:
				var hp3: Vector3 = hit3.get("position", Vector3.ZERO)
				var hn3: Vector3 = hit3.get("normal", Vector3.ZERO)
				results.append({
					"hit": true,
					"position": {"x": hp3.x, "y": hp3.y, "z": hp3.z},
					"normal": {"x": hn3.x, "y": hn3.y, "z": hn3.z},
					"collider": _collider_summary(hit3.get("collider"), base),
				})
	return results


func _run_overlaps(queries: Array, base: Node) -> Array:
	var results: Array = []
	var count := mini(queries.size(), 16)
	var vp := get_viewport()
	for i in range(count):
		if typeof(queries[i]) != TYPE_DICTIONARY:
			results.append({"count": 0, "hits": [], "error": "Overlap query must be an object"})
			continue
		var q: Dictionary = queries[i]
		var dim := str(q.get("dimension", "3d")).to_lower()
		var radius := float(q.get("radius", 0.0)) if q.has("radius") and q["radius"] != null else 0.0
		var max_res := clampi(int(q.get("maxResults", 16)), 1, 64)
		var raw_hits: Array = []
		if dim == "2d":
			if vp == null or vp.world_2d == null:
				results.append({"count": 0, "hits": [], "error": "No 2D world available"})
				continue
			var pos2 := _vec2_from_dict(q.get("position", {}))
			if radius > 0.0:
				var sq2 := PhysicsShapeQueryParameters2D.new()
				var circ := CircleShape2D.new()
				circ.radius = radius
				sq2.shape = circ
				sq2.transform = Transform2D(0.0, pos2)
				if q.has("collisionMask") and q["collisionMask"] != null:
					sq2.collision_mask = int(q["collisionMask"])
				if q.has("collideWithAreas") and q["collideWithAreas"] != null:
					sq2.collide_with_areas = bool(q["collideWithAreas"])
				if q.has("collideWithBodies") and q["collideWithBodies"] != null:
					sq2.collide_with_bodies = bool(q["collideWithBodies"])
				raw_hits = vp.world_2d.direct_space_state.intersect_shape(sq2, max_res)
			else:
				var pq2 := PhysicsPointQueryParameters2D.new()
				pq2.position = pos2
				if q.has("collisionMask") and q["collisionMask"] != null:
					pq2.collision_mask = int(q["collisionMask"])
				if q.has("collideWithAreas") and q["collideWithAreas"] != null:
					pq2.collide_with_areas = bool(q["collideWithAreas"])
				if q.has("collideWithBodies") and q["collideWithBodies"] != null:
					pq2.collide_with_bodies = bool(q["collideWithBodies"])
				raw_hits = vp.world_2d.direct_space_state.intersect_point(pq2, max_res)
		else:
			if vp == null or vp.world_3d == null:
				results.append({"count": 0, "hits": [], "error": "No 3D world available"})
				continue
			var pos3 := _vec3_from_dict(q.get("position", {}))
			if radius > 0.0:
				var sq3 := PhysicsShapeQueryParameters3D.new()
				var sph := SphereShape3D.new()
				sph.radius = radius
				sq3.shape = sph
				sq3.transform = Transform3D(Basis.IDENTITY, pos3)
				if q.has("collisionMask") and q["collisionMask"] != null:
					sq3.collision_mask = int(q["collisionMask"])
				if q.has("collideWithAreas") and q["collideWithAreas"] != null:
					sq3.collide_with_areas = bool(q["collideWithAreas"])
				if q.has("collideWithBodies") and q["collideWithBodies"] != null:
					sq3.collide_with_bodies = bool(q["collideWithBodies"])
				raw_hits = vp.world_3d.direct_space_state.intersect_shape(sq3, max_res)
			else:
				var pq3 := PhysicsPointQueryParameters3D.new()
				pq3.position = pos3
				if q.has("collisionMask") and q["collisionMask"] != null:
					pq3.collision_mask = int(q["collisionMask"])
				if q.has("collideWithAreas") and q["collideWithAreas"] != null:
					pq3.collide_with_areas = bool(q["collideWithAreas"])
				if q.has("collideWithBodies") and q["collideWithBodies"] != null:
					pq3.collide_with_bodies = bool(q["collideWithBodies"])
				raw_hits = vp.world_3d.direct_space_state.intersect_point(pq3, max_res)
		var hits_out: Array = []
		for h in raw_hits:
			var hd: Dictionary = h
			var entry := {"collider": _collider_summary(hd.get("collider"), base)}
			if hd.has("shape"):
				entry["shape"] = int(hd["shape"])
			hits_out.append(entry)
		results.append({"count": hits_out.size(), "hits": hits_out})
	return results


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

	if bool(payload.get("includeSpatial", false)):
		var spatial: Array = []
		var vp := get_viewport()
		var sx := vp.get_screen_transform()
		var srect := Rect2(Vector2.ZERO, Vector2(win_size))
		if srect.size == Vector2.ZERO:
			srect = vp.get_visible_rect()
		_collect_spatial(base, base, sx, srect, vp.get_camera_3d(), spatial)
		out["spatial"] = spatial

	if payload.has("raycasts") or payload.has("overlaps"):
		# PROCESS_MODE_DISABLED detaches CollisionObject2D/3D bodies from their physics space;
		# synchronously restoring process_mode while PhysicsServer2D/3D stay inactive re-attaches
		# bodies for direct_space_state queries without advancing ticks or running scripts.
		var restore_disabled := _is_frozen and _frozen_scene != null and is_instance_valid(_frozen_scene)
		if restore_disabled:
			_frozen_scene.process_mode = _saved_scene_process_mode
		if payload.has("raycasts") and typeof(payload["raycasts"]) == TYPE_ARRAY:
			out["raycastResults"] = _run_raycasts(payload["raycasts"] as Array, base)
		if payload.has("overlaps") and typeof(payload["overlaps"]) == TYPE_ARRAY:
			out["overlapResults"] = _run_overlaps(payload["overlaps"] as Array, base)
		if restore_disabled and is_instance_valid(_frozen_scene):
			_frozen_scene.process_mode = Node.PROCESS_MODE_DISABLED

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
