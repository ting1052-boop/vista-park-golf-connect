param([string]$PointsJson, [switch]$Focus)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
$names = @('UD7')
$game = Get-Process | Where-Object { $names -contains $_.ProcessName -and $_.MainWindowHandle -ne [IntPtr]::Zero } | Select-Object -First 1
if (-not $game) { throw 'UD7 main window unavailable' }
if ($Focus) {
  Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class VistaFocus { [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd); }'
  if (-not [VistaFocus]::SetForegroundWindow($game.MainWindowHandle)) { throw 'UD7 focus request rejected' }
  return
}
if (-not $PointsJson) { throw 'PointsJson required' }
$display = [System.Windows.Forms.Screen]::FromHandle($game.MainWindowHandle)
$bounds = $display.Bounds
# Windows PowerShell 5.1 emits a JSON array as ONE pipeline item; @(...) would wrap it into a 1-element array
# and $point.x became an array (field failure, Songdo golf 7, 2026-12-09). Assign directly; foreach enumerates it.
$points = $PointsJson | ConvertFrom-Json
$bitmap = New-Object System.Drawing.Bitmap(1, 1)
$graphics = [System.Drawing.Graphics]::FromImage($bitmap)
try {
  $colors = @(
    foreach ($point in $points) {
      $x = $bounds.X + [Math]::Min($bounds.Width - 1, [Math]::Max(0, [int][Math]::Round($bounds.Width * [double]$point.x)))
      $y = $bounds.Y + [Math]::Min($bounds.Height - 1, [Math]::Max(0, [int][Math]::Round($bounds.Height * [double]$point.y)))
      $graphics.CopyFromScreen($x, $y, 0, 0, (New-Object System.Drawing.Size(1, 1)))
      $pixel = $bitmap.GetPixel(0, 0)
      @{ r=[int]$pixel.R; g=[int]$pixel.G; b=[int]$pixel.B }
    }
  )
  @{ display = @{ x=$bounds.X; y=$bounds.Y; width=$bounds.Width; height=$bounds.Height }; colors = $colors } | ConvertTo-Json -Depth 5 -Compress
} finally { $graphics.Dispose(); $bitmap.Dispose() }
