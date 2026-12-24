# Start hook of the AppImage: lend the app the libraries this system lacks.
# appimage-drop-wayland.sh puts it in the package and makes AppRun source it.
#
# The package keeps one folder per library in usr/markdraw-fallback, outside of
# where the loader looks. A copy of ours must never come before the system's
# (that script says why), so a folder is used only when the system has no such
# library, each one decided alone.
#
# - Who decides is the system's own loader, asked to list what it would load.
#   So any folder layout works, and `ldconfig` is not needed.
# - No clear answer means no change: the app starts as if this file did not
#   exist. AppRun runs under `set -e`; nothing here may stop it.
# - `$ORIGIN` goes to the loader as it is written: it means "the folder of the
#   program that is starting". Only the app and WebKit's processes have
#   markdraw-fallback there. The programs that the app starts inherit the
#   variable, and for them the entry names a folder that does not exist.

markdraw_fallback_libs() {
  local dir names="" report lib
  for dir in "$this_dir"/usr/markdraw-fallback/*/; do
    dir="${dir%/}"
    names+=" ${dir##*/}"
  done
  # With this variable the loader prints the libraries and never runs the program.
  report="$(LD_TRACE_LOADED_OBJECTS=1 LD_PRELOAD="$names" "$this_dir/AppRun.wrapped" 2> /dev/null < /dev/null)" || return
  [[ "$report" == *"libc.so.6 => /"* ]] || return
  for lib in $names; do
    [[ "$report" == *"$lib => /"* ]] && continue
    export LD_LIBRARY_PATH="${LD_LIBRARY_PATH:+$LD_LIBRARY_PATH:}\$ORIGIN/../markdraw-fallback/$lib"
  done
}
markdraw_fallback_libs || :
unset -f markdraw_fallback_libs
