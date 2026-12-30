# For windows.ts: sends the messages of the end of a session to every top-level window of
# one process, as Windows does, one command per line, and answers each with one line.
# The order of Windows is not known, so the command says it: the main window is the
# first one or the last one.
param([Parameter(Mandatory)][int]$AppId)
$ErrorActionPreference = "Stop"

Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class Session {
  delegate bool Each(IntPtr window, IntPtr data);
  [DllImport("user32.dll")] static extern bool EnumWindows(Each each, IntPtr data);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowTextW(IntPtr window, StringBuilder text, int size);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr window);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassNameW(IntPtr window, StringBuilder name, int size);
  [DllImport("user32.dll", SetLastError = true)] static extern IntPtr SendMessageTimeoutW(IntPtr window, uint message, IntPtr w, IntPtr l, uint flags, uint limit, out IntPtr answer);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool ShutdownBlockReasonQuery(IntPtr window, StringBuilder text, ref uint size);

  // The one with the title of the app: a process has others, which nobody sees.
  public static IntPtr Find(uint process) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((window, data) => {
      uint owner;
      GetWindowThreadProcessId(window, out owner);
      var title = new StringBuilder(200);
      GetWindowTextW(window, title, title.Capacity);
      if (owner != process || !title.ToString().StartsWith("Markdraw")) return true;
      found = window;
      return false;
    }, IntPtr.Zero);
    return found;
  }

  // All of the process, those that nobody sees too.
  public static IntPtr[] All(uint process, IntPtr main, bool mainFirst) {
    var others = new List<IntPtr>();
    EnumWindows((window, data) => {
      uint owner;
      GetWindowThreadProcessId(window, out owner);
      if (owner == process && window != main) others.Add(window);
      return true;
    }, IntPtr.Zero);
    others.Insert(mainFirst ? 0 : others.Count, main);
    return others.ToArray();
  }

  public static string Class(IntPtr window) {
    var name = new StringBuilder(256);
    GetClassNameW(window, name, name.Capacity);
    return name.ToString();
  }

  // Null when the window was gone, or silent for ten seconds.
  public static long? Send(IntPtr window, uint message, int w, int l) {
    IntPtr answer;
    var sent = SendMessageTimeoutW(window, message, new IntPtr(w), new IntPtr(l), 0, 10000, out answer);
    return sent == IntPtr.Zero ? (long?)null : answer.ToInt64();
  }

  public static string Reason(IntPtr window) {
    uint size = 300;
    var text = new StringBuilder((int)size);
    return ShutdownBlockReasonQuery(window, text, ref size) ? text.ToString() : "";
  }
}
"@

# Ends the processes of the page of this app, and of no other one: the WebView2 that the
# app started, and what that one started. Returns how many there were.
function Stop-Page {
  $all = @(Get-CimInstance Win32_Process -Filter "Name = 'msedgewebview2.exe'" | Select-Object ProcessId, ParentProcessId)
  $page = @()
  $parents = @($AppId)
  while ($parents.Count -gt 0) {
    $parents = @($all | Where-Object { $parents -contains $_.ParentProcessId -and $page -notcontains $_.ProcessId } | ForEach-Object { $_.ProcessId })
    $page += $parents
  }
  # The first one is the parent of the rest, which can end with it.
  foreach ($each in $page) { Stop-Process -Id $each -Force -ErrorAction SilentlyContinue }
  $limit = [Diagnostics.Stopwatch]::StartNew()
  while (@($page | Where-Object { Get-Process -Id $_ -ErrorAction SilentlyContinue }).Count -gt 0) {
    if ($limit.Elapsed.TotalSeconds -gt 10) { throw "the page did not end" }
    Start-Sleep -Milliseconds 50
  }
  $page.Count
}

# Ends only the render process of the page of this app: the WebView2 that the
# app started, and the renderer among its children, by its command line. The
# browser process and the rest stay, as after a crash of the page alone.
function Stop-Render {
  $all = @(Get-CimInstance Win32_Process -Filter "Name = 'msedgewebview2.exe'" | Select-Object ProcessId, ParentProcessId, CommandLine)
  $parents = @($AppId)
  $children = @()
  while ($parents.Count -gt 0) {
    $parents = @($all | Where-Object { $parents -contains $_.ParentProcessId -and $children -notcontains $_.ProcessId } | ForEach-Object { $_.ProcessId })
    $children += $parents
  }
  $render = @($all | Where-Object { $children -contains $_.ProcessId -and $_.CommandLine -match '--type=renderer' } | Select-Object -ExpandProperty ProcessId)
  foreach ($each in $render) { Stop-Process -Id $each -Force -ErrorAction SilentlyContinue }
  $limit = [Diagnostics.Stopwatch]::StartNew()
  while (@($render | Where-Object { Get-Process -Id $_ -ErrorAction SilentlyContinue }).Count -gt 0) {
    if ($limit.Elapsed.TotalSeconds -gt 10) { throw "the render process did not end" }
    Start-Sleep -Milliseconds 50
  }
  $render.Count
}

