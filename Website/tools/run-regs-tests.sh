#!/bin/bash
# Headless regulation tests on macOS (JavaScriptCore via osascript; no Node, no browser needed).
#   bash Website/tools/run-regs-tests.sh        (from the repo root)
set -e
cd "$(dirname "$0")/../.."
cat > /tmp/cst_full_regs.js <<JS
window.CST_FULL_REGS = $(python3 -c "import json;print(json.dumps(json.load(open('Prototype/data/regulations/engine_all_districts.json'))))");
JS
cp /tmp/cst_full_regs.js Website/tools/_full_regs.js
trap 'rm -f Website/tools/_full_regs.js' EXIT
osascript -l JavaScript Website/tools/run-js.js "$PWD" \
  Website/js/data/params.js Website/js/data/geo.js Website/js/data/roads.js Website/js/data/workbook.js Website/js/data/regulations.js \
  Website/tools/_full_regs.js Website/js/model.js Website/js/regulations.js Website/js/roadnet.js Website/js/routing.js Website/js/regs-tests.js
