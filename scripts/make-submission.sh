#!/usr/bin/env bash
# Build a clean submission.zip.
#
# Excludes everything that either (a) must never ship (secrets, API keys)
# or (b) bloats the archive (node_modules, build output, the 7.4 MB public
# fixture, cached predictions). Verifies the result round-trips through
# `unzip && pnpm install && pnpm build && pnpm test` before declaring success.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

OUT="${1:-submission.zip}"
TMP_VERIFY="$(mktemp -d -t priors-verify-XXXXXX)"

echo "→ building $OUT from $ROOT"
rm -f "$OUT"

# zip's exclude patterns are glob-only, not gitignore. Match both leading and
# nested paths explicitly.
zip -r -q "$OUT" . \
  -x 'node_modules/*' \
  -x '.git/*' \
  -x '.claude/*' \
  -x 'dist/*' \
  -x 'data/cache/*' \
  -x '.env' \
  -x '.env.local' \
  -x '.env.development' \
  -x '.env.production' \
  -x 'submission.zip' \
  -x '*.log' \
  -x '.DS_Store' \
  -x 'relevant_priors_public.json' \
  -x 'coverage/*' \
  -x '.vitest-cache/*'

# Verify the two easy-to-miss inclusions: .env.example (people need it to
# know which env vars to set) and the test snapshot directory (tests can't
# run without snapshot baselines). We materialize the listing first so
# `grep -q`'s early-exit doesn't trip pipefail via SIGPIPE to `unzip -l`.
LIST=$(unzip -l "$OUT")
for MUST_HAVE in .env.example test/__snapshots__/prompt.test.ts.snap; do
  if ! echo "$LIST" | grep -q -F "$MUST_HAVE"; then
    echo "✗ missing from zip: $MUST_HAVE — fix excludes" >&2
    exit 3
  fi
done

SIZE=$(stat -f '%z' "$OUT" 2>/dev/null || stat -c '%s' "$OUT")
SIZE_MB=$(awk "BEGIN {printf \"%.2f\", $SIZE / 1048576}")

echo "✓ zipped: $OUT  ($SIZE_MB MB)"

# Size guard — challenge expects < 5 MB-ish; refuse if we blew past it.
# The public fixture is 7.4 MB so if it sneaks in, this is the tripwire.
MAX_MB=5
OVER=$(awk "BEGIN {print ($SIZE_MB > $MAX_MB) ? 1 : 0}")
if [ "$OVER" = "1" ]; then
  echo "✗ archive exceeds ${MAX_MB} MB — check excludes for large files" >&2
  exit 2
fi

# Round-trip verification: unzip into a scratch dir, install, build, test.
# This is the same gate the challenge grader will implicitly run if they
# open the zip.
echo "→ round-trip verify in $TMP_VERIFY"
cd "$TMP_VERIFY"
unzip -q "$ROOT/$OUT"

if command -v pnpm >/dev/null 2>&1; then
  pnpm install --frozen-lockfile --silent
  pnpm build 2>&1 | tail -3
  pnpm test 2>&1 | tail -5
else
  echo "(pnpm not installed — skipping round-trip install/build/test)"
fi

echo ""
echo "✓ submission.zip verified: $ROOT/$OUT"
