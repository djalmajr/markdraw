#!/bin/bash
set -euo pipefail

INPUT="${1:-}"

if [ -z "$INPUT" ]; then
  echo "Usage: bun run bump:app <major|minor|patch|x.y.z[-prerelease]>"
  echo "Examples:"
  echo "  bun run bump:app patch       # 0.3.1 -> 0.3.2"
  echo "  bun run bump:app minor       # 0.3.1 -> 0.4.0"
  echo "  bun run bump:app major       # 0.3.1 -> 1.0.0"
  echo "  bun run bump:app 0.4.0"
  echo "  bun run bump:app 0.6.0-rc.0  # explicit prerelease"
  exit 1
fi

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PKG_PATH="${ROOT}/apps/desktop/package.json"

# Read current version. Strip any prerelease suffix when computing major/minor/patch
# bumps so the math doesn't break on "0.6.0-rc.0".
CURRENT_RAW=$(bun --eval "console.log(JSON.parse(await Bun.file('${PKG_PATH}').text()).version)")
CURRENT="${CURRENT_RAW%%-*}"

if echo "$INPUT" | grep -qE '^(major|minor|patch)$'; then
  IFS='.' read -r MAJOR MINOR PATCH <<< "$CURRENT"
  case "$INPUT" in
    major) VERSION="$((MAJOR + 1)).0.0" ;;
    minor) VERSION="${MAJOR}.$((MINOR + 1)).0" ;;
    patch) VERSION="${MAJOR}.${MINOR}.$((PATCH + 1))" ;;
  esac
# Accept x.y.z and x.y.z-prerelease (e.g. 0.6.0-rc.0, 1.2.3-beta.1, 2.0.0-alpha)
elif echo "$INPUT" | grep -qE '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$'; then
  VERSION="$INPUT"
else
  echo "Error: argument must be major, minor, patch, or semver (e.g. 0.3.0 or 0.6.0-rc.0)"
  exit 1
fi

echo "${CURRENT} -> ${VERSION}"

# Only the text of the version changes, in the five files that have it.
ROOT="$ROOT" VERSION="$VERSION" bun --eval '
  const { ROOT, VERSION } = process.env;
  const places = {
    "apps/desktop/package.json": /^(  "version": ")[^"]*/m,
    "apps/desktop/src-tauri/tauri.conf.json": /^(  "version": ")[^"]*/m,
    "apps/desktop/src-tauri/Cargo.toml": /^(version = ")[^"]*/m,
    "apps/desktop/src-tauri/Cargo.lock": /^(name = "markdraw"\nversion = ")[^"]*/m,
    "bun.lock": /^( +"name": "@markdraw\/desktop",\n +"version": ")[^"]*/m,
  };
  const texts = [];
  for (const [file, place] of Object.entries(places)) {
    const text = await Bun.file(`${ROOT}/${file}`).text();
    if (!place.test(text)) throw new Error(`no version in ${file}: nothing was changed`);
    texts.push([file, text.replace(place, (_, before) => before + VERSION)]);
  }
  console.log(`Bumped to ${VERSION}:`);
  for (const [file, text] of texts) {
    await Bun.write(`${ROOT}/${file}`, text);
    console.log(`  - ${file}`);
  }
'

echo ""
echo "Next steps, on the release/${VERSION%%-*} branch:"
echo "  git add -u && git commit -m 'chore: release ${VERSION}'"
echo "  git push origin release/${VERSION%%-*}   # then the pull request to main"
echo "  git tag v${VERSION} && git push origin v${VERSION}   # the SINGLE tag — never 'git push --tags'"
echo
echo "  ⚠  Pushing >3 tags at once (e.g. 'git push --tags') makes GitHub Actions"
echo "     skip the tag trigger, so the release pipeline never runs."
