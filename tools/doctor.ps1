# doctor.ps1 -- diagnose "this turn failed" errors after a DSH upgrade.
#
# Symptom it targets (and its close relatives):
#   Cannot read properties of undefined (reading 'kind')
#   Cannot read properties of undefined (reading 'length')
#   Cannot read properties of undefined (reading 'messages')
#
# Why this happens
#   The host runs every plugin's agent/pre-step listener as a waterfall:
#       decision = await next()
#       if (decision.kind !== 'enter') return decision
#   The host does not test `decision` for undefined. If any listener in the
#   chain returns undefined (or returns the payload it was given, which has no
#   `kind`), the next reader throws and the whole turn dies with that message.
#   An upgrade changes listener order, listener count, or the shape the host
#   hands to plugins, so a plugin that used to be harmless starts returning
#   undefined.
#
# What this script does (read only unless you pass -Disable)
#   1. Finds every DSH profile on this machine.
#   2. Prints the host core version, every installed plugin, and any peer
#      version mismatch (a plugin built for an older core is the usual suspect).
#   3. Scans plugin sources for agent/pre-step listeners and flags the ones that
#      read decision.kind without a guard.
#   4. Greps the harness log for the error text and prints the surrounding lines.
#   5. Ranks suspects and prints the fix.
#
# Usage
#   powershell -ExecutionPolicy Bypass -File tools\doctor.ps1
#   powershell -ExecutionPolicy Bypass -File tools\doctor.ps1 -Logs
#   powershell -ExecutionPolicy Bypass -File tools\doctor.ps1 -Disable dsh-gungnir
#   powershell -ExecutionPolicy Bypass -File tools\doctor.ps1 -ProfileDir "C:\...\profiles\web"
#
# Pure ASCII on purpose: Windows PowerShell 5.1 mis-parses UTF-8 without a BOM.

