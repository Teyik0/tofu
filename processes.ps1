param([string]$Mode = "list")
$window = @(Get-Process | Where-Object { $_.MainWindowTitle -eq "Tofu" })
$own = @(Get-CimInstance Win32_Process | Where-Object {
  $_.Name -notin @("powershell.exe", "pwsh.exe") -and
  (("$($_.ExecutablePath) $($_.CommandLine)" -match "app\.tofu\.torrents") -or ($window.Id -contains $_.ProcessId))
})
if ($Mode -eq "close") { $window | ForEach-Object { [void]$_.CloseMainWindow() } }
elseif ($Mode -eq "kill") { $own | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue } }
elseif ($Mode -eq "all") {
  Get-CimInstance Win32_Process | Where-Object { "$($_.Name) $($_.ExecutablePath) $($_.CommandLine)" -match "tofu|bun|launcher|webview" } |
    ForEach-Object { "$($_.ProcessId) <- $($_.ParentProcessId) $($_.Name) | $($_.ExecutablePath) | $($_.CommandLine)" }
}
elseif ($Mode -eq "details") {
  $own | ForEach-Object {
    $ms = 0
    if ($_.CreationDate) {
      try { $ms = ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } catch { $ms = 0 }
    }
    "$($_.ProcessId)|$($_.Name)|$($_.ExecutablePath)|$ms"
  }
}
else { $own | ForEach-Object { "$($_.ProcessId) $($_.Name) $($_.ExecutablePath)" } }
