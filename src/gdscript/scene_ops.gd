extends SceneTree


func _init() -> void:
	var req_path := OS.get_environment("GODOT_MCP_REQ_FILE")
	var res_path := OS.get_environment("GODOT_MCP_RES_FILE")
	if req_path.is_empty() or res_path.is_empty():
		push_error("GODOT_MCP_REQ_FILE and GODOT_MCP_RES_FILE must be set")
		quit(1)
		return

	var raw := FileAccess.get_file_as_string(req_path)
	if raw.is_empty() and FileAccess.get_open_error() != OK:
		_write_res(res_path, {"ok": false, "error": "Failed to read request file: " + req_path})
		quit(1)
		return

	var parsed: Variant = JSON.parse_string(raw)
	if typeof(parsed) != TYPE_DICTIONARY:
		_write_res(res_path, {"ok": false, "error": "Invalid JSON request payload"})
		quit(1)
		return

	var req: Dictionary = parsed
	var op := str(req.get("op", ""))
	var out: Dictionary
	match op:
		"diagnostics":
			out = _op_diagnostics(req)
		"resolve_uids":
			out = _op_resolve_uids(req)
		_:
			out = {"ok": false, "error": "Unknown op: " + op}

	_write_res(res_path, out)
	quit(0 if out.get("ok", false) else 1)


func _write_res(res_path: String, payload: Dictionary) -> void:
	var f := FileAccess.open(res_path, FileAccess.WRITE)
	if f == null:
		push_error("Failed to open response file for writing: " + res_path)
		return
	f.store_string(JSON.stringify(payload))
	f.close()


func _op_diagnostics(req: Dictionary) -> Dictionary:
	var raw_paths: Variant = req.get("paths", [])
	var paths: Array = raw_paths if typeof(raw_paths) == TYPE_ARRAY else []
	var failed_paths: Array[String] = []
	var checked := 0

	for item in paths:
		var res_path := str(item)
		if res_path.is_empty():
			continue
		checked += 1
		var loaded := ResourceLoader.load(res_path, "", ResourceLoader.CACHE_MODE_IGNORE)
		if loaded == null:
			failed_paths.append(res_path)

	return {
		"ok": true,
		"checkedFiles": checked,
		"failedPaths": failed_paths,
	}


func _op_resolve_uids(req: Dictionary) -> Dictionary:
	var raw_uids: Variant = req.get("uids", [])
	var uids: Array = raw_uids if typeof(raw_uids) == TYPE_ARRAY else []
	var resolved: Dictionary = {}

	for item in uids:
		var uid_str := str(item)
		if not uid_str.begins_with("uid://"):
			continue
		var uid_id := ResourceUID.text_to_id(uid_str)
		if uid_id != ResourceUID.INVALID_ID and ResourceUID.has_id(uid_id):
			resolved[uid_str] = ResourceUID.get_id_path(uid_id)

	return {
		"ok": true,
		"resolved": resolved,
	}
