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
		"inspect_scene":
			out = _op_inspect_scene(req)
		"patch_scene":
			out = _op_patch_scene(req)
		"patch_project_settings":
			out = _op_patch_project_settings(req)
		"run_headless_script":
			out = _op_run_headless_script(req)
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


func _normalize_res_path(raw_path: String) -> String:
	var p := raw_path.strip_edges().replace("\\", "/")
	if p.is_empty():
		return ""
	if p.begins_with("res://"):
		var rel := p.substr(6)
		while rel.begins_with("/"):
			rel = rel.substr(1)
		if rel.is_empty() or ".." in rel.split("/"):
			return ""
		return "res://" + rel
	if "://" in p or p.begins_with("/"):
		return ""
	if ".." in p.split("/"):
		return ""
	return "res://" + p


func _clean_node_path(raw_path: String) -> String:
	if raw_path.is_empty() or raw_path == ".":
		return "."
	if raw_path.begins_with("./"):
		var stripped := raw_path.substr(2)
		return "." if stripped.is_empty() else stripped
	return raw_path


func _resolve_node(scene_root: Node, raw_path: String) -> Node:
	if scene_root == null:
		return null
	var p := _clean_node_path(raw_path.strip_edges())
	if p == ".":
		return scene_root
	return scene_root.get_node_or_null(NodePath(p))


func _set_owner_recursive(node: Node, scene_root: Node) -> void:
	if node != scene_root:
		node.owner = scene_root
		# Do not steal ownership from an instanced subscene's internal children.
		if not node.scene_file_path.is_empty():
			return
	for child in node.get_children():
		_set_owner_recursive(child, scene_root)


func _find_property_info(obj: Object, prop_name: String) -> Dictionary:
	for p in obj.get_property_list():
		if str(p.get("name", "")) == prop_name:
			return p
	return {}


func _is_num(val: Variant) -> bool:
	var t := typeof(val)
	return t == TYPE_INT or t == TYPE_FLOAT


func _result_or_error(coerced: Variant, type_label: String, raw: Variant) -> Dictionary:
	if coerced == null:
		return {"ok": false, "error": "Invalid " + type_label + " value: " + str(raw)}
	return {"ok": true, "value": coerced}


func _coerce_vector2(val: Variant, as_int: bool) -> Variant:
	var t := typeof(val)
	if t == TYPE_VECTOR2 or t == TYPE_VECTOR2I:
		return Vector2i(val) if as_int else Vector2(val)
	var x := 0.0
	var y := 0.0
	if t == TYPE_DICTIONARY:
		var d: Dictionary = val
		if not d.has("x") or not d.has("y") or not _is_num(d["x"]) or not _is_num(d["y"]):
			return null
		x = float(d["x"])
		y = float(d["y"])
	elif t == TYPE_ARRAY and val.size() == 2 and _is_num(val[0]) and _is_num(val[1]):
		x = float(val[0])
		y = float(val[1])
	else:
		return null
	return Vector2i(int(round(x)), int(round(y))) if as_int else Vector2(x, y)


func _coerce_vector3(val: Variant, as_int: bool) -> Variant:
	var t := typeof(val)
	if t == TYPE_VECTOR3 or t == TYPE_VECTOR3I:
		return Vector3i(val) if as_int else Vector3(val)
	var x := 0.0
	var y := 0.0
	var z := 0.0
	if t == TYPE_DICTIONARY:
		var d: Dictionary = val
		if not d.has("x") or not d.has("y") or not d.has("z") or not _is_num(d["x"]) or not _is_num(d["y"]) or not _is_num(d["z"]):
			return null
		x = float(d["x"])
		y = float(d["y"])
		z = float(d["z"])
	elif t == TYPE_ARRAY and val.size() == 3 and _is_num(val[0]) and _is_num(val[1]) and _is_num(val[2]):
		x = float(val[0])
		y = float(val[1])
		z = float(val[2])
	else:
		return null
	return Vector3i(int(round(x)), int(round(y)), int(round(z))) if as_int else Vector3(x, y, z)


func _coerce_vector4(val: Variant, as_int: bool) -> Variant:
	var t := typeof(val)
	if t == TYPE_VECTOR4 or t == TYPE_VECTOR4I:
		return Vector4i(val) if as_int else Vector4(val)
	var x := 0.0
	var y := 0.0
	var z := 0.0
	var w := 0.0
	if t == TYPE_DICTIONARY:
		var d: Dictionary = val
		if not d.has("x") or not d.has("y") or not d.has("z") or not d.has("w"):
			return null
		if not _is_num(d["x"]) or not _is_num(d["y"]) or not _is_num(d["z"]) or not _is_num(d["w"]):
			return null
		x = float(d["x"])
		y = float(d["y"])
		z = float(d["z"])
		w = float(d["w"])
	elif t == TYPE_ARRAY and val.size() == 4 and _is_num(val[0]) and _is_num(val[1]) and _is_num(val[2]) and _is_num(val[3]):
		x = float(val[0])
		y = float(val[1])
		z = float(val[2])
		w = float(val[3])
	else:
		return null
	return Vector4i(int(round(x)), int(round(y)), int(round(z)), int(round(w))) if as_int else Vector4(x, y, z, w)


func _coerce_quaternion(val: Variant) -> Variant:
	if typeof(val) == TYPE_QUATERNION:
		return val
	var v4: Variant = _coerce_vector4(val, false)
	if v4 == null:
		return null
	var qv: Vector4 = v4
	return Quaternion(qv.x, qv.y, qv.z, qv.w)


