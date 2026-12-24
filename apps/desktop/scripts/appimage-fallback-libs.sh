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
# - No clear answer means no spare: the app starts with what the system has.
#   AppRun runs under `set -e`; nothing here may stop it.
# - Every program that starts from here on inherits the variable, also the ones
#   that the app starts, and the loader takes any library from its folders, libc
#   included. So each entry is a full path inside the package. One that starts
#   with `$ORIGIN` or `..`, or an empty one (the current folder), can be a
#   folder where another person writes, such as /tmp.

markdraw_fallback_libs() {
  local rest="${LD_LIBRARY_PATH:+$LD_LIBRARY_PATH:}" value="" entry old added spares="$this_dir/usr/markdraw-fallback" dir names="" report lib
  # These would split the path or change it.
  [[ "$this_dir" != *[:\;\$]* ]] || return
  # An app that starts itself again, as after an update, hands down what the old
  # package added. That is not the person's, and the old folder in /tmp goes away:
  # another person can create it again. The rest of the value stays as it is.
  while [[ -n "$rest" ]]; do # each entry ends with a colon
    entry="${rest%%:*}"
    if [[ "$entry" == /*/usr/lib/ ]]; then
      # What AppRun.wrapped writes, always these ten in this order.
      old="${entry%/usr/lib/}"
      added="$old/usr/lib/:$old/usr/lib/i386-linux-gnu/:$old/usr/lib/x86_64-linux-gnu/:$old/usr/lib32/:$old/usr/lib64/:"
      added+="$old/lib/:$old/lib/i386-linux-gnu/:$old/lib/x86_64-linux-gnu/:$old/lib32/:$old/lib64/:"
      if [[ "$rest" == "$added"* ]]; then
        rest="${rest#"$added"}"
        # With no value of the person, an old package leaves an empty entry
        # here, and one with this hook leaves its usr/lib.
        [[ "$rest" != : ]] || rest=""
        rest="${rest#"$old/usr/lib:"}"
        continue
      fi
    fi
    rest="${rest#*:}"
    [[ "$entry" == */usr/markdraw-fallback/* ]] || value+="$entry:"
  done
  value="${value%:}"
  # AppRun.wrapped puts its folders before the value, and leaves an empty entry
  # when there is none. The first of those folders changes nothing.
  export LD_LIBRARY_PATH="${value:-$this_dir/usr/lib}"

  for dir in "$spares"/*/; do
    dir="${dir%/}"
    names+=" ${dir##*/}"
  done
  # With this variable the loader prints the libraries and never runs the program.
  report="$(LD_TRACE_LOADED_OBJECTS=1 LD_PRELOAD="$names" "$this_dir/AppRun.wrapped" 2> /dev/null < /dev/null)" || return
  [[ "$report" == *"libc.so.6 => /"* ]] || return
  for lib in $names; do
    [[ "$report" == *"$lib => /"* ]] || LD_LIBRARY_PATH+=":$spares/$lib"
  done
}
markdraw_fallback_libs || :
unset -f markdraw_fallback_libs
