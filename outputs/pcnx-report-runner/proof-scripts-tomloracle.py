# Independent strict TOML 1.0 oracle for proof-scripts-codex.test.mjs (Python standard library tomllib; dev-only, run with -I).
# argv[1]: JSON file with a list of paths. Prints one JSON line per path: {"ok": true, "doc": ...} or {"ok": false, "error": ...}.
import json
import sys
import tomllib


def plain(v):
    if isinstance(v, dict):
        return {k: plain(x) for k, x in v.items()}
    if isinstance(v, list):
        return [plain(x) for x in v]
    if isinstance(v, (str, bool, int)) or v is None:
        return v
    if isinstance(v, float):
        return repr(v)
    return str(v)


with open(sys.argv[1], encoding="utf-8") as f:
    paths = json.load(f)
for p in paths:
    try:
        with open(p, "rb") as f:
            raw = f.read()
        text = raw.decode("utf-8")  # strict: invalid UTF-8 is an error, as for Codex
        if text.startswith("﻿"):
            text = text[1:]
        print(json.dumps({"ok": True, "doc": plain(tomllib.loads(text))}))
    except Exception as e:  # noqa: BLE001 - every failure is reported as data
        print(json.dumps({"ok": False, "error": f"{type(e).__name__}: {e}"}))
