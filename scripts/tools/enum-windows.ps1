# 枚举进程窗口，标出 #32770 对话框。由 scripts/verify-stdio-epipe.ts（EPIPE 守卫回归）调用：
# 断言主进程管道断开后没有弹出「A JavaScript error occurred in the main process」对话框。
param([string]$NamePattern = 'electron')
$ErrorActionPreference = 'Stop'
Add-Type @"
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public class WinEnum {
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lParam);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr hWnd, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr hWnd, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  public static List<string> Rows() {
    var rows = new List<string>();
    EnumWindows((h, l) => {
      uint pid; GetWindowThreadProcessId(h, out pid);
      var t = new StringBuilder(512); GetWindowTextW(h, t, 512);
      var c = new StringBuilder(256); GetClassNameW(h, c, 256);
      rows.Add(pid + "|" + c.ToString() + "|" + (IsWindowVisible(h) ? "visible" : "hidden") + "|" + t.ToString());
      return true;
    }, IntPtr.Zero);
    return rows;
  }
}
"@
$procs = Get-Process | Where-Object { $_.ProcessName -match $NamePattern }
$ids = @{}
foreach ($p in $procs) { $ids[[string]$p.Id] = $p.ProcessName }
foreach ($row in [WinEnum]::Rows()) {
  $parts = $row.Split('|', 4)
  if (-not $ids.ContainsKey($parts[0])) { continue }
  $isDialog = $parts[1] -eq '#32770'
  $flag = if ($isDialog) { 'DIALOG' } else { 'window' }
  '{0} pid={1} name={2} text="{3}" state={4}' -f $flag, $parts[0], $ids[$parts[0]], $parts[3], $parts[2]
}
if ($procs) { 'electron pids: ' + (($procs | ForEach-Object { $_.Id }) -join ',') } else { 'no electron process' }