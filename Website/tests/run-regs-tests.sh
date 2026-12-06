#!/bin/bash
# Headless regulation tests on macOS (JavaScriptCore via osascript; no Node, no browser needed).
#   bash Website/tests/run-regs-tests.sh        (from the repo root)
set -e
cd "$(dirname "$0")/../.."
cat > /tmp/cst_full_regs.js <<JS
window.CST_FULL_REGS = $(python3 -c "import json;print(json.dumps(json.load(open('Website/data/regulations/engine_all_districts.json'))))");
JS
cp /tmp/cst_full_regs.js Website/tests/_full_regs.js
trap 'rm -f Website/tests/_full_regs.js' EXIT
osascript -l JavaScript Website/tests/run-js.js "$PWD" \
  Website/js/data/params.js Website/js/data/geo.js Website/js/data/roads.js Website/js/data/workbook.js Website/js/data/regulations.js \
  Website/tests/_full_regs.js Website/js/core/model.js Website/js/routing/regulations.js Website/js/routing/roadnet.js Website/js/routing/routing.js Website/tests/regs-tests.js
