#!/usr/bin/env bash
#
# Take the bundled libwayland-* out of the loader's way in the AppImage `tauri
# build` just produced, keep a spare copy for systems that have none, repack it
# and re-sign the updater artifact.
#
# Why out of the way: linuxdeploy bundles the build host's libwayland (Ubuntu
# 22.04 → 1.20). The AppImage still uses the *system* libEGL/libgbm (excluded by
# the AppImage excludelist), and Mesa >= 25 builds libEGL_mesa against newer libwayland
# symbols (wl_display_dispatch_queue_timeout, wl_fixes_interface, ...). With
# the old bundled copy loaded first, glvnd can't load Mesa's EGL vendor, the
# WebKit web process aborts with "Could not create default EGL display:
# EGL_BAD_PARAMETER" and the window stays blank on Intel/AMD machines running a
# current distro. libwayland keeps a stable ABI, so where the system has a copy,
# that is the right one.
#
# Why a spare copy: not every system has one. On Ubuntu 24.04 the Mesa driver no
# longer brings libwayland-server, and a lean Xfce, LXQt or i3 has nothing else
# that does: the app ended with exit code 127. The other three can be missing on
# i3. The spares go to usr/markdraw-fallback, and appimage-fallback-libs.sh uses
# each one only where the system lacks it.
#
# The same systems lack libGLESv2, which WebKit opens while running: the window
# stayed empty. A copy of this machine's does not work there. It finds each
# function by its position in a table of the system's libGLdispatch, and the
# positions change between versions of glvnd: every call did nothing. So this
# spare is an empty library that only depends on the system's libGL, which the
# app needs anyway: it has all the functions of libGLESv2, and a lookup in a
# library also searches the ones that it depends on.
#
# Tauri's bundler doesn't let us pass `--exclude-library` to linuxdeploy (and
# the linuxdeploy build it downloads predates LINUXDEPLOY_EXCLUDED_LIBRARIES),
# but it leaves the AppDir behind — so we fix the AppDir and repack it with the
# same linuxdeploy-plugin-appimage tool Tauri used.
#
#   bash scripts/appimage-drop-wayland.sh [bundle/appimage dir]
#
# Env: TAURI_SIGNING_PRIVATE_KEY(_PATH) + TAURI_SIGNING_PRIVATE_KEY_PASSWORD to
# re-sign. If the build produced a .sig, re-signing is mandatory (a stale .sig
# would make every updater install fail verification).

set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
bundle_dir="$(realpath "${1:-$here/../src-tauri/target/release/bundle/appimage}")"
tools_dir="${TAURI_TOOLS_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/tauri}"
plugin="$tools_dir/linuxdeploy-plugin-appimage.AppImage"