func _coerce_rect2(val: Variant, as_int: bool) -> Variant:
	var t := typeof(val)
	if t == TYPE_RECT2 or t == TYPE_RECT2I:
		return Rect2i(val) if as_int else Rect2(val)
	var x := 0.0
	var y := 0.0
	var w := 0.0
	var h := 0.0
	if t == TYPE_DICTIONARY:
		var d: Dictionary = val
		if d.has("position") and d.has("size"):
			var pos: Variant = _coerce_vector2(d["position"], false)
			var sz: Variant = _coerce_vector2(d["size"], false)
			if pos == null or sz == null:
				return null
			var p2: Vector2 = pos
			var s2: Vector2 = sz
			x = p2.x
			y = p2.y
			w = s2.x
			h = s2.y
		else:
			if not d.has("x") or not d.has("y") or not (d.has("w") or d.has("width")) or not (d.has("h") or d.has("height")):
				return null
			var xv: Variant = d["x"]
			var yv: Variant = d["y"]
			var wv: Variant = d.get("w", d.get("width"))
			var hv: Variant = d.get("h", d.get("height"))
			if not _is_num(xv) or not _is_num(yv) or not _is_num(wv) or not _is_num(hv):
				return null
			x = float(xv)
			y = float(yv)
			w = float(wv)
			h = float(hv)
	elif t == TYPE_ARRAY and val.size() == 4 and _is_num(val[0]) and _is_num(val[1]) and _is_num(val[2]) and _is_num(val[3]):
		x = float(val[0])
		y = float(val[1])
		w = float(val[2])
		h = float(val[3])
	else:
		return null
	return Rect2i(int(round(x)), int(round(y)), int(round(w)), int(round(h))) if as_int else Rect2(x, y, w, h)


func _coerce_color(val: Variant) -> Variant:
	if typeof(val) == TYPE_COLOR:
		return val
	if typeof(val) == TYPE_STRING:
		var s := str(val).strip_edges()
		if s.begins_with("#"):
			return Color.html(s) if Color.html_is_valid(s) else null
		var sentinel := Color(-1.0, -1.0, -1.0, -1.0)
		var parsed := Color.from_string(s, sentinel)
		return null if parsed == sentinel else parsed
	if typeof(val) == TYPE_DICTIONARY:
		var d: Dictionary = val
		if not d.has("r") or not d.has("g") or not d.has("b"):
			return null
		var av: Variant = d.get("a", 1.0)
		if not _is_num(d["r"]) or not _is_num(d["g"]) or not _is_num(d["b"]) or not _is_num(av):
			return null
		return Color(float(d["r"]), float(d["g"]), float(d["b"]), float(av))
	if typeof(val) == TYPE_ARRAY and (val.size() == 3 or val.size() == 4):
		if not _is_num(val[0]) or not _is_num(val[1]) or not _is_num(val[2]):
			return null
		var a := 1.0
		if val.size() == 4:
			if not _is_num(val[3]):
				return null
			a = float(val[3])
		return Color(float(val[0]), float(val[1]), float(val[2]), a)
	return null


func _coerce_basis(val: Variant) -> Variant:
	if typeof(val) == TYPE_BASIS:
		return val
	if typeof(val) != TYPE_DICTIONARY:
		return null
	var d: Dictionary = val
	if not d.has("x") or not d.has("y") or not d.has("z"):
		return null
	var bx: Variant = _coerce_vector3(d["x"], false)
	var by: Variant = _coerce_vector3(d["y"], false)
	var bz: Variant = _coerce_vector3(d["z"], false)
	if bx == null or by == null or bz == null:
		return null
	return Basis(bx as Vector3, by as Vector3, bz as Vector3)


func _coerce_transform2d(val: Variant) -> Variant:
	if typeof(val) == TYPE_TRANSFORM2D:
		return val
	if typeof(val) != TYPE_DICTIONARY:
		return null
	var d: Dictionary = val
	if not d.has("x") and not d.has("y") and not d.has("origin"):
		return null
	var tx: Variant = _coerce_vector2(d["x"], false) if d.has("x") else Vector2.RIGHT
	var ty: Variant = _coerce_vector2(d["y"], false) if d.has("y") else Vector2.DOWN
	var orig: Variant = _coerce_vector2(d["origin"], false) if d.has("origin") else Vector2.ZERO
	if tx == null or ty == null or orig == null:
		return null
	return Transform2D(tx as Vector2, ty as Vector2, orig as Vector2)


func _coerce_transform3d(val: Variant) -> Variant:
	if typeof(val) == TYPE_TRANSFORM3D:
		return val
	if typeof(val) != TYPE_DICTIONARY:
		return null
	var d: Dictionary = val
	if not d.has("basis") and not d.has("origin"):
		return null
	var b: Variant = _coerce_basis(d["basis"]) if d.has("basis") else Basis.IDENTITY
	var orig: Variant = _coerce_vector3(d["origin"], false) if d.has("origin") else Vector3.ZERO
	if b == null or orig == null:
		return null
	return Transform3D(b as Basis, orig as Vector3)


