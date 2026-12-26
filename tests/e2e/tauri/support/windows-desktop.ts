// The keyboard and the mouse of Windows. The engine sends its events to the page, so
// they never pass through the browser, whose own keys and menu are what is tested here.
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

/** Puts the window of the app in front, and stops when it does not get there: the
 *  keys would go to another program. */
const IN_FRONT = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.Windows.Forms, UIAutomationClient, UIAutomationTypes
Add-Type -Namespace Desk -Name Win -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr window);
[DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
[DllImport("user32.dll")] public static extern void mouse_event(uint flags, int x, int y, uint data, UIntPtr extra);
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
  const encoded = Buffer.from(IN_FRONT + script, "utf16le").toString("base64");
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
 *  menu is closed again. */
export async function menuAt([x, y]: Point): Promise<string[]> {
  const said = await powershell(`
Click ${x} ${y} 0x0008 0x0010 0
$kind = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::MenuItem)
$names = @()
for ($i = 0; $i -lt 20 -and $names.Count -eq 0; $i++) {
  Start-Sleep -Milliseconds 250
  foreach ($top in [System.Windows.Automation.AutomationElement]::RootElement.FindAll('Children', [System.Windows.Automation.Condition]::TrueCondition)) {
    $owner = (Get-Process -Id $top.Current.ProcessId -ErrorAction SilentlyContinue).ProcessName
    if ($owner -notin 'markdraw', 'msedgewebview2') { continue }
    $names += @($top.FindAll('Descendants', $kind) | ForEach-Object { $_.Current.Name })
  }
}
[System.Windows.Forms.SendKeys]::SendWait('{ESC}')
$names | ForEach-Object { "entry: $_" }`);
  return said
    .split(/\r?\n/)
    .filter((line) => line.startsWith("entry: "))
    .map((line) => line.slice("entry: ".length));
}
