# dsh-armor-supreme / tools/uninstall.ps1  (ASCII only, thin delegate)
# Usage:  uninstall.cmd [-ProfileDir <dir>] [-Purge]
#
# Kept as a separate file for muscle memory only: all logic (profile auto-detect,
# junction-safe removal, .bak backup, exit codes) lives in install.ps1 -Uninstall,
# so there is exactly one implementation to keep correct.

param(
    [string]$ProfileDir = '',
    [string]$DshHome = '',
    [switch]$Purge,
    [switch]$NoPause
)

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$impl = Join-Path $here 'install.ps1'
if (-not (Test-Path -LiteralPath $impl)) {
    Write-Host '[fail] install.ps1 not found next to uninstall.ps1' -ForegroundColor Red
    if (-not $NoPause) { Write-Host 'Press Enter to close...'; Read-Host | Out-Null }
    exit 1
}

$argvList = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $impl, '-Uninstall')
if ($ProfileDir) { $argvList += @('-ProfileDir', $ProfileDir) }
if ($DshHome)    { $argvList += @('-DshHome', $DshHome) }
if ($Purge)      { $argvList += '-Purge' }

& powershell.exe @argvList
$rc = $LASTEXITCODE
if (-not $NoPause) {
    Write-Host ''
    Write-Host "Exit code: $rc" -ForegroundColor $(if ($rc -eq 0) { 'Green' } else { 'Yellow' })
    Write-Host 'Press Enter to close...'
    Read-Host | Out-Null
}
exit $rc