# The app that this one started in its place, with the same program: 0 when there is none.
$program = (Get-Process -Id $AppId).Path
function Find-Copy {
  $copy = @(Get-CimInstance Win32_Process -Filter "ParentProcessId = $AppId" | Where-Object { $_.ExecutablePath -eq $program })
  if ($copy.Count -gt 1) { throw "$($copy.Count) copies of the app" }
  if ($copy.Count -eq 1) { $copy[0].ProcessId } else { 0 }
}

function Find-Questions {
  [Session]::All($AppId, $window, $true) | Where-Object { [Session]::Class($_) -eq "#32770" -and [Session]::IsWindowVisible($_) }
}

$window = [IntPtr]::Zero
$clock = [Diagnostics.Stopwatch]::StartNew()
while ($window -eq [IntPtr]::Zero -and $clock.Elapsed.TotalSeconds -lt 60) {
  $window = [Session]::Find($AppId)
  if ($window -eq [IntPtr]::Zero) { Start-Sleep -Milliseconds 50 }
}
if ($window -eq [IntPtr]::Zero) { [Console]::Out.WriteLine("error: no window"); exit 1 }
[Console]::Out.WriteLine("ready")

$taken = $null
while ($null -ne ($line = [Console]::In.ReadLine())) {
  $name, $rest = $line -split " ", 2
  try {
    $said = switch ($name) {
      "query" {
        $order, $flags = $rest -split " "
        $all = [Session]::All($AppId, $window, $order -eq "first")
        $clock.Restart()
        # One no is enough. The message goes to all the same.
        $may = 1
        $silent = $null
        foreach ($each in $all) {
          $answer = [Session]::Send($each, 0x11, 0, [int]$flags)
          # At once: the page shows its window a moment later, and hides it for an instant.
          if ($each -eq $window) { $shown = [int][Session]::IsWindowVisible($window) }
          if ($null -eq $answer) {
            if ([Session]::IsWindow($each)) { $silent = [Session]::Class($each) }
          } elseif ($answer -eq 0) { $may = 0 }
        }
        if ($null -ne $silent) { "error: no answer from $silent" } else { "$may $($clock.ElapsedMilliseconds) $shown" }
      }
      "end" {
        $order, $isEnding, $flags = $rest -split " "
        # The process ends inside one of these, so no answer is expected.
        foreach ($each in [Session]::All($AppId, $window, $order -eq "first")) {
          [void][Session]::Send($each, 0x16, [int]$isEnding, [int]$flags)
        }
        "sent"
      }
      "classes" { ([Session]::All($AppId, $window, $true) | ForEach-Object { [Session]::Class($_) }) -join "|" }
      "reason" { "=" + [Session]::Reason($window) }
      # The questions that the system draws for the app, and a press of a button of one, by
      # its number (TDM_CLICK_BUTTON).
      "questions" { "$(@(Find-Questions).Count)" }
      "press" {
        $questions = @(Find-Questions)
        if ($questions.Count -ne 1) { throw "$($questions.Count) questions" }
        [void][Session]::Send($questions[0], 0x466, [int]$rest, 0)
        "pressed"
      }
      "visible" { if ([Session]::IsWindowVisible($window)) { "1" } else { "0" } }
      "end-page" { "$(Stop-Page)" }
      "copy" { "$(Find-Copy)" }
      "end-render" { "$(Stop-Render)" }
      # WM_CLOSE of the main window, as Alt+F4.
      "close-window" { [void][Session]::Send($window, 0x10, 0, 0); "sent" }
      # The app can read the file, and not replace it, until this program ends.
      "take" { $taken = [IO.File]::Open($rest, "Open", "Read", "Read"); "taken" }
      default { "error: unknown command" }
    }
  } catch { $said = "error: $($_.Exception.Message)" }
  [Console]::Out.WriteLine($said)
}
if ($taken) { $taken.Dispose() }
