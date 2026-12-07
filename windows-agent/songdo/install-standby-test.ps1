param(
  [string]$ExePath,
  [string]$ExpectedSha256,
  [string]$BackgroundImage,
  [switch]$Disable
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Stop-WithMessage([string]$Message) {
  throw "[중단] $Message"
}

$userData = Join-Path $env:APPDATA 'vista-windows-agent'
$machineData = Join-Path $env:ProgramData 'VISTA\agent'
$configPaths = @(
  (Join-Path $userData 'bays.config.local.json'),
  (Join-Path $machineData 'bays.config.local.json')
) | Where-Object { Test-Path -LiteralPath $_ }
if ($configPaths.Count -eq 0) { Stop-WithMessage 'Agent 타석 설정이 없습니다.' }

$selectionPaths = @(
  (Join-Path $machineData 'agent.config.json'),
  (Join-Path $userData 'agent.config.json')
) | Where-Object { Test-Path -LiteralPath $_ }
$selectedBay = $null
foreach ($selectionPath in $selectionPaths) {
  $selection = Get-Content -LiteralPath $selectionPath -Raw -Encoding UTF8 | ConvertFrom-Json
  if ($selection.bayCode) { $selectedBay = [string]$selection.bayCode; break }
}
if ($selectedBay -ne 'SD-R-07') { Stop-WithMessage "이 PC의 선택 타석이 골프 7번이 아닙니다: $selectedBay" }

$shell = New-Object -ComObject WScript.Shell
$links = @([Environment]::GetFolderPath('Startup'), [Environment]::GetFolderPath('CommonStartup')) |
  ForEach-Object { Join-Path $_ 'VISTA Windows Agent.lnk' } |
  Where-Object { Test-Path -LiteralPath $_ }
$targets = @($links | ForEach-Object { $shell.CreateShortcut($_).TargetPath } |
  Where-Object { $_ -and (Test-Path -LiteralPath $_) } | Select-Object -Unique)
if ($targets.Count -ne 1) { Stop-WithMessage '시작프로그램 Agent 실행 파일을 하나로 특정할 수 없습니다.' }
$installedExe = $targets[0]

if (-not $Disable) {
  if (-not $ExePath -or -not $ExpectedSha256) { Stop-WithMessage 'ExePath와 ExpectedSha256을 모두 지정해야 합니다.' }
  if ($ExpectedSha256 -notmatch '^[a-fA-F0-9]{64}$') { Stop-WithMessage 'SHA-256 형식이 올바르지 않습니다.' }
  $sourceExe = (Resolve-Path -LiteralPath $ExePath -ErrorAction Stop).ProviderPath
  if (-not [IO.File]::Exists($sourceExe)) { Stop-WithMessage '로컬 실행 파일이 없습니다.' }
  if ([IO.Path]::GetExtension($sourceExe) -ine '.exe') { Stop-WithMessage '로컬 파일은 exe여야 합니다.' }
  $actualSha256 = (Get-FileHash -LiteralPath $sourceExe -Algorithm SHA256).Hash
  if ($actualSha256 -ine $ExpectedSha256) { Stop-WithMessage '로컬 실행 파일 SHA-256이 예상값과 다릅니다. 변경하지 않았습니다.' }
  if ([IO.Path]::GetFullPath($sourceExe) -ieq [IO.Path]::GetFullPath($installedExe)) {
    Stop-WithMessage '로컬 실행 파일은 현재 설치된 Agent와 다른 경로여야 합니다.'
  }
  $backgroundTarget = $null
  if ($BackgroundImage) {
    $sourceImage = (Resolve-Path -LiteralPath $BackgroundImage -ErrorAction Stop).ProviderPath
    $ext = [IO.Path]::GetExtension($sourceImage).ToLowerInvariant()
    if ($ext -notin '.webp', '.png', '.jpg', '.jpeg') { Stop-WithMessage '배경 이미지는 webp/png/jpg 여야 합니다.' }
    $backgroundTarget = Join-Path $userData "standby-background$ext"
  }
}

$configs = @()
foreach ($configPath in $configPaths) {
  $json = Get-Content -LiteralPath $configPath -Raw -Encoding UTF8 | ConvertFrom-Json
  $bay = @($json.bays | Where-Object { $_.bayCode -eq 'SD-R-07' })
  if ($bay.Count -ne 1) { Stop-WithMessage '로컬 설정에서 골프 7번을 하나로 특정할 수 없습니다.' }
  $configs += [pscustomobject]@{ Path = $configPath; Json = $json; Bay = $bay[0] }
}

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$utf8 = New-Object Text.UTF8Encoding($false)
$exeBackup = "$installedExe.backup-$stamp"

Get-Process | Where-Object { $_.ProcessName -in 'VISTA-Bay-Agent', 'VISTA Bay Agent' } |
  Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep -Seconds 3

try {
  if (-not $Disable) {
    Copy-Item -LiteralPath $installedExe -Destination $exeBackup -ErrorAction Stop
    Copy-Item -LiteralPath $sourceExe -Destination $installedExe -Force -ErrorAction Stop
    Write-Host "실행 파일 교체 완료. 백업: $exeBackup"
    if ($backgroundTarget) {
      Copy-Item -LiteralPath $sourceImage -Destination $backgroundTarget -Force -ErrorAction Stop
      Write-Host "배경 이미지 복사 완료: $backgroundTarget"
    }
  }

  foreach ($entry in $configs) {
    $backup = "$($entry.Path).backup-$stamp"
    Copy-Item -LiteralPath $entry.Path -Destination $backup -ErrorAction Stop
    $entry.Bay | Add-Member -NotePropertyName standbyScreenEnabled -NotePropertyValue (-not $Disable) -Force
    if (-not $Disable) {
      $entry.Bay | Add-Member -NotePropertyName observerTransport -NotePropertyValue $true -Force
      $entry.Bay | Add-Member -NotePropertyName usageWindowPolicy -NotePropertyValue 'rolling_60' -Force
      if ($backgroundTarget) { $entry.Bay | Add-Member -NotePropertyName standbyBackgroundImage -NotePropertyValue $backgroundTarget -Force }
    }
    [IO.File]::WriteAllText($entry.Path, ($entry.Json | ConvertTo-Json -Depth 10), $utf8)
    Write-Host "골프 7번 대기화면 $(if ($Disable) { '해제' } else { '활성화' }) 설정 완료. 설정 백업: $backup"
  }
} catch {
  if (-not $Disable -and (Test-Path -LiteralPath $exeBackup)) {
    Copy-Item -LiteralPath $exeBackup -Destination $installedExe -Force
  }
  foreach ($entry in $configs) {
    $backup = "$($entry.Path).backup-$stamp"
    if (Test-Path -LiteralPath $backup) { Copy-Item -LiteralPath $backup -Destination $entry.Path -Force }
  }
  Start-Process -FilePath $installedExe -WorkingDirectory (Split-Path $installedExe) -WindowStyle Hidden
  throw
}

Start-Process -FilePath $installedExe -WorkingDirectory (Split-Path $installedExe) -WindowStyle Hidden
Write-Host 'Agent 재시작 완료.'