func _coerce_for_type(val: Variant, target_type: int, prop_info: Dictionary = {}) -> Dictionary:
	if val == null:
		if target_type == TYPE_NIL or target_type == TYPE_OBJECT:
			return {"ok": true, "value": null}
		return {"ok": false, "error": "Null value not allowed for non-object property"}

	if target_type == TYPE_NIL:
		# Untyped GDScript property or setting: infer common Godot structs from JSON shape.
		if typeof(val) == TYPE_STRING:
			var s := str(val)
			if s.begins_with("res://") or s.begins_with("uid://"):
				if s.begins_with("res://") and _normalize_res_path(s).is_empty():
					return {"ok": false, "error": "Invalid resource path: " + s}
				var res := ResourceLoader.load(s)
				if res == null:
					return {"ok": false, "error": "Failed to load resource: " + s}
				return {"ok": true, "value": res}
			if s.begins_with("#") and Color.html_is_valid(s):
				return {"ok": true, "value": Color.html(s)}
		elif typeof(val) == TYPE_DICTIONARY:
			var d: Dictionary = val
			if d.has("x") and d.has("y") and (d.has("w") or d.has("width")) and (d.has("h") or d.has("height")) and d.size() == 4:
				return _result_or_error(_coerce_rect2(d, false), "Rect2", val)
			if d.has("x") and d.has("y") and d.has("z") and d.size() == 3:
				return _result_or_error(_coerce_vector3(d, false), "Vector3", val)
			if d.has("x") and d.has("y") and d.size() == 2:
				return _result_or_error(_coerce_vector2(d, false), "Vector2", val)
			if d.has("r") and d.has("g") and d.has("b") and (d.size() == 3 or (d.has("a") and d.size() == 4)):
				return _result_or_error(_coerce_color(d), "Color", val)
		return {"ok": true, "value": val}

	match target_type:
		TYPE_BOOL:
			if typeof(val) == TYPE_BOOL:
				return {"ok": true, "value": val}
			return {"ok": false, "error": "Invalid bool value: " + str(val)}
		TYPE_INT:
			if _is_num(val):
				return {"ok": true, "value": int(val)}
			if typeof(val) == TYPE_STRING:
				var s := str(val).strip_edges()
				if s.is_valid_int():
					return {"ok": true, "value": s.to_int()}
				var hint := int(prop_info.get("hint", 0))
				if hint == PROPERTY_HINT_ENUM:
					var items := str(prop_info.get("hint_string", "")).split(",")
					for i in range(items.size()):
						var parts := items[i].split(":")
						var label := parts[0].strip_edges()
						if label == s:
							return {"ok": true, "value": int(parts[1].strip_edges()) if parts.size() > 1 else i}
			return {"ok": false, "error": "Invalid int value: " + str(val)}
		TYPE_FLOAT:
			if _is_num(val):
				return {"ok": true, "value": float(val)}
			if typeof(val) == TYPE_STRING and str(val).strip_edges().is_valid_float():
				return {"ok": true, "value": str(val).strip_edges().to_float()}
			return {"ok": false, "error": "Invalid float value: " + str(val)}
		TYPE_STRING:
			return {"ok": true, "value": str(val)}
		TYPE_STRING_NAME:
			return {"ok": true, "value": StringName(str(val))}
		TYPE_NODE_PATH:
			return {"ok": true, "value": NodePath(str(val))}
		TYPE_VECTOR2:
			return _result_or_error(_coerce_vector2(val, false), "Vector2", val)
		TYPE_VECTOR2I:
			return _result_or_error(_coerce_vector2(val, true), "Vector2i", val)
		TYPE_VECTOR3:
			return _result_or_error(_coerce_vector3(val, false), "Vector3", val)
		TYPE_VECTOR3I:
			return _result_or_error(_coerce_vector3(val, true), "Vector3i", val)
		TYPE_VECTOR4:
			return _result_or_error(_coerce_vector4(val, false), "Vector4", val)
		TYPE_VECTOR4I:
			return _result_or_error(_coerce_vector4(val, true), "Vector4i", val)
		TYPE_QUATERNION:
			return _result_or_error(_coerce_quaternion(val), "Quaternion", val)
		TYPE_RECT2:
			return _result_or_error(_coerce_rect2(val, false), "Rect2", val)
		TYPE_RECT2I:
			return _result_or_error(_coerce_rect2(val, true), "Rect2i", val)
		TYPE_COLOR:
			return _result_or_error(_coerce_color(val), "Color", val)
		TYPE_TRANSFORM2D:
			return _result_or_error(_coerce_transform2d(val), "Transform2D", val)
		TYPE_BASIS:
			return _result_or_error(_coerce_basis(val), "Basis", val)
		TYPE_TRANSFORM3D:
			return _result_or_error(_coerce_transform3d(val), "Transform3D", val)
		TYPE_PACKED_STRING_ARRAY:
			if typeof(val) != TYPE_ARRAY:
				return {"ok": false, "error": "Invalid PackedStringArray value: " + str(val)}
			var arr := PackedStringArray()
			for item in val:
				arr.append(str(item))
			return {"ok": true, "value": arr}
		TYPE_PACKED_INT32_ARRAY:
			if typeof(val) != TYPE_ARRAY:
				return {"ok": false, "error": "Invalid PackedInt32Array value: " + str(val)}
			var arr := PackedInt32Array()
			for item in val:
				if not _is_num(item):
					return {"ok": false, "error": "Invalid int element in PackedInt32Array: " + str(item)}
				arr.append(int(item))
			return {"ok": true, "value": arr}
		TYPE_PACKED_FLOAT32_ARRAY:
			if typeof(val) != TYPE_ARRAY:
				return {"ok": false, "error": "Invalid PackedFloat32Array value: " + str(val)}
			var arr := PackedFloat32Array()
			for item in val:
				if not _is_num(item):
					return {"ok": false, "error": "Invalid float element in PackedFloat32Array: " + str(item)}
				arr.append(float(item))
			return {"ok": true, "value": arr}
		TYPE_PACKED_VECTOR2_ARRAY:
			if typeof(val) != TYPE_ARRAY:
				return {"ok": false, "error": "Invalid PackedVector2Array value: " + str(val)}
			var arr := PackedVector2Array()
			for item in val:
				var coerced_v2: Variant = _coerce_vector2(item, false)
				if coerced_v2 == null:
					return {"ok": false, "error": "Invalid Vector2 element in PackedVector2Array: " + str(item)}
				arr.append(coerced_v2 as Vector2)
			return {"ok": true, "value": arr}
		TYPE_OBJECT:
			if typeof(val) == TYPE_STRING:
				var s := str(val).strip_edges()
				if s.begins_with("res://") and _normalize_res_path(s).is_empty():
					return {"ok": false, "error": "Invalid resource path: " + s}
				if not s.begins_with("res://") and not s.begins_with("uid://"):
					return {"ok": false, "error": "Object property requires res:// or uid:// path, got: " + s}
				var loaded := ResourceLoader.load(s)
				if loaded == null:
					return {"ok": false, "error": "Failed to load resource: " + s}
				return {"ok": true, "value": loaded}
			return {"ok": false, "error": "Object property requires res:// or uid:// string path, got: " + str(val)}
		_:
			return {"ok": true, "value": val}


func _apply_properties(obj: Object, props: Dictionary) -> Dictionary:
	for raw_key in props.keys():
		var prop_name := str(raw_key)
		var prop_info := _find_property_info(obj, prop_name)
		var target_type := TYPE_NIL
		if not prop_info.is_empty():
			target_type = int(prop_info.get("type", TYPE_NIL))
			if target_type == TYPE_NIL:
				var current_val: Variant = obj.get(prop_name)
				if current_val != null:
					target_type = typeof(current_val)
		else:
			var probe: Variant = obj.get(prop_name)
			if probe == null and not prop_name.begins_with("theme_override_") and not (":" in prop_name):
				return {"ok": false, "error": "Unknown property '" + prop_name + "' on " + obj.get_class()}
			if probe != null:
				target_type = typeof(probe)

		var coerced := _coerce_for_type(props[raw_key], target_type, prop_info)
		if not coerced.get("ok", false):
			return coerced
		obj.set(prop_name, coerced["value"])
	return {"ok": true}


