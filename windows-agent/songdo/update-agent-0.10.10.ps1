& {
$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'
$url = 'https://github.com/ting1052-boop/vista-park-golf-connect/releases/download/agent-v0.10.10/VISTA-Bay-Agent.exe'
$sha = '66B8F674748EE36BBF009983DD7A169D0596C29740129A191FADAD2C70004C94'
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$ud = Join-Path $env:APPDATA 'vista-windows-agent'
$cfgs = @((Join-Path $ud 'bays.config.local.json'), 'C:\ProgramData\VISTA\agent\bays.config.local.json') | Where-Object { Test-Path $_ }
if ($cfgs.Count -eq 0) { Write-Host '[중단] 타석 설정 파일이 없습니다. 이 계정에 Agent 가 설치되어 있지 않습니다.' -ForegroundColor Red; return }
$sh = New-Object -ComObject WScript.Shell
$lnks = @([Environment]::GetFolderPath('Startup'), [Environment]::GetFolderPath('CommonStartup')) | ForEach-Object { Join-Path $_ 'VISTA Windows Agent.lnk' } | Where-Object { Test-Path $_ }
$exes = @($lnks | ForEach-Object { $sh.CreateShortcut($_).TargetPath } | Where-Object { $_ -and (Test-Path $_) } | Select-Object -Unique)
if ($exes.Count -ne 1) { Write-Host "[중단] 자동실행 Agent 위치가 1개가 아닙니다: $($exes -join ' | ')" -ForegroundColor Red; return }
$exe = $exes[0]; Write-Host "Agent 위치: $exe"
$needExe = (Get-FileHash $exe -Algorithm SHA256).Hash -ne $sha
$tmp = Join-Path $env:TEMP 'VISTA-Bay-Agent-0.10.10.exe'
if ($needExe) {
  [Net.ServicePointManager]::SecurityProtocol = 'Tls12'
  Invoke-WebRequest $url -OutFile $tmp -UseBasicParsing
  if ((Get-FileHash $tmp -Algorithm SHA256).Hash -ne $sha) { Write-Host '[중단] 받은 파일 검증 실패. 아무것도 바꾸지 않았습니다.' -ForegroundColor Red; return }
  Write-Host '[1/4] 0.10.10 받기·검증 완료'
} else { Write-Host '[1/4] 이미 0.10.10 입니다 (파일 교체 생략)' }
$utf8 = New-Object Text.UTF8Encoding($false)
$golf = $false
foreach ($cfg in $cfgs) {
  $j = Get-Content $cfg -Raw -Encoding UTF8 | ConvertFrom-Json
  if (-not $j.bays) { continue }
  foreach ($b in @($j.bays)) {
    $b | Add-Member -NotePropertyName observerTransport -NotePropertyValue $true -Force
    $b | Add-Member -NotePropertyName standbyScreenEnabled -NotePropertyValue $false -Force
    if ($b.bayCode -match '^SD-R-') { $b | Add-Member -NotePropertyName usageWindowPolicy -NotePropertyValue 'rolling_60' -Force; $golf = $true }
  }
  Copy-Item $cfg "$cfg.backup-$stamp"
  [IO.File]::WriteAllText($cfg, ($j | ConvertTo-Json -Depth 6), $utf8)
  Write-Host "[2/4] 설정 완료: $(@($j.bays).bayCode -join ', ')  (5분 관찰$(if ($golf) { ', 골프 이용 60분' }))"
}
$mon = Join-Path $ud 'monitor.config.json'
if ($golf -and (Test-Path $mon)) {
  $m = Get-Content $mon -Raw -Encoding UTF8 | ConvertFrom-Json
  $changed = $false
  if ($m.usageWindowPolicy -and $m.usageWindowPolicy -ne 'rolling_60') {
    $m.usageWindowPolicy = 'rolling_60'; $changed = $true
    Write-Host '      monitor.config.json 의 정시 마감 설정도 60분으로 바꿈'
  }
  # 예전 초기 화면 검사 위치가 남아 있으면 0.10.10 기본값(왼쪽 카드 3장)이 쓰이지 않는다.
  if ($m.PSObject.Properties.Name -contains 'lobbyPixelPoints') {
    $m.PSObject.Properties.Remove('lobbyPixelPoints'); $changed = $true
    Write-Host '      monitor.config.json 의 예전 초기 화면 검사 위치 제거 (0.10.10 기본값 사용)'
  }
  if ($changed) {
    Copy-Item $mon "$mon.backup-$stamp"
    [IO.File]::WriteAllText($mon, ($m | ConvertTo-Json -Depth 6), $utf8)
  }
}
Get-Process | Where-Object { $_.ProcessName -in 'VISTA-Bay-Agent', 'VISTA Bay Agent' } | Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep -Seconds 3
if ($needExe) {
  Copy-Item $exe "$exe.backup-$stamp"
  Copy-Item $tmp $exe -Force
  Write-Host "[3/4] 실행파일 교체 완료 (이전 파일: $exe.backup-$stamp)"
} else { Write-Host '[3/4] 실행파일은 그대로' }
Start-Process $exe -WorkingDirectory (Split-Path $exe)
Write-Host '[4/4] Agent 다시 실행. 완료' -ForegroundColor Green
}
