#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
target="${1:-/usr/local/bin/hl}"
chmod +x "$root/packages/harness/bin/hl.mjs"
ln -sf "$root/packages/harness/bin/hl.mjs" "$target"
echo "linked hl -> $target"
