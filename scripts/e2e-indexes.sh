# The search indexes of the app under test: one for each folder that a test opens, and
# nobody opens them again. Sourced by run-e2e.sh.

# Every run holds the same lock while it has an app. Where there is no `flock` (macOS),
# nothing is taken away.
hold_e2e_indexes() {
  # The app ignores a folder that is not absolute.
  case "${XDG_DATA_HOME:-}" in
    /*) E2E_DATA_DIR="$XDG_DATA_HOME/app.markdraw-e2e" ;;
    *) E2E_DATA_DIR="${HOME:?}/.local/share/app.markdraw-e2e" ;;
  esac
  command -v flock >/dev/null || return 0
  mkdir -p "$E2E_DATA_DIR"
  exec 9>"$E2E_DATA_DIR/ai-index.lock"
  flock -s -w 10 9
}

# For the last run that leaves: another one that is still open uses them.
clear_e2e_indexes() {
  [ -n "${E2E_DATA_DIR:-}" ] && command -v flock >/dev/null || return 0
  flock -x -n 9 || return 0
  rm -rf "${E2E_DATA_DIR:?}/ai-index"
}
