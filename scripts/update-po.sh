#!/bin/bash
set -euo pipefail

UUID="deja-window@mcast.gnomext.com"
SCRIPT_DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )" && pwd )"
PROJECT_ROOT="$(dirname "$SCRIPT_DIR")"
PO_DIR="$PROJECT_ROOT/po"
POT_FILE="$PO_DIR/$UUID.pot"

mkdir -p "$PO_DIR"

echo "📝 Updating translation template ($POT_FILE)..."
cd "$PROJECT_ROOT"
xgettext \
    --from-code=UTF-8 \
    --language=JavaScript \
    --keyword=_ \
    --keyword=N_ \
    --keyword=ngettext:1,2 \
    --package-name="Deja Window" \
    --msgid-bugs-address="https://github.com/ihpled/deja-window/issues" \
    --output="$POT_FILE" \
    src/extension.js src/windowMenu.js src/prefs.js

for po in "$PO_DIR"/*.po; do
    [ -f "$po" ] || continue
    echo "🔄 Updating $po..."
    msgmerge --update --backup=none "$po" "$POT_FILE"
done

echo "✅ Done!"
