#!/usr/bin/env bash
# Installs local git pre-commit (Tier 0) and pre-push (Tiers 0..1) validation pyramid hooks.

set -euo pipefail
root="$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
hooks_dir="$(git -C "$root" rev-parse --git-path hooks)"
mkdir -p -- "$hooks_dir"

cat > "${hooks_dir}/pre-commit" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
bun run verify:base
EOF
chmod +x "${hooks_dir}/pre-commit"

cat > "${hooks_dir}/pre-push" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
bun run verify:static
EOF
chmod +x "${hooks_dir}/pre-push"

printf '[witnesslane] Installed git hooks in %s:\n' "$hooks_dir"
printf '  - pre-commit -> bun run verify:base   (Tier 0: typecheck + arch/anti-slop lint)\n'
printf '  - pre-push   -> bun run verify:static (Tiers 0..1: + Clippy -D warnings + C/C++ -Werror)\n'