func _resource_non_default_props(res: Resource) -> Dictionary:
	var res_props: Dictionary = {}
	var cls := res.get_class()
	var defaults: Object = ClassDB.instantiate(cls) if ClassDB.can_instantiate(cls) else null
	for p in res.get_property_list():
		var usage := int(p.get("usage", 0))
		if (usage & PROPERTY_USAGE_STORAGE) == 0:
			continue
		var pname := str(p.get("name", ""))
		if pname == "script" or pname == "resource_path" or pname == "resource_local_to_scene":
			continue
		var pval: Variant = res.get(pname)
		if defaults != null and pval == defaults.get(pname):
			continue
		res_props[pname] = _to_json_safe(pval)
	return res_props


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
		TYPE_VECTOR4:
			var v: Vector4 = val
			return {"x": v.x, "y": v.y, "z": v.z, "w": v.w}
		TYPE_VECTOR4I:
			var v: Vector4i = val
			return {"x": v.x, "y": v.y, "z": v.z, "w": v.w}
		TYPE_QUATERNION:
			var q: Quaternion = val
			return {"x": q.x, "y": q.y, "z": q.z, "w": q.w}
		TYPE_RECT2:
			var r: Rect2 = val
			return {"x": r.position.x, "y": r.position.y, "w": r.size.x, "h": r.size.y}
		TYPE_RECT2I:
			var r: Rect2i = val
			return {"x": r.position.x, "y": r.position.y, "w": r.size.x, "h": r.size.y}
		TYPE_COLOR:
			var c: Color = val
			return "#" + c.to_html(true)
		TYPE_TRANSFORM2D:
			var t: Transform2D = val
			return {
				"x": {"x": t.x.x, "y": t.x.y},
				"y": {"x": t.y.x, "y": t.y.y},
				"origin": {"x": t.origin.x, "y": t.origin.y},
			}
		TYPE_BASIS:
			var b: Basis = val
			return {
				"x": {"x": b.x.x, "y": b.x.y, "z": b.x.z},
				"y": {"x": b.y.x, "y": b.y.y, "z": b.y.z},
				"z": {"x": b.z.x, "y": b.z.y, "z": b.z.z},
			}
		TYPE_TRANSFORM3D:
			var t: Transform3D = val
			return {
				"basis": _to_json_safe(t.basis),
				"origin": {"x": t.origin.x, "y": t.origin.y, "z": t.origin.z},
			}
		TYPE_AABB:
			var a: AABB = val
			return {
				"position": {"x": a.position.x, "y": a.position.y, "z": a.position.z},
				"size": {"x": a.size.x, "y": a.size.y, "z": a.size.z},
			}
		TYPE_PLANE:
			var p: Plane = val
			return {
				"normal": {"x": p.normal.x, "y": p.normal.y, "z": p.normal.z},
				"d": p.d,
			}
		TYPE_ARRAY, TYPE_PACKED_BYTE_ARRAY, TYPE_PACKED_INT32_ARRAY, TYPE_PACKED_INT64_ARRAY, TYPE_PACKED_FLOAT32_ARRAY, TYPE_PACKED_FLOAT64_ARRAY, TYPE_PACKED_STRING_ARRAY, TYPE_PACKED_VECTOR2_ARRAY, TYPE_PACKED_VECTOR3_ARRAY, TYPE_PACKED_COLOR_ARRAY:
			var out: Array = []
			for item in val:
				out.append(_to_json_safe(item))
			return out
		TYPE_DICTIONARY:
			var out: Dictionary = {}
			for k in val.keys():
				out[str(k)] = _to_json_safe(val[k])
			return out
		TYPE_OBJECT:
			if val == null:
				return null
			if val is Resource:
				var res: Resource = val
				if not res.resource_path.is_empty():
					return res.resource_path
				return {"type": res.get_class(), "properties": _resource_non_default_props(res)}
			if val is Node:
				var n: Node = val
				return {"name": str(n.name), "type": n.get_class()}
			return str(val)
		_:
			return str(val)


func _load_script_resource(raw_script_path: String) -> Dictionary:
	var script_path := _normalize_res_path(raw_script_path)
	if script_path.is_empty():
		return {"ok": false, "error": "Invalid scriptPath: " + raw_script_path}
	var loaded := ResourceLoader.load(script_path, "", ResourceLoader.CACHE_MODE_IGNORE)
	if loaded == null or not (loaded is Script):
		return {"ok": false, "error": "Failed to load script: " + script_path}
	return {"ok": true, "script": loaded}


func _collect_ext_resources(scene_path: String) -> Array:
	var deps := ResourceLoader.get_dependencies(scene_path)
	var ext_resources: Array = []
	for dep in deps:
		var parts := str(dep).split("::")
		if parts.size() >= 3:
			ext_resources.append({
				"uid": parts[0],
				"type": parts[1],
				"path": parts[2],
			})
		elif parts.size() == 2:
			var entry := {"path": parts[1]}
			if parts[0].begins_with("uid://"):
				entry["uid"] = parts[0]
			ext_resources.append(entry)
		elif parts.size() == 1 and not parts[0].is_empty():
			ext_resources.append({"path": parts[0]})
	return ext_resources


func _prune_inspect_depth(node_dict: Dictionary, depth: int, max_depth: int) -> void:
	if max_depth >= 0 and depth >= max_depth:
		node_dict["children"] = []
		return
	var children: Array = node_dict.get("children", [])
	for child in children:
		_prune_inspect_depth(child, depth + 1, max_depth)


