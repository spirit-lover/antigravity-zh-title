param(
  [switch]$DryRun,
  [switch]$Uninstall,
  [switch]$PurgeData,
  [string]$Target
)

$scriptPath = Join-Path $PSScriptRoot "install.mjs"
$nodeArgs = @($scriptPath)
if ($DryRun) { $nodeArgs += "--dry-run" }
if ($Uninstall) { $nodeArgs += "--uninstall" }
if ($PurgeData) { $nodeArgs += "--purge-data" }
if ($Target) { $nodeArgs += @("--target", $Target) }

& node @nodeArgs
exit $LASTEXITCODE
