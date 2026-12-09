# 常驻 watcher：维持 DSH 窗口的 DWM 边框色。
#
# 为什么需要它：微软文档里 DWMWA_BORDER_COLOR 那条写得很明白 ——
#   "The app is responsible for changing the border color according to
#    state changes, such as a change in window activation."
# 也就是窗口激活状态一变，系统就把边框重画成默认色，应用必须自己补回去。
# 没有「设一次就永久生效」这回事。
#
# 做法：挂 SetWinEventHook 监听前台窗口变化和焦点变化，收到就把颜色再设一次。
# 颜色从同目录的 window-border.txt 读，文件变了会自动跟上（壁纸切换时由
# 插件写这个文件）。进程由插件拉起，插件卸载时被杀掉。
#
# 参数：-ColorFile 颜色文件路径；-ParentPid 插件宿主进程号（宿主没了就自杀）。

param(
  [Parameter(Mandatory = $true)][string]$ColorFile,
  [Parameter(Mandatory = $true)][int]$ParentPid
)

$ErrorActionPreference = 'Continue'

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public class DshBorderWatcher {
  public delegate void WinEventDelegate(IntPtr hWinEventHook, uint eventType, IntPtr hwnd,
    int idObject, int idChild, uint dwEventThread, uint dwmsEventTime);

  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern IntPtr SetWinEventHook(uint eventMin, uint eventMax,
    IntPtr hmodWinEventProc, WinEventDelegate lpfnWinEventProc, uint idProcess, uint idThread, uint dwFlags);
  [DllImport("user32.dll")] public static extern bool UnhookWinEvent(IntPtr hWinEventHook);
  [DllImport("user32.dll")] public static extern bool PeekMessage(out MSG lpMsg, IntPtr hWnd,
    uint wMsgFilterMin, uint wMsgFilterMax, uint wRemoveMsg);
  [DllImport("user32.dll")] public static extern bool TranslateMessage(ref MSG lpMsg);
  [DllImport("user32.dll")] public static extern IntPtr DispatchMessage(ref MSG lpMsg);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  [DllImport("dwmapi.dll")] public static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr,
    ref int value, int size);

  [StructLayout(LayoutKind.Sequential)]
  public struct MSG {
    public IntPtr hwnd;
    public uint message;
    public IntPtr wParam;
    public IntPtr lParam;
    public uint time;
    public int ptX;
    public int ptY;
  }
}
"@

[void][DshBorderWatcher]::SetProcessDPIAware()

$global:TargetHwnd = [IntPtr]::Zero
$global:BorderColor = -1

function Get-DshWindow {
  $proc = Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue |
    Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
  if ($proc) { return $proc.MainWindowHandle }
  return [IntPtr]::Zero
}

function Read-DshColor {
  if (-not (Test-Path $ColorFile)) { return -1 }
  try {
    $text = (Get-Content -LiteralPath $ColorFile -Raw -ErrorAction Stop).Trim()
    if ($text -match '^0x([0-9A-Fa-f]{1,8})$') {
      return [Convert]::ToInt32($Matches[1], 16)
    }
  } catch {
    # 文件正被写、读不到，下次再试
  }
  return -1
}

$global:LogFile = Join-Path (Split-Path $ColorFile -Parent) 'window-border-watcher.log'

function Write-DshLog($message) {
  try {
    $line = (Get-Date).ToString('HH:mm:ss.fff') + ' ' + $message
    Add-Content -LiteralPath $global:LogFile -Value $line -Encoding UTF8 -ErrorAction SilentlyContinue
  } catch {
    # 日志写不进去不影响主流程
  }
}

function Apply-DshBorder {
  if ($global:TargetHwnd -eq [IntPtr]::Zero) { $global:TargetHwnd = Get-DshWindow }
  if ($global:TargetHwnd -eq [IntPtr]::Zero) { return }
  if (-not [DshBorderWatcher]::IsWindow($global:TargetHwnd)) {
    $global:TargetHwnd = Get-DshWindow
    if ($global:TargetHwnd -eq [IntPtr]::Zero) { return }
  }
  if ($global:BorderColor -eq -1) { return }
  $color = $global:BorderColor
  $hr = [DshBorderWatcher]::DwmSetWindowAttribute($global:TargetHwnd, 34, [ref]$color, 4)
  Write-DshLog ("apply hwnd=" + $global:TargetHwnd + " color=0x" + $color.ToString('X6') + " hr=" + $hr)
}