func _op_inspect_scene(req: Dictionary) -> Dictionary:
	var scene_path := _normalize_res_path(str(req.get("scenePath", "")))
	if scene_path.is_empty():
		return {"ok": false, "error": "Invalid scenePath"}
	if not ResourceLoader.exists(scene_path):
		return {"ok": false, "error": "Scene file not found: " + scene_path}

	var loaded := ResourceLoader.load(scene_path, "", ResourceLoader.CACHE_MODE_IGNORE)
	if loaded == null:
		return {"ok": false, "error": "Failed to load resource: " + scene_path}

	var max_depth := -1
	if req.has("maxDepth") and req["maxDepth"] != null:
		max_depth = int(req["maxDepth"])

	var ext_resources := _collect_ext_resources(scene_path)

	if not (loaded is PackedScene):
		var res_props := _resource_non_default_props(loaded) if loaded is Resource else {}
		var res_script := ""
		if loaded.get_script() is Script:
			res_script = str(loaded.get_script().resource_path)
		var root_res := {
			"name": scene_path.get_file().get_basename(),
			"type": loaded.get_class(),
			"path": ".",
			"groups": [],
			"properties": res_props,
			"children": [],
		}
		if not res_script.is_empty():
			root_res["script"] = res_script
		return {
			"ok": true,
			"scenePath": scene_path,
			"root": root_res,
			"connections": [],
			"extResources": ext_resources,
		}

	var packed: PackedScene = loaded
	var state: SceneState = packed.get_state()
	var node_count := state.get_node_count()
	if node_count == 0:
		return {"ok": false, "error": "PackedScene has no nodes: " + scene_path}

	var by_path: Dictionary = {}
	var ordered_nodes: Array = []

	for i in range(node_count):
		var node_path := _clean_node_path(str(state.get_node_path(i, false)))
		var parent_path := _clean_node_path(str(state.get_node_path(i, true)))
		var node_type := str(state.get_node_type(i))
		var inst := state.get_node_instance(i)
		var scene_file_path := ""
		if inst != null:
			scene_file_path = inst.resource_path
			if node_type.is_empty() and inst.get_state().get_node_count() > 0:
				node_type = str(inst.get_state().get_node_type(0))

		var groups: Array = []
		for g in state.get_node_groups(i):
			groups.append(str(g))

		var props: Dictionary = {}
		var script_path := ""
		for p_idx in range(state.get_node_property_count(i)):
			var pname := str(state.get_node_property_name(i, p_idx))
			var pval: Variant = state.get_node_property_value(i, p_idx)
			if pname == "script":
				if pval is Script:
					script_path = str(pval.resource_path)
				elif pval != null:
					script_path = str(pval)
				continue
			props[pname] = _to_json_safe(pval)

		var entry := {
			"name": str(state.get_node_name(i)),
			"type": node_type,
			"path": node_path,
			"groups": groups,
			"properties": props,
			"children": [],
			"_parentPath": parent_path,
		}
		if not script_path.is_empty():
			entry["script"] = script_path
		if not scene_file_path.is_empty():
			entry["sceneFilePath"] = scene_file_path

		by_path[node_path] = entry
		ordered_nodes.append(entry)

	var root_entry: Dictionary = ordered_nodes[0]
	for entry in ordered_nodes:
		var ppath := str(entry.get("_parentPath", ""))
		entry.erase("_parentPath")
		if entry == root_entry:
			continue
		if by_path.has(ppath):
			by_path[ppath]["children"].append(entry)
		else:
			root_entry["children"].append(entry)

	if max_depth >= 0:
		_prune_inspect_depth(root_entry, 0, max_depth)

	var connections: Array = []
	for c_idx in range(state.get_connection_count()):
		connections.append({
			"from": _clean_node_path(str(state.get_connection_source(c_idx))),
			"signal": str(state.get_connection_signal(c_idx)),
			"to": _clean_node_path(str(state.get_connection_target(c_idx))),
			"method": str(state.get_connection_method(c_idx)),
			"flags": int(state.get_connection_flags(c_idx)),
		})

	return {
		"ok": true,
		"scenePath": scene_path,
		"root": root_entry,
		"connections": connections,
		"extResources": ext_resources,
	}


func _attach_script_from_op(node: Node, op: Dictionary, allow_clear: bool) -> String:
	if not op.has("scriptPath"):
		return ""
	var sp: Variant = op["scriptPath"]
	if sp == null or str(sp).is_empty():
		if allow_clear:
			node.set_script(null)
		return ""
	var scr_res := _load_script_resource(str(sp))
	if not scr_res.get("ok", false):
		return str(scr_res.get("error", "Script load error"))
	node.set_script(scr_res["script"])
	return ""


func _is_valid_node_name(node_name: String) -> bool:
	if node_name.is_empty():
		return false
	for ch in [".", ":", "@", "/", "\"", "%"]:
		if ch in node_name:
			return false
	return true


