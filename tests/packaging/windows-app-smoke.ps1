param(
  [Parameter(Mandatory)][string]$Executable,
  [Parameter(Mandatory)][string]$ProfileDirectory,
  [ValidateRange(0,3600)][int]$ObserveSeconds = 0,
  [string]$ResourceReport
)

$ErrorActionPreference = 'Stop'
$env:FORGE_USER_DATA_DIR = (Resolve-Path -LiteralPath $ProfileDirectory).Path
$app = Start-Process -FilePath (Resolve-Path -LiteralPath $Executable).Path -PassThru -WindowStyle Hidden
$log = Join-Path $env:FORGE_USER_DATA_DIR 'electron-debug.log'
$samples = [System.Collections.Generic.List[object]]::new()
try {
  $deadline = [DateTime]::UtcNow.AddSeconds(90)
  do {
    Start-Sleep -Milliseconds 250
    $app.Refresh()
    if ($app.HasExited) { throw "QA app exited before its window was ready (code $($app.ExitCode))" }
    $loaded = (Test-Path -LiteralPath $log) -and
      (Select-String -LiteralPath $log -SimpleMatch 'webContents did-finish-load' -Quiet)
  } until (($loaded -and $app.MainWindowHandle -ne 0) -or [DateTime]::UtcNow -ge $deadline)
  if (!$loaded -or $app.MainWindowHandle -eq 0) { throw 'QA renderer did not finish loading' }

  if ($ObserveSeconds -gt 0) {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
      $app.Refresh()
      if ($app.HasExited) { throw 'QA app exited during observation' }
      $tree = @(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId)
      $ids = @($app.Id)
      do {
        $children = @($tree | Where-Object { $ids -contains $_.ParentProcessId -and $ids -notcontains $_.ProcessId } |
          Select-Object -ExpandProperty ProcessId)
        $ids += $children
      } while ($children.Count -gt 0)
      $processes = @(Get-Process -Id $ids -ErrorAction SilentlyContinue)
      $samples.Add([pscustomobject]@{
        seconds = [Math]::Round($timer.Elapsed.TotalSeconds, 1)
        responsive = $app.Responding
        processes = $processes.Count
        privateBytes = ($processes | Measure-Object PrivateMemorySize64 -Sum).Sum
        handles = ($processes | Measure-Object HandleCount -Sum).Sum
      })
      $remaining = $ObserveSeconds - $timer.Elapsed.TotalSeconds
      if ($remaining -gt 0) { Start-Sleep -Milliseconds ([int](1000 * [Math]::Min(10, $remaining))) }
    } while ($timer.Elapsed.TotalSeconds -lt $ObserveSeconds)
  }
  if (!$app.CloseMainWindow() -or !$app.WaitForExit(45000)) { throw 'QA app did not close on window close' }
  if ($app.ExitCode -ne 0) { throw "QA app closed with code $($app.ExitCode)" }
} finally {
  if ($ResourceReport) { ConvertTo-Json -InputObject $samples.ToArray() | Set-Content -LiteralPath $ResourceReport -Encoding UTF8 }
  if (!$app.HasExited) { $app.Kill(); $app.WaitForExit(10000) | Out-Null }
}