# 前台窗口变化、焦点变化、窗口移动/尺寸变化都补一次
# 事件触发非常频繁：实测 2 秒内 105 次（焦点在控件间移动、别的窗口抢焦点都会发）。
# 每设一次颜色 DWM 就要重画边框，中间会露出默认色 —— 表现就是「闪」。
# 所以这里做两件事：
#   1. 只处理 DSH 自己的窗口，别的窗口的焦点变化直接忽略
#   2. 300ms 内只处理一次，避免连发
$global:LastApply = [DateTime]::MinValue

$script:onEvent = [DshBorderWatcher+WinEventDelegate]{
  param($hHook, $eventType, $hwnd, $idObject, $idChild, $dwEventThread, $dwmsEventTime)

  # 前台窗口变化时，如果是别的程序抢了焦点，DSH 没被激活，不用管
  if ($eventType -eq 0x0003 -and $hwnd -ne $global:TargetHwnd) { return }

  # 焦点事件：只有 hwnd 属于 DSH 进程才可能影响边框。别的程序内部的焦点
  # 变化（比如点一下浏览器）跟 DSH 的边框无关，忽略掉能少一大半重画。
  if ($eventType -eq 0x8005) {
    if ($hwnd -eq [IntPtr]::Zero) { return }
    $owner = 0
    [void][DshBorderWatcher]::GetWindowThreadProcessId($hwnd, [ref]$owner)
    if ($owner -ne $global:DshPid) { return }
  }

  # 防抖：300ms 内只处理一次
  if (((Get-Date) - $global:LastApply).TotalMilliseconds -lt 300) { return }
  $global:LastApply = Get-Date

  Apply-DshBorder
}

$global:TargetHwnd = Get-DshWindow
$global:BorderColor = Read-DshColor

# 记下 DSH 的进程号，焦点事件靠它筛掉别的程序
$global:DshPid = 0
if ($global:TargetHwnd -ne [IntPtr]::Zero) {
  [void][DshBorderWatcher]::GetWindowThreadProcessId($global:TargetHwnd, [ref]$global:DshPid)
}

# 启动时不要立刻设颜色。
#
# 这时候 DSH 窗口刚建好，Electron 还在 show / setBounds / 改状态，窗口一重排
# 系统就把边框刷回默认色，我们再设、它再刷 —— 来回几次就是用户说的
# 「刚启动会闪」。前端那边 applyWindowCorners 也在同一时间设，两边撞在一起。
#
# 等窗口稳定下来再设第一次。2 秒够 Electron 把窗口摆好。
Start-Sleep -Milliseconds 2000
$global:TargetHwnd = Get-DshWindow
Apply-DshBorder

# EVENT_SYSTEM_FOREGROUND = 0x0003, EVENT_OBJECT_FOCUS = 0x8005
$hookFg = [DshBorderWatcher]::SetWinEventHook(0x0003, 0x0003, [IntPtr]::Zero, $script:onEvent, 0, 0, 0)
$hookFocus = [DshBorderWatcher]::SetWinEventHook(0x8005, 0x8005, [IntPtr]::Zero, $script:onEvent, 0, 0, 0)

$lastCheck = Get-Date
$running = $true

while ($running) {
  # 宿主进程没了就退出，别留孤儿
  if (-not (Get-Process -Id $ParentPid -ErrorAction SilentlyContinue)) { break }

  # 颜色文件变了就更新（每 2 秒看一次，文件很小，成本可忽略）
  $elapsed = ((Get-Date) - $lastCheck).TotalSeconds
  if ($elapsed -ge 2) {
    $lastCheck = Get-Date
    $fresh = Read-DshColor
    if ($fresh -ne -1 -and $fresh -ne $global:BorderColor) {
      $global:BorderColor = $fresh
      Apply-DshBorder
    }
    # 窗口换了（重启后句柄会变）
    if ($global:TargetHwnd -ne [IntPtr]::Zero -and -not [DshBorderWatcher]::IsWindow($global:TargetHwnd)) {
      $global:TargetHwnd = Get-DshWindow
      Apply-DshBorder
    }
  }

  # 处理挂上来的事件（非阻塞，最多 50 条防卡死）
  $msg = New-Object DshBorderWatcher+MSG
  $n = 0
  while ($n -lt 50 -and [DshBorderWatcher]::PeekMessage([ref]$msg, [IntPtr]::Zero, 0, 0, 1)) {
    [void][DshBorderWatcher]::TranslateMessage([ref]$msg)
    [void][DshBorderWatcher]::DispatchMessage([ref]$msg)
    $n++
  }

  Start-Sleep -Milliseconds 120
}

if ($hookFg -ne [IntPtr]::Zero) { [void][DshBorderWatcher]::UnhookWinEvent($hookFg) }
if ($hookFocus -ne [IntPtr]::Zero) { [void][DshBorderWatcher]::UnhookWinEvent($hookFocus) }