func _op_patch_scene(req: Dictionary) -> Dictionary:
	var scene_path := _normalize_res_path(str(req.get("scenePath", "")))
	if scene_path.is_empty():
		return {"ok": false, "error": "Invalid scenePath"}

	var raw_ops: Variant = req.get("ops", [])
	if typeof(raw_ops) != TYPE_ARRAY:
		return {"ok": false, "error": "ops must be an array"}
	var ops: Array = raw_ops
	if ops.is_empty():
		return {"ok": false, "error": "ops must not be empty"}

	var scene_root: Node = null
	var first_op_name := str(ops[0].get("op", "")) if typeof(ops[0]) == TYPE_DICTIONARY else ""
	if first_op_name != "create_scene":
		if not ResourceLoader.exists(scene_path):
			return {"ok": false, "error": "Scene file not found (first op is not create_scene): " + scene_path}
		var existing := ResourceLoader.load(scene_path, "", ResourceLoader.CACHE_MODE_IGNORE)
		if existing == null or not (existing is PackedScene):
			return {"ok": false, "error": "Failed to load PackedScene: " + scene_path}
		scene_root = existing.instantiate()
		if scene_root == null:
			return {"ok": false, "error": "Failed to instantiate PackedScene: " + scene_path}

	var applied := 0
	for idx in range(ops.size()):
		if typeof(ops[idx]) != TYPE_DICTIONARY:
			if scene_root != null:
				scene_root.free()
			return {"ok": false, "error": "Op at index " + str(idx) + " must be an object"}

		var op: Dictionary = ops[idx]
		var op_name := str(op.get("op", ""))
		var step_err := ""

		match op_name:
			"create_scene":
				var root_type := str(op.get("rootType", ""))
				if not ClassDB.class_exists(root_type) or not ClassDB.can_instantiate(root_type) or not ClassDB.is_parent_class(root_type, "Node"):
					step_err = "Invalid rootType: " + root_type
				else:
					if scene_root != null:
						scene_root.free()
					scene_root = ClassDB.instantiate(root_type)
					var root_name := str(op.get("rootName", ""))
					if not root_name.is_empty():
						scene_root.name = root_name
					step_err = _attach_script_from_op(scene_root, op, false)

			"add_node":
				var parent := _resolve_node(scene_root, str(op.get("parentPath", ".")))
				var node_name := str(op.get("name", ""))
				var node_type := str(op.get("type", ""))
				if parent == null:
					step_err = "Parent node not found: " + str(op.get("parentPath", ""))
				elif not _is_valid_node_name(node_name):
					step_err = "Invalid node name: " + node_name
				elif parent.get_node_or_null(NodePath(node_name)) != null:
					step_err = "Child node already exists under parent: " + node_name
				elif not ClassDB.class_exists(node_type) or not ClassDB.can_instantiate(node_type) or not ClassDB.is_parent_class(node_type, "Node"):
					step_err = "Invalid node type: " + node_type
				else:
					var child: Node = ClassDB.instantiate(node_type)
					child.name = node_name
					parent.add_child(child)
					_set_owner_recursive(child, scene_root)
					step_err = _attach_script_from_op(child, op, false)
					if step_err.is_empty() and op.has("groups") and typeof(op["groups"]) == TYPE_ARRAY:
						for g in op["groups"]:
							child.add_to_group(StringName(str(g)), true)
					if step_err.is_empty() and op.has("properties") and typeof(op["properties"]) == TYPE_DICTIONARY:
						var prop_res := _apply_properties(child, op["properties"])
						if not prop_res.get("ok", false):
							step_err = str(prop_res.get("error", "Property error"))

			"modify_node":
				var target := _resolve_node(scene_root, str(op.get("nodePath", "")))
				if target == null:
					step_err = "Node not found: " + str(op.get("nodePath", ""))
				else:
					step_err = _attach_script_from_op(target, op, true)
					if step_err.is_empty() and op.has("groups") and typeof(op["groups"]) == TYPE_ARRAY:
						for existing_g in target.get_groups():
							if not str(existing_g).begins_with("_"):
								target.remove_from_group(existing_g)
						for g in op["groups"]:
							target.add_to_group(StringName(str(g)), true)
					if step_err.is_empty() and op.has("properties") and typeof(op["properties"]) == TYPE_DICTIONARY:
						var prop_res := _apply_properties(target, op["properties"])
						if not prop_res.get("ok", false):
							step_err = str(prop_res.get("error", "Property error"))

			"remove_node":
				var target := _resolve_node(scene_root, str(op.get("nodePath", "")))
				if target == null:
					step_err = "Node not found: " + str(op.get("nodePath", ""))
				elif target == scene_root:
					step_err = "Cannot remove scene root node"
				else:
					target.get_parent().remove_child(target)
					target.free()

			"reparent_node":
				var target := _resolve_node(scene_root, str(op.get("nodePath", "")))
				var new_parent := _resolve_node(scene_root, str(op.get("newParentPath", "")))
				var new_name := str(op.get("newName", ""))
				var effective_name := new_name if not new_name.is_empty() else (str(target.name) if target != null else "")
				if target == null:
					step_err = "Node not found: " + str(op.get("nodePath", ""))
				elif new_parent == null:
					step_err = "New parent node not found: " + str(op.get("newParentPath", ""))
				elif target == scene_root:
					step_err = "Cannot reparent scene root node"
				elif target == new_parent or target.is_ancestor_of(new_parent):
					step_err = "Cannot reparent node into itself or its descendant"
				elif not new_name.is_empty() and not _is_valid_node_name(new_name):
					step_err = "Invalid newName: " + new_name
				elif new_parent.get_node_or_null(NodePath(effective_name)) != null and new_parent.get_node_or_null(NodePath(effective_name)) != target:
					step_err = "Target parent already has child named: " + effective_name
				else:
					target.get_parent().remove_child(target)
					if not new_name.is_empty():
						target.name = new_name
					new_parent.add_child(target)
					_set_owner_recursive(target, scene_root)

			"connect_signal":
				var src := _resolve_node(scene_root, str(op.get("fromPath", "")))
				var dst := _resolve_node(scene_root, str(op.get("toPath", "")))
				var sig_name := str(op.get("signal", ""))
				var method_name := str(op.get("method", ""))
				if src == null:
					step_err = "Source node not found: " + str(op.get("fromPath", ""))
				elif dst == null:
					step_err = "Target node not found: " + str(op.get("toPath", ""))
				elif not src.has_signal(StringName(sig_name)):
					step_err = "Node '" + str(src.name) + "' has no signal '" + sig_name + "'"
				elif method_name.is_empty():
					step_err = "Signal method must not be empty"
				else:
					var flags := int(op.get("flags", 0)) | CONNECT_PERSIST
					var cb := Callable(dst, StringName(method_name))
					if src.is_connected(StringName(sig_name), cb):
						src.disconnect(StringName(sig_name), cb)
					var conn_err := src.connect(StringName(sig_name), cb, flags)
					if conn_err != OK:
						step_err = "Failed to connect signal '" + sig_name + "' (error " + str(conn_err) + ")"

			"disconnect_signal":
				var src := _resolve_node(scene_root, str(op.get("fromPath", "")))
				var dst := _resolve_node(scene_root, str(op.get("toPath", "")))
				var sig_name := str(op.get("signal", ""))
				var method_name := str(op.get("method", ""))
				if src == null:
					step_err = "Source node not found: " + str(op.get("fromPath", ""))
				elif dst == null:
					step_err = "Target node not found: " + str(op.get("toPath", ""))
				else:
					var cb := Callable(dst, StringName(method_name))
					if not src.is_connected(StringName(sig_name), cb):
						step_err = "Signal connection not found: " + sig_name + " -> " + method_name
					else:
						src.disconnect(StringName(sig_name), cb)

			"add_collision_shape":
				var parent := _resolve_node(scene_root, str(op.get("parentPath", ".")))
				var shape_type := str(op.get("shapeType", ""))
				var col_name := str(op.get("name", ""))
				if parent == null:
					step_err = "Parent node not found: " + str(op.get("parentPath", ""))
				elif not col_name.is_empty() and not _is_valid_node_name(col_name):
					step_err = "Invalid node name: " + col_name
				elif not ClassDB.class_exists(shape_type) or not ClassDB.can_instantiate(shape_type):
					step_err = "Invalid shapeType: " + shape_type
				else:
					var col_type := ""
					if ClassDB.is_parent_class(shape_type, "Shape2D"):
						col_type = "CollisionShape2D"
					elif ClassDB.is_parent_class(shape_type, "Shape3D"):
						col_type = "CollisionShape3D"
					else:
						step_err = "shapeType must extend Shape2D or Shape3D: " + shape_type

					var effective_name := col_name if not col_name.is_empty() else col_type
					if step_err.is_empty() and parent.get_node_or_null(NodePath(effective_name)) != null:
						step_err = "Child node already exists under parent: " + effective_name

					if step_err.is_empty():
						var shape: Resource = ClassDB.instantiate(shape_type)
						if op.has("shapeParams") and typeof(op["shapeParams"]) == TYPE_DICTIONARY:
							var sp_res := _apply_properties(shape, op["shapeParams"])
							if not sp_res.get("ok", false):
								step_err = str(sp_res.get("error", "shapeParams error"))
						if step_err.is_empty():
							var col: Node = ClassDB.instantiate(col_type)
							col.name = effective_name
							parent.add_child(col)
							_set_owner_recursive(col, scene_root)
							col.set("shape", shape)
							if op.has("properties") and typeof(op["properties"]) == TYPE_DICTIONARY:
								var cp_res := _apply_properties(col, op["properties"])
								if not cp_res.get("ok", false):
									step_err = str(cp_res.get("error", "Collision properties error"))

			"instance_scene":
				var parent := _resolve_node(scene_root, str(op.get("parentPath", ".")))
				var child_scene_path := _normalize_res_path(str(op.get("scenePath", "")))
				var inst_name := str(op.get("name", ""))
				if parent == null:
					step_err = "Parent node not found: " + str(op.get("parentPath", ""))
				elif child_scene_path.is_empty():
					step_err = "Invalid instance scenePath: " + str(op.get("scenePath", ""))
				elif child_scene_path == scene_path:
					step_err = "Cannot instance a scene inside itself: " + child_scene_path
				elif not inst_name.is_empty() and not _is_valid_node_name(inst_name):
					step_err = "Invalid node name: " + inst_name
				elif not ResourceLoader.exists(child_scene_path):
					step_err = "Instance scene file not found: " + child_scene_path
				else:
					var sub_packed := ResourceLoader.load(child_scene_path, "", ResourceLoader.CACHE_MODE_IGNORE)
					if sub_packed == null or not (sub_packed is PackedScene):
						step_err = "Failed to load PackedScene: " + child_scene_path
					else:
						var inst_node: Node = (sub_packed as PackedScene).instantiate()
						if inst_node == null:
							step_err = "Failed to instantiate PackedScene: " + child_scene_path
						else:
							var effective_name := inst_name if not inst_name.is_empty() else str(inst_node.name)
							if parent.get_node_or_null(NodePath(effective_name)) != null:
								inst_node.free()
								step_err = "Child node already exists under parent: " + effective_name
							else:
								inst_node.name = effective_name
								parent.add_child(inst_node)
								inst_node.owner = scene_root
								if bool(op.get("editableChildren", false)):
									scene_root.set_editable_instance(inst_node, true)
								if op.has("groups") and typeof(op["groups"]) == TYPE_ARRAY:
									for g in op["groups"]:
										inst_node.add_to_group(StringName(str(g)), true)
								if op.has("properties") and typeof(op["properties"]) == TYPE_DICTIONARY:
									var ip_res := _apply_properties(inst_node, op["properties"])
									if not ip_res.get("ok", false):
										step_err = str(ip_res.get("error", "Instance properties error"))

			_:
				step_err = "Unknown scene patch op: " + op_name

		if not step_err.is_empty():
			if scene_root != null:
				scene_root.free()
			return {"ok": false, "error": "Op[" + str(idx) + "] (" + op_name + ") failed: " + step_err, "appliedOps": 0}
		applied += 1

	var abs_dir := ProjectSettings.globalize_path(scene_path).get_base_dir()
	var mkdir_err := DirAccess.make_dir_recursive_absolute(abs_dir)
	if mkdir_err != OK:
		scene_root.free()
		return {"ok": false, "error": "Failed to create directory: " + abs_dir + " (error " + str(mkdir_err) + ")", "appliedOps": 0}

	var packed := PackedScene.new()
	var pack_err := packed.pack(scene_root)
	scene_root.free()
	if pack_err != OK:
		return {"ok": false, "error": "PackedScene.pack failed (error " + str(pack_err) + ")", "appliedOps": 0}

	var save_err := ResourceSaver.save(packed, scene_path)
	if save_err != OK:
		return {"ok": false, "error": "ResourceSaver.save failed (error " + str(save_err) + ")", "appliedOps": 0}

	return {
		"ok": true,
		"scenePath": scene_path,
		"appliedOps": applied,
	}


