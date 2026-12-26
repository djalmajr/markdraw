// The keyboard and the mouse of Windows. The engine sends its events to the page, so
// they never pass through the browser, whose own keys and menu are what is tested here.
import { execFile } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);

/** The whole screen when no menu was found. CI keeps this folder when a test fails. */
const SCREEN = join(fileURLToPath(new URL(".", import.meta.url)), "../../../../.e2e/results/windows-screen.png");

/** Puts the window of the app in front, and stops when it does not get there: the
 *  keys would go to another program. */
const IN_FRONT = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.Drawing, System.Windows.Forms, UIAutomationClient, UIAutomationTypes
Add-Type -Namespace Desk -Name Win -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr window);
[DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
[DllImport("user32.dll")] public static extern void mouse_event(uint flags, int x, int y, uint data, UIntPtr extra);
[DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
[DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
[DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr window, System.Text.StringBuilder name, int length);
delegate bool Each(IntPtr window, IntPtr extra);
[DllImport("user32.dll")] static extern bool EnumWindows(Each each, IntPtr extra);
public static System.Collections.Generic.List<IntPtr> Windows() {
  var all = new System.Collections.Generic.List<IntPtr>();
  EnumWindows(delegate(IntPtr window, IntPtr extra) { if (IsWindowVisible(window)) all.Add(window); return true; }, IntPtr.Zero);
  return all;
}
public static uint Owner(IntPtr window) { uint process; GetWindowThreadProcessId(window, out process); return process; }
public static string Kind(IntPtr window) { var name = new System.Text.StringBuilder(200); GetClassName(window, name, 200); return name.ToString(); }
'@
[void][Desk.Win]::SetProcessDPIAware()
$app = @(Get-Process markdraw | Where-Object { $_.MainWindowHandle -ne 0 })
if ($app.Count -ne 1) { throw "windows of the app: $($app.Count)" }
$window = $app[0].MainWindowHandle
for ($i = 0; $i -lt 20 -and [Desk.Win]::GetForegroundWindow() -ne $window; $i++) {
  [void](New-Object -ComObject WScript.Shell).AppActivate($app[0].Id)
  [void][Desk.Win]::SetForegroundWindow($window)
  Start-Sleep -Milliseconds 250
}
if ([Desk.Win]::GetForegroundWindow() -ne $window) { throw 'the app is not in front' }
function Click($x, $y, $down, $up, $data) {
  [void][Desk.Win]::SetCursorPos($x, $y)
  Start-Sleep -Milliseconds 150
  [Desk.Win]::mouse_event($down, 0, 0, $data, [UIntPtr]::Zero)
  [Desk.Win]::mouse_event($up, 0, 0, $data, [UIntPtr]::Zero)
}
`;

async function powershell(script: string): Promise<string> {
  // The mouse goes back to where it was, also when the script fails.
  const whole = `${IN_FRONT}
$at = [System.Windows.Forms.Cursor]::Position
try {
${script}
} finally {
  [void][Desk.Win]::SetCursorPos($at.X, $at.Y)
}`;
  const encoded = Buffer.from(whole, "utf16le").toString("base64");
  const { stdout } = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], {
    timeout: 60_000,
  });
  return stdout;
}

/** A place of the screen, in its real pixels. */
export type Point = readonly [x: number, y: number];

/** Presses each of the keys, in the form of `SendKeys`, where the focus is. */
export async function pressKeys(keys: readonly string[]): Promise<void> {
  await powershell(
    keys
      .map((key) => `[System.Windows.Forms.SendKeys]::SendWait('${key}'); Start-Sleep -Milliseconds 300`)
      .join("\n"),
  );
}

export async function leftClick([x, y]: Point): Promise<void> {
  await powershell(`Click ${x} ${y} 0x0002 0x0004 0`);
}

/** The two buttons at the side of a mouse: Back, then Forward. */
export async function sideButtons([x, y]: Point): Promise<void> {
  await powershell(`Click ${x} ${y} 0x0080 0x0100 1; Start-Sleep -Milliseconds 300; Click ${x} ${y} 0x0080 0x0100 2`);
}

/** The entries of the menu of the right button, as a screen reader gets them. The
 *  menu is closed again. With no menu it fails, and says which windows there were. */
export async function menuAt([x, y]: Point): Promise<string[]> {
  mkdirSync(dirname(SCREEN), { recursive: true });
  const said = await powershell(`
try {
  Click ${x} ${y} 0x0008 0x0010 0
  $kind = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::MenuItem)
  $names = @()
  for ($i = 0; $i -lt 20 -and $names.Count -eq 0; $i++) {
    Start-Sleep -Milliseconds 250
    $seen = @()
    foreach ($top in [Desk.Win]::Windows()) {
      $owner = (Get-Process -Id ([Desk.Win]::Owner($top)) -ErrorAction SilentlyContinue).ProcessName
      if ($owner -notin 'markdraw', 'msedgewebview2') { continue }
      # A window can go away while it is read.
      try {
        $element = [System.Windows.Automation.AutomationElement]::FromHandle($top)
        $names += @($element.FindAll('Subtree', $kind) | ForEach-Object { $_.Current.Name })
        $seen += "$owner $([Desk.Win]::Kind($top)) $($element.Current.BoundingRectangle)"
      } catch { $seen += "$owner $([Desk.Win]::Kind($top)) not read: $_" }
    }
  }
  if ($names.Count -eq 0) {
    $all = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
    $picture = New-Object System.Drawing.Bitmap $all.Width, $all.Height
    [System.Drawing.Graphics]::FromImage($picture).CopyFromScreen(0, 0, 0, 0, $picture.Size)
    $picture.Save('${SCREEN}')
  }
} finally {
  [System.Windows.Forms.SendKeys]::SendWait('{ESC}')
}
$seen | ForEach-Object { "window: $_" }
$names | ForEach-Object { "entry: $_" }`);
  const lines = said.split(/\r?\n/);
  const entries = lines.filter((line) => line.startsWith("entry: ")).map((line) => line.slice("entry: ".length));
  if (entries.length === 0) throw new Error(`no menu at ${x}, ${y}\n${lines.join("\n")}`);
  return entries;
}
