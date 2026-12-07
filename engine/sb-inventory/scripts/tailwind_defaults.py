#!/usr/bin/env python3
"""tailwind_defaults.py — Tailwind 4's default theme keys, read as text from the project's installed tailwindcss.

It reads three files of the
installed package and runs no code: `package.json` (`version`, `exports`), and the `index.css` or `theme.css` that
the project's `@import "tailwindcss…"` names through `exports` (`.` → index.css, `./theme` → theme.css). Both files
hold two `@theme default …` blocks; every `--key: value;` at the top of such a block is a default key.

  tailwind_defaults.py keys [SCAN_PATH ...]       # one default key name per line (sb-health's declared set)
  tailwind_defaults.py families [SCAN_PATH ...]   # one colour family per line (bg-<family>-500)
  tailwind_defaults.py limits [SCAN_PATH ...]     # why a key set is missing or smaller, one line each

Prints nothing for keys and families when no install is read; the caller keeps its own behaviour then.
"""
import json, os, re, sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # file_scope.py sits beside this file, in the repo and in an export
import file_scope

# `@import "tailwindcss" …;`, `@import 'tailwindcss/theme.css' layer(theme);`, `@import url("tailwindcss")`
IMPORT_RE = re.compile(r"""@import\s+(?:url\(\s*)?["'](tailwindcss(?:/[\w./-]*)?)["']\s*\)?([^;]*);""")
OTHER_IMPORT_RE = re.compile(r"""@import\s+(?:url\(\s*)?["']([^"'.][^"']*)["']""")  # a package, not ./x.css
RESET_RE = re.compile(r"(--(?:[a-z][a-z0-9-]*-)?)\*\s*:\s*initial\b")  # --color-*: initial, --*: initial
DECL_RE = re.compile(r"(--[a-z][a-z0-9-]*)\s*:\s*([^;{}]+?)\s*;", re.S)
THEME_FILES = ("index.css", "theme.css")  # the two files the owner allowed; preflight.css has no theme
FAMILY_RE = re.compile(r"--color-([a-z]+)-\d+$")
SKIP = {"node_modules", "dist", "build", "storybook-static", ".next", ".git", ".turbo"}


def _blank_comments(code):
    return re.sub(r"/\*.*?\*/", lambda m: re.sub(r"[^\n]", " ", m.group(0)), code, flags=re.S)


def theme_keys(code):
    """{key: (value, line, block)} for each declaration at the top level of an `@theme` block. Braces are counted, so
    the `@keyframes` nested in the first block are skipped."""
    code, out = _blank_comments(code), {}
    for m in re.finditer(r"@theme\b([^{;]*)\{", code):
        depth, i, start = 1, m.end(), m.end()
        top = []  # the text at depth 1, as (offset, chunk) pieces
        while i < len(code) and depth:
            if code[i] == "{":
                if depth == 1:
                    top.append((start, code[start:i]))
                depth += 1
            elif code[i] == "}":
                depth -= 1
                if depth == 1:
                    start = i + 1
                elif depth == 0:
                    top.append((start, code[start:i]))
            i += 1
        block = "@theme " + " ".join(m.group(1).split())
        for off, chunk in top:
            for d in DECL_RE.finditer(chunk):
                # a nested block's prelude (`@keyframes spin`) has no `--x:` before it, so only declarations match
                out.setdefault(d.group(1), (" ".join(d.group(2).split()), code.count("\n", 0, off + d.start(1)) + 1, block.strip()))
    return out


def _install(css_path):
    """The lexical folder of the tailwindcss install nearest the CSS file, walking up to the project root (the current
    folder) and no further, or (None, why)."""
    d = os.path.dirname(os.path.normpath(css_path))
    while True:
        pkg = os.path.join(d, "node_modules", "tailwindcss")
        if os.path.isfile(os.path.join(pkg, "package.json")):
            # The real path must be a node_modules/tailwindcss folder (parse.mjs T1): pnpm's .pnpm/tailwindcss@x/node_modules/
            # tailwindcss and a node_modules folder that is a link out of the project pass; a link to anything else does not.
            # limit: the install may sit outside the project (a linked node_modules); only its two theme files and its
            # package.json are read, as text. Upgrade: refuse a link out when a person asks for project-only reads.
            real = os.path.realpath(pkg).replace("\\", "/")
            if not real.endswith("/node_modules/tailwindcss"):
                return None, f"{os.path.normpath(pkg)} is a link whose real path is not a node_modules/tailwindcss folder, so it was not read"
            return os.path.normpath(pkg), None
        if d in ("", "."):
            return None, f"no installed tailwindcss was found from {os.path.normpath(css_path)} up to the project root"
        d = os.path.dirname(d)