func _map_mouse_button(raw_btn: Variant) -> int:
	if typeof(raw_btn) == TYPE_INT or typeof(raw_btn) == TYPE_FLOAT:
		return int(raw_btn)
	match str(raw_btn).to_lower():
		"left", "":
			return MOUSE_BUTTON_LEFT
		"right":
			return MOUSE_BUTTON_RIGHT
		"middle":
			return MOUSE_BUTTON_MIDDLE
		"wheel_up":
			return MOUSE_BUTTON_WHEEL_UP
		"wheel_down":
			return MOUSE_BUTTON_WHEEL_DOWN
		"xbutton1":
			return MOUSE_BUTTON_XBUTTON1
		"xbutton2":
			return MOUSE_BUTTON_XBUTTON2
		_:
			return MOUSE_BUTTON_NONE


func _apply_input_modifiers(ev: InputEventWithModifiers, spec: Dictionary) -> void:
	ev.shift_pressed = bool(spec.get("shift", false))
	ev.ctrl_pressed = bool(spec.get("ctrl", false))
	ev.alt_pressed = bool(spec.get("alt", false))
	ev.meta_pressed = bool(spec.get("meta", false))


func _op_patch_project_settings(req: Dictionary) -> Dictionary:
	var cfg := ConfigFile.new()
	var load_err := cfg.load("res://project.godot")
	if load_err != OK:
		return {"ok": false, "error": "Failed to load res://project.godot (error " + str(load_err) + ")"}

	var changed_keys: Array[String] = []

	if req.has("set") and typeof(req["set"]) == TYPE_DICTIONARY:
		var set_dict: Dictionary = req["set"]
		for raw_full_key in set_dict.keys():
			var full_key := str(raw_full_key)
			var slash := full_key.find("/")
			var section := full_key.substr(0, slash) if slash > 0 else ""
			var key := full_key.substr(slash + 1) if slash > 0 else full_key
			var raw_val: Variant = set_dict[raw_full_key]
			if raw_val == null:
				if cfg.has_section_key(section, key):
					cfg.erase_section_key(section, key)
			else:
				var target_type := TYPE_STRING if typeof(raw_val) == TYPE_STRING else TYPE_NIL
				if ProjectSettings.has_setting(full_key):
					target_type = typeof(ProjectSettings.get_setting(full_key))
				var coerced := _coerce_for_type(raw_val, target_type)
				if not coerced.get("ok", false):
					return coerced
				cfg.set_value(section, key, coerced["value"])
			changed_keys.append(full_key)

	if req.has("autoloads") and typeof(req["autoloads"]) == TYPE_DICTIONARY:
		var autoloads_dict: Dictionary = req["autoloads"]
		for raw_name in autoloads_dict.keys():
			var name := str(raw_name)
			var entry: Variant = autoloads_dict[raw_name]
			if entry == null:
				if cfg.has_section_key("autoload", name):
					cfg.erase_section_key("autoload", name)
			else:
				var raw_path := ""
				var singleton := true
				if typeof(entry) == TYPE_STRING:
					raw_path = str(entry)
					if raw_path.begins_with("*"):
						raw_path = raw_path.substr(1)
				elif typeof(entry) == TYPE_DICTIONARY:
					var ed: Dictionary = entry
					raw_path = str(ed.get("path", ""))
					if raw_path.begins_with("*"):
						raw_path = raw_path.substr(1)
					singleton = bool(ed.get("singleton", true))
				else:
					return {"ok": false, "error": "Invalid autoload spec for " + name}

				var norm_path := _normalize_res_path(raw_path)
				if norm_path.is_empty():
					return {"ok": false, "error": "Invalid autoload path for " + name + ": " + raw_path}
				cfg.set_value("autoload", name, ("*" + norm_path) if singleton else norm_path)
			changed_keys.append("autoload/" + name)

	if req.has("inputActions") and typeof(req["inputActions"]) == TYPE_DICTIONARY:
		var input_dict: Dictionary = req["inputActions"]
		for raw_action in input_dict.keys():
			var action_name := str(raw_action)
			var action_spec: Variant = input_dict[raw_action]
			if action_spec == null:
				if cfg.has_section_key("input", action_name):
					cfg.erase_section_key("input", action_name)
				changed_keys.append("input/" + action_name)
				continue

			var deadzone := 0.5
			var raw_events: Array = []
			if typeof(action_spec) == TYPE_ARRAY:
				raw_events = action_spec
			elif typeof(action_spec) == TYPE_DICTIONARY:
				deadzone = float(action_spec.get("deadzone", 0.5))
				var evs: Variant = action_spec.get("events", [])
				if typeof(evs) != TYPE_ARRAY:
					return {"ok": false, "error": "inputActions." + action_name + ".events must be an array"}
				raw_events = evs
			else:
				return {"ok": false, "error": "Invalid inputActions spec for " + action_name}

			var events: Array = []
			for ev_item in raw_events:
				if typeof(ev_item) != TYPE_DICTIONARY:
					return {"ok": false, "error": "Input event for " + action_name + " must be an object"}
				var ev_spec: Dictionary = ev_item
				var ev_type := str(ev_spec.get("type", ""))
				match ev_type:
					"key":
						var key_str := str(ev_spec.get("keycode", ""))
						var code := OS.find_keycode_from_string(key_str)
						if code == KEY_NONE:
							return {"ok": false, "error": "Unknown keycode '" + key_str + "' for action " + action_name}
						var kev := InputEventKey.new()
						if bool(ev_spec.get("physical", false)):
							kev.physical_keycode = code
						else:
							kev.keycode = code
						_apply_input_modifiers(kev, ev_spec)
						events.append(kev)
					"mouse_button":
						var btn := _map_mouse_button(ev_spec.get("button", "left"))
						if btn == MOUSE_BUTTON_NONE:
							return {"ok": false, "error": "Unknown mouse button for action " + action_name}
						var mev := InputEventMouseButton.new()
						mev.button_index = btn
						mev.double_click = bool(ev_spec.get("doubleClick", false))
						_apply_input_modifiers(mev, ev_spec)
						events.append(mev)
					_:
						return {"ok": false, "error": "Unknown input event type '" + ev_type + "'"}

			cfg.set_value("input", action_name, {"deadzone": deadzone, "events": events})
			changed_keys.append("input/" + action_name)

	var save_err := cfg.save("res://project.godot")
	if save_err != OK:
		return {"ok": false, "error": "Failed to save res://project.godot (error " + str(save_err) + ")"}

	return {
		"ok": true,
		"changedKeys": changed_keys,
	}


func _op_run_headless_script(req: Dictionary) -> Dictionary:
	var code := str(req.get("code", "")).replace("\r\n", "\n")
	var lines := code.split("\n")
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

	# Omit -> Variant so scripts without an explicit return statement compile cleanly.
	var source := "extends RefCounted\n\nfunc run(tree: SceneTree):\n" + "\n".join(body_lines) + "\n"
	var script := GDScript.new()
	script.source_code = source
	var reload_err := script.reload()
	if reload_err != OK:
		return {"ok": false, "error": "GDScript compilation failed (error " + str(reload_err) + ")"}

	var runner: Variant = script.new()
	if runner == null:
		return {"ok": false, "error": "Failed to instantiate dynamic GDScript"}

	var result: Variant = runner.call("run", self)
	return {
		"ok": true,
		"result": _to_json_safe(result),
	}
