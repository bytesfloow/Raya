param(
  [string]$OutFile = "_accept/skeleton/01-raya-window.png",
  [int]$CropX = -1,
  [int]$CropY = -1,
  [int]$CropWidth = 0,
  [int]$CropHeight = 0
)

Add-Type -AssemblyName System.Drawing
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class RayaWin32 {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hWnd, IntPtr hdcBlt, uint nFlags);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
}
"@

[void][RayaWin32]::SetProcessDPIAware()

$proc = Get-Process | Where-Object { $_.MainWindowTitle -eq 'Raya' } | Select-Object -First 1
if (-not $proc) {
  throw "Raya window not found. Start the app with 'npm run dev' first."
}

$handle = $proc.MainWindowHandle
$HWND_TOPMOST = [IntPtr](-1)
$HWND_NOTOPMOST = [IntPtr](-2)
$SWP_NOSIZE = 0x0001
$SWP_NOMOVE = 0x0002
$SWP_SHOWWINDOW = 0x0040

[void][RayaWin32]::ShowWindow($handle, 9)
[void][RayaWin32]::SetWindowPos($handle, $HWND_TOPMOST, 0, 0, 0, 0, ($SWP_NOSIZE -bor $SWP_NOMOVE -bor $SWP_SHOWWINDOW))
[void][RayaWin32]::BringWindowToTop($handle)
[void][RayaWin32]::SetForegroundWindow($handle)
Start-Sleep -Milliseconds 1200

$rect = New-Object RayaWin32+RECT
if (-not [RayaWin32]::GetWindowRect($handle, [ref]$rect)) {
  throw "GetWindowRect failed."
}

$width = $rect.Right - $rect.Left
$height = $rect.Bottom - $rect.Top
$bitmap = New-Object System.Drawing.Bitmap($width, $height)
$graphics = [System.Drawing.Graphics]::FromImage($bitmap)
$hdc = $graphics.GetHdc()
# PW_RENDERFULLCONTENT = 2：即使窗口被其它应用遮挡，也能抓到完整窗口（含标题栏）。
$printed = [RayaWin32]::PrintWindow($handle, $hdc, 2)
$graphics.ReleaseHdc($hdc)
$graphics.Dispose()

if (-not $printed) {
  $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
  $graphics.CopyFromScreen($rect.Left, $rect.Top, 0, 0, (New-Object System.Drawing.Size($width, $height)))
  $graphics.Dispose()
  Write-Output "PrintWindow failed; fell back to CopyFromScreen."
}

$outPath = [System.IO.Path]::GetFullPath((Join-Path (Get-Location) $OutFile))
$outDir = [System.IO.Path]::GetDirectoryName($outPath)
if (-not (Test-Path $outDir)) {
  New-Item -ItemType Directory -Path $outDir -Force | Out-Null
}

if ($CropX -ge 0 -and $CropY -ge 0 -and $CropWidth -gt 0 -and $CropHeight -gt 0) {
  $cropRect = New-Object System.Drawing.Rectangle($CropX, $CropY, $CropWidth, $CropHeight)
  $crop = $bitmap.Clone($cropRect, $bitmap.PixelFormat)
  $crop.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)
  $crop.Dispose()
  Write-Output ("Saved cropped screenshot: " + $outPath + " (" + $CropWidth + "x" + $CropHeight + ")")
} else {
  $bitmap.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)
  Write-Output ("Saved window screenshot: " + $outPath + " (" + $width + "x" + $height + ")")
}

$bitmap.Dispose()
[void][RayaWin32]::SetWindowPos($handle, $HWND_NOTOPMOST, 0, 0, 0, 0, ($SWP_NOSIZE -bor $SWP_NOMOVE))