[CmdletBinding()]
param(
  [string]$ProfileDir = '',
  [string]$DshHome = '',
  [string]$Disable = '',
  [switch]$Logs,
  [switch]$Json
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0

# ------------------------------------------------------------------ helpers

function Write-Head([string]$text) {
  Write-Host ''
  Write-Host ('=' * 74) -ForegroundColor DarkGray
  Write-Host $text -ForegroundColor Cyan
  Write-Host ('=' * 74) -ForegroundColor DarkGray
}

function Write-Item([string]$label, [string]$value, [string]$color = 'Gray') {
  Write-Host ('  {0,-26} {1}' -f $label, $value) -ForegroundColor $color
}

function Read-JsonFile([string]$path) {
  if (-not (Test-Path -LiteralPath $path)) { return $null }
  try {
    return (Get-Content -LiteralPath $path -Raw -Encoding UTF8 | ConvertFrom-Json)
  } catch {
    return $null
  }
}

function Get-PkgVersion([string]$dir) {
  $pkg = Read-JsonFile (Join-Path $dir 'package.json')
  if ($null -eq $pkg) { return '' }
  return [string]$pkg.version
}

# Candidate roots that can hold a DSH harness home.
function Get-HarnessRoots([string]$explicit) {
  $roots = New-Object System.Collections.ArrayList
  if ($explicit -ne '' -and (Test-Path -LiteralPath $explicit)) {
    [void]$roots.Add((Resolve-Path -LiteralPath $explicit).Path)
    return ,$roots
  }
  $seen = @{}
  foreach ($envName in @('DSH_HOME', 'DSH_PROFILE_DIR')) {
    $v = [Environment]::GetEnvironmentVariable($envName)
    if ($v -and (Test-Path -LiteralPath $v)) {
      $root = $v
      if ($envName -eq 'DSH_PROFILE_DIR') { $root = Split-Path -Parent (Split-Path -Parent $v) }
      if (-not $seen.ContainsKey($root)) { $seen[$root] = 1; [void]$roots.Add($root) }
    }
  }
  foreach ($base in @($env:APPDATA, $env:LOCALAPPDATA)) {
    if (-not $base) { continue }
    foreach ($name in @('dsh-desktop\harness', 'dsh-desktop', 'dsh-harness', 'dsh')) {
      $p = Join-Path $base $name
      if ((Test-Path -LiteralPath $p) -and -not $seen.ContainsKey($p)) { $seen[$p] = 1; [void]$roots.Add($p) }
    }
  }
  $userProfile = [Environment]::GetFolderPath('UserProfile')
  foreach ($name in @('.dsh', 'dsh-home', 'dsh')) {
    if (-not $userProfile) { continue }
    $p = Join-Path $userProfile $name
    if ((Test-Path -LiteralPath $p) -and -not $seen.ContainsKey($p)) { $seen[$p] = 1; [void]$roots.Add($p) }
  }
  return ,$roots
}

# Every directory that looks like a profile (has package.json + cordis.patch.yml).
function Get-Profiles([string]$explicitProfile, [string]$explicitHome) {
  $out = New-Object System.Collections.ArrayList
  if ($explicitProfile -ne '') {
    if (Test-Path -LiteralPath $explicitProfile) {
      [void]$out.Add((Resolve-Path -LiteralPath $explicitProfile).Path)
    }
    return ,$out
  }
  foreach ($root in (Get-HarnessRoots $explicitHome)) {
    $profilesRoot = Join-Path $root 'profiles'
    if (-not (Test-Path -LiteralPath $profilesRoot)) { continue }
    foreach ($dir in (Get-ChildItem -LiteralPath $profilesRoot -Directory -ErrorAction SilentlyContinue)) {
      if (Test-Path -LiteralPath (Join-Path $dir.FullName 'package.json')) {
        [void]$out.Add($dir.FullName)
      }
    }
  }
  return ,$out
}

# Score a profile: the one DSH is actually running scores highest.
function Get-ProfileScore([string]$dir) {
  $score = 0
  $leaf = Split-Path -Leaf $dir
  if ($leaf -eq 'web') { $score += 40 }
  elseif ($leaf -eq 'desktop') { $score += 20 }
  if ($dir -like '*dsh-desktop*harness*profiles*') { $score += 25 }
  if ($dir -like '*Roaming*') { $score += 30 }
  if ($dir -like '*Local*') { $score += 10 }
  if ($leaf -match 'safe-mode|broken|test|temp|bak') { $score -= 100 }
  $patch = Join-Path $dir 'cordis.patch.yml'
  if (Test-Path -LiteralPath $patch) { $score += 5 }
  $nodeModules = Join-Path $dir 'node_modules'
  if (Test-Path -LiteralPath $nodeModules) {
    $count = (Get-ChildItem -LiteralPath $nodeModules -Directory -ErrorAction SilentlyContinue).Count
    if ($count -gt 0) { $score += [Math]::Min(20, $count) }
  }
  return $score
}

# The DSH Desktop install dir (holds resources\app and resources\app.asar).
function Find-DesktopApp([string]$hint) {
  $candidates = New-Object System.Collections.ArrayList
  if ($hint) { [void]$candidates.Add($hint) }
  foreach ($drive in @('C:', 'D:', 'E:', 'F:')) {
    foreach ($sub in @('ds\DSH Desktop', 'DSH Desktop', 'Program Files\DSH Desktop', 'Program Files (x86)\DSH Desktop')) {
      [void]$candidates.Add((Join-Path $drive "$sub\resources"))
    }
  }
  foreach ($c in $candidates) {
    if (-not (Test-Path -LiteralPath $c)) { continue }
    $app = Join-Path $c 'app'
    $asar = Join-Path $c 'app.asar'
    if (Test-Path -LiteralPath $app) { return @{ dir = $app; asar = $asar; kind = 'unpacked' } }
    if (Test-Path -LiteralPath $asar) { return @{ dir = ''; asar = $asar; kind = 'asar' } }
  }
  return $null
}

# Version of @deepseek-ai/dsh-agent shipped with the host.
function Get-HostCoreVersion($desktop) {
  if ($null -eq $desktop) { return '' }
  if ($desktop.dir -ne '') {
    $p = Join-Path $desktop.dir 'node_modules\@deepseek-ai\dsh-agent\package.json'
    $v = Get-PkgVersion (Split-Path -Parent $p)
    if ($v -ne '') { return $v }
  }
  return ''
}

# Plugins in a profile: every dependency that also exists in node_modules.
function Get-Plugins([string]$profileDir) {
  $pkg = Read-JsonFile (Join-Path $profileDir 'package.json')
  if ($null -eq $pkg) { return @() }
  $list = New-Object System.Collections.ArrayList
  $deps = $null
  if ($pkg.PSObject.Properties.Name -contains 'dependencies') { $deps = $pkg.dependencies }
  if ($null -eq $deps) { return @() }
  foreach ($prop in $deps.PSObject.Properties) {
    $name = $prop.Name
    if (-not ($name -like 'dsh*' -or $name -like '*dsh*')) { continue }
    $dir = Join-Path $profileDir ("node_modules\" + $name)
    $version = ''
    if (Test-Path -LiteralPath $dir) { $version = Get-PkgVersion $dir }
    $peer = ''
    $peerPkg = Read-JsonFile (Join-Path $dir 'package.json')
    if ($null -ne $peerPkg -and $peerPkg.PSObject.Properties.Name -contains 'peerDependencies' -and $null -ne $peerPkg.peerDependencies) {
      foreach ($pp in $peerPkg.peerDependencies.PSObject.Properties) {
        # Only the core agent packages matter here: a peer range on some other
        # @deepseek-ai/* helper says nothing about host compatibility.
        if ($pp.Name -match 'dsh-agent|dsh-core|dsh-runtime|dsh-harness') { $peer = [string]$pp.Value; break }
      }
    }
    [void]$list.Add([pscustomobject]@{
      name = $name
      version = $version
      dir = $dir
      spec = [string]$prop.Value
      peer = $peer
      present = (Test-Path -LiteralPath $dir)
    })
  }
  return $list
}

# agent/pre-step listeners plus whether decision.kind is read without a guard.
function Get-HookSites([string]$pluginDir) {
  $sites = New-Object System.Collections.ArrayList
  if (-not (Test-Path -LiteralPath $pluginDir)) { return $sites }
  # The plugin itself lives under node_modules, so the exclusion has to be
  # relative to the plugin dir -- filtering on '\node_modules\' would drop
  # every file and report zero listeners for every plugin.
  $nested = Join-Path $pluginDir 'node_modules'
  # Shipped code only: a fixture under test/ that mentions agent/pre-step says
  # nothing about what the plugin registers at runtime.
  $skip = '\\(test|tests|__tests__|spec|eval|docs?|examples?|fixtures|bench|scripts)\\|\\\.git\\'
  $files = Get-ChildItem -LiteralPath $pluginDir -Recurse -File -ErrorAction SilentlyContinue |
    Where-Object {
      -not $_.FullName.StartsWith($nested, [StringComparison]::OrdinalIgnoreCase) -and
      $_.FullName -notmatch $skip -and
      $_.Length -lt 4MB -and
      ($_.Extension -eq '.js' -or $_.Extension -eq '.mjs' -or $_.Extension -eq '.cjs')
    }
  foreach ($file in $files) {
    $lines = @()
    try { $lines = @(Get-Content -LiteralPath $file.FullName -Encoding UTF8 -ErrorAction Stop) } catch { continue }
    for ($i = 0; $i -lt $lines.Count; $i++) {
      $line = $lines[$i]
      if ($line -notmatch 'agent/pre-step') { continue }
      # Only a call site registers a listener; a mention in a comment does not.
      if ($line -notmatch '\.(on|once|onAny|addListener|prependListener)\s*\(' -and $line -notmatch '\bonAny\s*\(') { continue }
      $rel = $file.FullName.Substring($pluginDir.Length).TrimStart('\')
      # The listener body runs from here to the next registration in this file.
      # Anything that reads decision.kind inside that span belongs to this listener.
      $limit = $lines.Count - 1
      for ($j = $i + 1; $j -lt $lines.Count; $j++) {
        if ($lines[$j] -match 'agent/pre-step') { $limit = $j - 1; break }
      }
      $reads = New-Object System.Collections.ArrayList
      $guarded = $true
      $guardFound = $false
      for ($j = $i; $j -le $limit; $j++) {
        $probe = $lines[$j]
        if ($probe -match '!\s*decision' -or $probe -match 'decision\s*\?' -or $probe -match 'decision\s*&&' -or $probe -match 'typeof\s+decision' -or $probe -match 'decision\s*===?\s*(undefined|null)' -or $probe -match 'decision\s*!==?\s*(undefined|null)') {
          $guardFound = $true
        }
        if ($probe -match 'decision\s*\.\s*kind') { [void]$reads.Add($j + 1) }
      }
      if ($reads.Count -gt 0 -and -not $guardFound) { $guarded = $false }
      # A listener that can hand undefined back to the host is a second, independent bug.
      $returnsVoid = $false
      for ($j = $i; $j -le $limit; $j++) {
        if ($lines[$j] -match 'return\s+undefined\b' -or $lines[$j] -match 'return\s*;') { $returnsVoid = $true; break }
      }
      [void]$sites.Add([pscustomobject]@{
        file = $rel
        line = $i + 1
        text = $line.Trim()
        guarded = $guarded
        readAt = (($reads | ForEach-Object { '{0}:{1}' -f $rel, $_ }) -join ', ')
        returnsVoid = $returnsVoid
      })
    }
  }
  return $sites
}

# Count + sample occurrences of an error string in the harness logs.
function Search-Logs([string]$harnessRoot, [string[]]$patterns) {
  $hits = New-Object System.Collections.ArrayList
  if (-not (Test-Path -LiteralPath $harnessRoot)) { return $hits }
  $files = @()
  foreach ($name in @('harness.log', 'boot.log')) {
    $p = Join-Path $harnessRoot $name
    if (Test-Path -LiteralPath $p) { $files += $p }
  }
  $logsDir = Join-Path $harnessRoot 'logs'
  if (Test-Path -LiteralPath $logsDir) {
    $files += (Get-ChildItem -LiteralPath $logsDir -File -Filter *.log -ErrorAction SilentlyContinue | ForEach-Object { $_.FullName })
  }
  foreach ($file in $files) {
    $lines = @()
    try { $lines = Get-Content -LiteralPath $file -Encoding UTF8 -ErrorAction Stop } catch { continue }
    for ($i = 0; $i -lt $lines.Count; $i++) {
      $line = $lines[$i]
      $matched = $false
      foreach ($pat in $patterns) { if ($line -match $pat) { $matched = $true; break } }
      if (-not $matched) { continue }
      $start = [Math]::Max(0, $i - 2)
      $end = [Math]::Min($lines.Count - 1, $i + 3)
      $ctx = @()
      for ($j = $start; $j -le $end; $j++) { $ctx += $lines[$j] }
      [void]$hits.Add([pscustomobject]@{
        file = (Split-Path -Leaf $file)
        line = $i + 1
        text = $line.Trim()
        context = $ctx
      })
      if ($hits.Count -ge 40) { return $hits }
    }
  }
  return $hits
}

# Remove a package from dsh.profile.bundles (keeps the dependency so it is easy
# to turn back on). Writes a .bak-armor-<ts> copy first.
function Disable-Plugin([string]$profileDir, [string]$name) {
  $path = Join-Path $profileDir 'package.json'
  if (-not (Test-Path -LiteralPath $path)) { throw "package.json not found: $path" }
  $raw = Get-Content -LiteralPath $path -Raw -Encoding UTF8
  $stamp = (Get-Date).ToString('yyyyMMdd-HHmmss')
  Copy-Item -LiteralPath $path -Destination ($path + '.bak-armor-' + $stamp) -Force
  $obj = $raw | ConvertFrom-Json
  $removed = 0
  if ($obj.PSObject.Properties.Name -contains 'dsh' -and $null -ne $obj.dsh -and $obj.dsh.PSObject.Properties.Name -contains 'profile') {
    $prof = $obj.dsh.profile
    if ($prof.PSObject.Properties.Name -contains 'bundles' -and $null -ne $prof.bundles) {
      $kept = @()
      foreach ($b in $prof.bundles) { if ($b -eq $name) { $removed++ } else { $kept += $b } }
      $prof.bundles = $kept
    }
  }
  $json = $obj | ConvertTo-Json -Depth 24
  [System.IO.File]::WriteAllText($path, $json, (New-Object System.Text.UTF8Encoding($false)))
  return $removed
}

# ------------------------------------------------------------------ main

$result = [ordered]@{
  ok = $true
  profiles = @()
  hostCore = ''
  desktop = ''
  suspects = @()
  logHits = @()
  verdict = ''
}

$profiles = Get-Profiles $ProfileDir $DshHome
if ($profiles.Count -eq 0) {
  Write-Host 'No DSH profile found.' -ForegroundColor Red
  Write-Host 'Pass -ProfileDir "C:\Users\<you>\AppData\Roaming\dsh-desktop\harness\profiles\web"' -ForegroundColor Yellow
  exit 2
}

$scored = @()
foreach ($p in $profiles) { $scored += [pscustomobject]@{ dir = $p; score = (Get-ProfileScore $p) } }
$scored = $scored | Sort-Object -Property score -Descending

$desktop = Find-DesktopApp ''
$hostCore = Get-HostCoreVersion $desktop
$result.hostCore = $hostCore
if ($null -ne $desktop) { $result.desktop = $(if ($desktop.dir -ne '') { $desktop.dir } else { $desktop.asar }) }

if (-not $Json) {
  Write-Head 'DSH doctor -- "this turn failed" after an upgrade'
  Write-Item 'host core' $(if ($hostCore -ne '') { $hostCore } else { 'unknown' }) 'White'
  if ($null -ne $desktop) {
    Write-Item 'host loaded from' $(if ($desktop.dir -ne '') { 'resources\app (unpacked)' } else { 'resources\app.asar' })
    if ($desktop.dir -ne '' -and (Test-Path -LiteralPath $desktop.asar)) {
      $asarTime = (Get-Item -LiteralPath $desktop.asar).LastWriteTime
      $appTime = (Get-Item -LiteralPath $desktop.dir).LastWriteTime
      $state = if ($asarTime -gt $appTime) { 'asar is newer -- mixed install' } else { 'ok' }
      Write-Item 'asar vs app dir' ('{0:yyyy-MM-dd} / {1:yyyy-MM-dd} ({2})' -f $asarTime, $appTime, $state) $(if ($state -eq 'ok') { 'Gray' } else { 'Yellow' })
    }
  }
}

$allPlugins = @()
foreach ($entry in $scored) {
  $profileDir = $entry.dir
  $plugins = @(Get-Plugins $profileDir)
  $rows = @()
  foreach ($pl in $plugins) {
    $sites = @(Get-HookSites $pl.dir)
    $pre = @($sites | Where-Object { $_.file -ne '' })
    $unguarded = @($pre | Where-Object { -not $_.guarded })
    $mismatch = $false
    if ($pl.peer -ne '' -and $hostCore -ne '') {
      if ($pl.peer -notmatch [regex]::Escape($hostCore)) { $mismatch = $true }
    }
    $row = [pscustomobject]@{
      profile = $profileDir
      name = $pl.name
      version = $pl.version
      peer = $pl.peer
      peerMismatch = $mismatch
      hooks = $pre.Count
      unguarded = $unguarded.Count
      sites = ($unguarded | ForEach-Object { '{0}:{1}' -f $_.file, $_.line }) -join ', '
      present = $pl.present
    }
    $rows += $row
    $allPlugins += $row
  }
  $result.profiles += [ordered]@{
    dir = $profileDir
    score = $entry.score
    plugins = $rows
  }

  if (-not $Json) {
    Write-Head ('profile  ' + $profileDir)
    Write-Host ('  {0,-34} {1,-10} {2,-16} {3}' -f 'plugin', 'version', 'peer core', 'pre-step') -ForegroundColor DarkGray
    foreach ($r in $rows) {
      if (-not $r.present) {
        Write-Host ('  {0,-34} {1,-10} {2}' -f $r.name, '(missing)', 'dependency declared but not installed') -ForegroundColor DarkYellow
        continue
      }
      $flag = ''
      $color = 'Gray'
      if ($r.unguarded -gt 0) { $flag = '  <== reads decision.kind without a guard (the crash site)'; $color = 'Red' }
      elseif ($r.peerMismatch) { $flag = '  <== peer core mismatch'; $color = 'Yellow' }
      Write-Host ('  {0,-34} {1,-10} {2,-16} {3}{4}' -f $r.name, $r.version, $(if ($r.peer -ne '') { $r.peer } else { '-' }), $r.hooks, $flag) -ForegroundColor $color
    }
  }
}

# Suspects: unguarded reads first, then peer mismatch on a pre-step registrant.
$suspects = @()
$seenSuspect = @{}
foreach ($r in $allPlugins) {
  if (-not $r.present) { continue }
  if ($seenSuspect.ContainsKey($r.name)) { continue }
  if ($r.unguarded -gt 0) {
    $seenSuspect[$r.name] = 1
    $suspects += [pscustomobject]@{ name = $r.name; reason = ('reads decision.kind without a guard at ' + $r.sites + ' -- this is where the TypeError surfaces, not necessarily where it starts'); weight = $(if ($r.peerMismatch) { 100 } else { 70 }) }
  } elseif ($r.peerMismatch -and $r.hooks -gt 0) {
    $seenSuspect[$r.name] = 1
    $suspects += [pscustomobject]@{ name = $r.name; reason = ('built for core ' + $r.peer + ', host is ' + $hostCore); weight = 60 }
  }
}
$result.suspects = $suspects

# Log evidence.
$harnessRoots = @()
foreach ($entry in $scored) { $harnessRoots += (Split-Path -Parent (Split-Path -Parent $entry.dir)) }
$hits = @()
foreach ($root in ($harnessRoots | Select-Object -Unique)) {
  $hits += Search-Logs $root @("reading 'kind'", 'reading "kind"', "reading 'length'", "reading 'messages'")
}
$result.logHits = $hits

if (-not $Json) {
  if ($hits.Count -gt 0) {
    Write-Head ('log evidence  (' + $hits.Count + ' hit(s))')
    $shown = 0
    foreach ($h in $hits) {
      if ($shown -ge 5) { Write-Host ('  ... ' + ($hits.Count - 5) + ' more') -ForegroundColor DarkGray; break }
      Write-Host ('  {0}:{1}' -f $h.file, $h.line) -ForegroundColor Yellow
      foreach ($c in $h.context) { Write-Host ('    ' + $c) -ForegroundColor DarkGray }
      $shown++
    }
  } else {
    Write-Head 'log evidence'
    Write-Host '  no "reading ''kind''" lines in the harness log.' -ForegroundColor Gray
    Write-Host '  The error is thrown per turn and may not be logged; rely on the suspect list below.' -ForegroundColor DarkGray
  }

  Write-Head 'verdict'
  if ($suspects.Count -gt 0) {
    foreach ($s in ($suspects | Sort-Object -Property weight -Descending)) {
      Write-Host ('  * ' + $s.name) -ForegroundColor Red
      Write-Host ('      ' + $s.reason) -ForegroundColor Gray
    }
  } else {
    Write-Host '  no unguarded pre-step listener found in any installed plugin.' -ForegroundColor Yellow
    Write-Host '  Then the chain itself is fine and the throw comes from the host or a plugin' -ForegroundColor Gray
    Write-Host '  whose listener lives inside a bundle you cannot see. Install dsh-armor-supreme' -ForegroundColor Gray
    Write-Host '  >= 2.12.0: its chain guard repairs undefined decisions in front of every other' -ForegroundColor Gray
    Write-Host '  listener and records what it repaired (/armor/api {"op":"chain"}).' -ForegroundColor Gray
  }

  Write-Host ''
  Write-Host '  fix, in order:' -ForegroundColor White
  Write-Host '    1. quit DSH completely (tray icon too), then start it again. An upgrade leaves' -ForegroundColor Gray
  Write-Host '       a stale app.asar next to a new app dir and plugins load from both.' -ForegroundColor Gray
  Write-Host '    2. dsh-armor-supreme >= 2.12.0 turns the crash into a recorded repair:' -ForegroundColor Gray
  Write-Host '       tools\install.ps1  ->  /armor/api {"op":"chain"} shows repairs and the shape.' -ForegroundColor Gray
  Write-Host '    3. still failing? disable the top suspect and retry one turn:' -ForegroundColor Gray
  if ($suspects.Count -gt 0) {
    $top = ($suspects | Sort-Object -Property weight -Descending | Select-Object -First 1).name
    Write-Host ('       powershell -ExecutionPolicy Bypass -File tools\doctor.ps1 -Disable ' + $top) -ForegroundColor White
  } else {
    Write-Host '       powershell -ExecutionPolicy Bypass -File tools\doctor.ps1 -Disable <package>' -ForegroundColor White
  }
  Write-Host '    4. bisect: disable half of the dsh.* bundles in the profile package.json, one turn each.' -ForegroundColor Gray
}

if ($Disable -ne '') {
  $target = $scored[0].dir
  $removed = Disable-Plugin $target $Disable
  Write-Head ('disabled ' + $Disable)
  if ($removed -gt 0) {
    Write-Host ('  removed ' + $removed + ' bundle entry from ' + (Join-Path $target 'package.json')) -ForegroundColor Green
    Write-Host '  restart DSH, run one turn. Re-enable by restoring the .bak-armor-* file.' -ForegroundColor Gray
  } else {
    Write-Host ('  ' + $Disable + ' was not listed in dsh.profile.bundles -- nothing changed.') -ForegroundColor Yellow
    Write-Host '  If it is loaded through another bundle, remove it from dependencies instead.' -ForegroundColor Gray
  }
}

if ($Json) {
  $result | ConvertTo-Json -Depth 8
}