shopt -s nullglob
appdirs=("$bundle_dir"/*.AppDir)
appimages=("$bundle_dir"/*.AppImage)
shopt -u nullglob
if [[ ${#appdirs[@]} -ne 1 || ${#appimages[@]} -ne 1 ]]; then
  echo "error: expected exactly one *.AppDir and one *.AppImage in $bundle_dir" >&2
  exit 1
fi
appdir="${appdirs[0]}"
appimage="${appimages[0]}"
sig="$appimage.sig"

fail() {
  echo "error: $*" >&2
  exit 1
}

# Everything the steps below need, checked before the first change.
wayland=(libwayland-client.so.0 libwayland-cursor.so.0 libwayland-egl.so.1 libwayland-server.so.0)
gles=libGLESv2.so.2
hook=appimage-fallback-libs.sh
for lib in "${wayland[@]}"; do
  [[ -f "$appdir/usr/lib/$lib" ]] || fail "$(basename "$appdir") has no usr/lib/$lib to keep as a spare"
done
webkit="$(find "$appdir/usr/lib" -name WebKitWebProcess -printf '%h\n')"
[[ -d "$webkit" ]] || fail "expected exactly one WebKitWebProcess in $(basename "$appdir")/usr/lib"
start_line='exec "$this_dir"/AppRun.wrapped "$@"'
[[ "$(grep -cxF "$start_line" "$appdir/AppRun")" == 1 ]] || fail "AppRun does not start the app as expected: $start_line"
if [[ -f "$sig" && -z "${TAURI_SIGNING_PRIVATE_KEY:-}${TAURI_SIGNING_PRIVATE_KEY_PATH:-}" ]]; then
  echo "error: $(basename "$sig") exists but no signing key is set to regenerate it after repacking" >&2
  exit 1
fi

echo "[appimage] keeping only as spares: ${wayland[*]} $gles"
spares="$appdir/usr/markdraw-fallback"
for lib in "${wayland[@]}"; do
  mkdir -p "$spares/$lib"
  mv "$appdir/usr/lib/$lib" "$spares/$lib/"
done
mkdir -p "$spares/$gles"
cc -shared -nostdlib -Wl,-soname,"$gles" -Wl,--no-as-needed -o "$spares/$gles/$gles" -x c /dev/null -l:libGL.so.1
# The hook names the folder from where each program is: the app in usr/bin, and
# WebKit's processes in a folder of their own.
ln -s "$(realpath --relative-to="$(dirname "$webkit")" "$spares")" "$(dirname "$webkit")/markdraw-fallback"
install -m 644 "$here/$hook" "$appdir/apprun-hooks/$hook"
sed -i "s|^exec |source \"\$this_dir\"/apprun-hooks/\"$hook\"\n\n&|" "$appdir/AppRun"

if [[ ! -x "$plugin" ]]; then
  # Same URL Tauri's bundler uses; it only skips it when that download fails.
  echo "[appimage] fetching linuxdeploy-plugin-appimage"
  mkdir -p "$tools_dir"
  curl -fsSL -o "$plugin" \
    "https://github.com/linuxdeploy/linuxdeploy-plugin-appimage/releases/download/continuous/linuxdeploy-plugin-appimage-$(uname -m).AppImage"
  chmod +x "$plugin"
fi

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

echo "[appimage] repacking $(basename "$appimage")"
(
  cd "$tmp"
  APPIMAGE_EXTRACT_AND_RUN=1 ARCH="$(uname -m)" LDAI_OUTPUT="$tmp/out.AppImage" \
    "$plugin" --appdir "$appdir" > "$tmp/repack.log" 2>&1 \
    || { cat "$tmp/repack.log" >&2; exit 1; }
)
mv -f "$tmp/out.AppImage" "$appimage"
chmod +x "$appimage"

# Prove the shipped file is what we meant: nothing of ours in front of the
# system's, every spare and the hook in place, app binary present.
(cd "$tmp" && APPIMAGE_EXTRACT_AND_RUN=1 "$appimage" --appimage-extract > /dev/null)
packed="$tmp/squashfs-root"
if [[ -n "$(find "$packed/usr/lib" \( -name 'libwayland-*' -o -name 'libGLESv2*' \))" ]]; then
  fail "repacked AppImage still has libwayland or libGLESv2 in front of the system's"
fi
for lib in "${wayland[@]}" "$gles"; do
  for folder in "$packed/usr" "$packed/${webkit#"$appdir/"}/.."; do
    [[ -s "$folder/markdraw-fallback/$lib/$lib" ]] || fail "repacked AppImage has no spare $lib"
  done
done
cmp -s "$here/$hook" "$packed/apprun-hooks/$hook" && grep -qF "$hook" "$packed/AppRun" \
  || fail "repacked AppImage does not run $hook"
if ! compgen -G "$tmp/squashfs-root/usr/bin/*" > /dev/null; then
  echo "error: repacked AppImage has no usr/bin payload" >&2
  exit 1
fi

if [[ -f "$sig" ]]; then
  rm -f "$sig"
  (cd "$here/.." && bunx tauri signer sign "$appimage" > /dev/null)
  [[ -s "$sig" ]] || { echo "error: re-signing produced no $(basename "$sig")" >&2; exit 1; }
  echo "[appimage] re-signed $(basename "$sig")"
fi

echo "[appimage] done: $appimage"
