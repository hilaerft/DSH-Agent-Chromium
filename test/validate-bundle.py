import json
import os
import sys
import xml.etree.ElementTree as ET

import yaml

root = sys.argv[1]
ok = True

for name in ["package.json", "locale/en.json", "locale/zh.json"]:
    path = os.path.join(root, name)
    try:
        json.load(open(path, encoding="utf-8"))
        print(f"OK    json {name}")
    except Exception as error:  # noqa: BLE001
        ok = False
        print(f"FAIL  json {name}: {error}")

pkg = json.load(open(os.path.join(root, "package.json"), encoding="utf-8"))
patch_path = pkg.get("dsh", {}).get("bundle", {}).get("patch")
print(("OK    " if patch_path else "FAIL  ") + f"dsh.bundle.patch = {patch_path}")

exports = pkg.get("exports", {})
for key in [".", "./locale/*.json", "./icon"]:
    print(("OK    export " if key in exports else "FAIL  export ") + f"{key} -> {exports.get(key)}")
    ok = ok and key in exports

icon = os.path.join(root, "icon.svg")
try:
    tree = ET.parse(icon)
    element = tree.getroot()
    size = os.path.getsize(icon)
    print(f"OK    svg parses size={size}B width={element.get('width')} height={element.get('height')} viewBox={element.get('viewBox')}")
    tags = {child.tag.split("}")[-1] for child in element.iter()}
    forbidden = tags & {"script", "style", "text", "foreignObject", "image"}
    print(("FAIL  svg forbidden tags: " if forbidden else "OK    svg has no forbidden tags ") + str(sorted(forbidden)))
    ok = ok and not forbidden and size <= 256 * 1024
except Exception as error:  # noqa: BLE001
    ok = False
    print(f"FAIL  svg parse: {error}")

try:
    patch = yaml.safe_load(open(os.path.join(root, "cordis.patch.yml"), encoding="utf-8"))
    print("OK    patch yaml =", json.dumps(patch, ensure_ascii=False))
    row = patch[0]["insert"][0]
    print(f"OK    row id={row.get('id')} name={row.get('name')} config={row.get('config')}")
except Exception as error:  # noqa: BLE001
    ok = False
    print(f"FAIL  patch yaml: {error}")

for loc in ["en", "zh"]:
    meta = json.load(open(os.path.join(root, "locale", f"{loc}.json"), encoding="utf-8"))["meta"]
    print(f"OK    locale {loc}: title={meta['title']!r} description={len(meta['description'])} chars detail={meta.get('detail')}")

missing = [name for name in ["lib/index.js", "cordis.patch.yml", "icon.svg", "README.md"] if not os.path.exists(os.path.join(root, name))]
print(("FAIL  missing " if missing else "OK    all declared files present ") + str(missing))
ok = ok and not missing

sys.exit(0 if ok else 1)