def read(css_files):
    """The default key set for the project's CSS files ({path: text}).

    Returns {file, version, spec, keys: {key: (value, line, block)}, limits} when an install was read, else
    {file: None, keys: None, limits}. keys is None when nothing was read; {} when the project imports no theme."""
    css = {p: _blank_comments(c) for p, c in sorted(css_files.items()) if p.endswith(".css")}
    imports = [(p, m.group(1), m.group(2)) for p, c in css.items() for m in IMPORT_RE.finditer(c)]
    limits = []
    themed = [(p, s, opts) for p, s, opts in imports if s.split("/", 1)[-1] in ("tailwindcss", "index", "index.css", "theme", "theme.css")]
    if not themed:
        return {"file": None, "keys": {} if imports else None, "limits": []}
    # limit: one theme import is read, the first CSS file's; a second app's (another install) is named in limits only.
    # Upgrade: a key set per CSS entry, when a record has to say which app's theme declares it.
    p, spec, opts = themed[0]
    if len({s for _p, s, _o in themed}) > 1 or len({_p for _p, _s, _o in themed}) > 1:
        limits.append(f"tailwind defaults: {len(themed)} theme imports found; only {spec} in {p} was read.")
    # limit: prefix(tw) renames each key (--tw-color-red-500) and each class; no key is read rather than a renamed guess
    if "prefix(" in opts:
        return {"file": None, "keys": None, "limits": limits + [f"tailwind defaults: {p} imports {spec} with prefix(), which renames every key, so no default key is read."]}
    pkg, why = _install(p)
    if not pkg:
        return {"file": None, "keys": None, "limits": limits + [f"tailwind defaults: {why}, so no default key is read and the hard-coded lists stand."]}
    try:
        meta = json.load(open(os.path.join(pkg, "package.json")))
    except (OSError, ValueError):
        return {"file": None, "keys": None, "limits": limits + [f"tailwind defaults: {pkg}/package.json could not be read."]}
    sub = "." if spec == "tailwindcss" else "./" + spec.split("/", 1)[1]
    target = (meta.get("exports") or {}).get(sub)
    target = target.get("style") if isinstance(target, dict) else target
    if not isinstance(target, str) or os.path.basename(target) not in THEME_FILES:
        return {"file": None, "keys": None, "limits": limits + [f"tailwind defaults: tailwindcss {meta.get('version')} exports no index.css or theme.css for {spec} (a Tailwind 3 install has none), so no default key is read."]}
    path = os.path.normpath(os.path.join(pkg, target))
    if not os.path.realpath(path).startswith(os.path.realpath(pkg) + os.sep):
        return {"file": None, "keys": None, "limits": limits + [f"tailwind defaults: {path} is a link out of the tailwindcss package, so it was not read."]}
    try:
        keys = theme_keys(open(path).read())
    except OSError:
        return {"file": None, "keys": None, "limits": limits + [f"tailwind defaults: {path} could not be read."]}
    # a namespace reset in the project (`--color-*: initial`) drops that namespace's defaults
    for rp, c in css.items():
        for m in RESET_RE.finditer(c):
            gone = [k for k in keys if k.startswith(m.group(1))]
            for k in gone:
                del keys[k]
            limits.append(f"tailwind defaults: {m.group(1)}*: initial in {rp}:{c.count(chr(10), 0, m.start()) + 1} drops {len(gone)} default keys.")
    plug = sorted({rp for rp, c in css.items() if re.search(r"@(?:plugin|config)\b", c)})
    if plug:
        limits.append(f"tailwind defaults: @plugin or @config in {', '.join(plug)} is not run, so keys a plugin or a config adds are not default keys here.")
    others = sorted({m.group(1) for c in css.values() for m in OTHER_IMPORT_RE.finditer(c) if not m.group(1).startswith("tailwindcss")})
    if others:
        limits.append(f"tailwind defaults: package CSS ({', '.join(others)}) is not read, so keys it declares are not default keys here.")
    return {"file": path, "version": meta.get("version"), "spec": spec, "keys": keys, "limits": limits}


def families(keys):
    """The colour families of a key set: --color-mauve-500 → mauve."""
    return sorted({m.group(1) for k in keys for m in [FAMILY_RE.match(k)] if m})


def _css_under(paths):
    """The .css files under paths, read as token-usage.py reads them: a link (to /dev/zero, or out of the project), a
    device or a file over the size cap is not read, nor a scan root linked out."""
    out = {}
    for root in paths:
        if not file_scope.inside(root, "."):
            continue
        for dirpath, dirs, names in os.walk(root):
            dirs[:] = [d for d in dirs if d not in SKIP]
            for n in names:
                if n.endswith(".css") and file_scope.readable(os.path.join(dirpath, n), "."):
                    out[os.path.relpath(os.path.join(dirpath, n))] = file_scope.read_safe(os.path.join(dirpath, n), ".")
    return out


if __name__ == "__main__":
    what, paths = (sys.argv[1] if len(sys.argv) > 1 else ""), [p for p in sys.argv[2:] if os.path.isdir(p)] or ["."]
    r = read(_css_under(paths))
    if what not in ("keys", "families", "limits"):
        sys.exit("usage: tailwind_defaults.py keys|families|limits [SCAN_PATH ...]")
    for line in sorted(r["keys"] or ()) if what == "keys" else families(r["keys"] or ()) if what == "families" else r["limits"]:
        print(line)
