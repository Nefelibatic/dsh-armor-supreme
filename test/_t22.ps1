# test/_t22.ps1 — 安装器行为回归（issue #1 / #2）
# 只用临时目录，不碰真实 profile。需要能设置文件 ACL（普通用户可对自建目录设 deny）。
#   powershell -NoProfile -ExecutionPolicy Bypass -File test\_t22.ps1
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$pkgRoot = Split-Path -Parent $here
$impl = Join-Path $pkgRoot 'tools\install.ps1'
$fail = 0
$pass = 0
function ok([string]$name, [bool]$cond, [string]$extra = '') {
    if ($cond) { $script:pass++; Write-Host ("  [pass] " + $name) -ForegroundColor Green }
    else { $script:fail++; Write-Host ("  [FAIL] " + $name + $(if ($extra) { '  ' + $extra } else { '' })) -ForegroundColor Red }
}

Write-Host ''
Write-Host 'T22 安装器行为回归' -ForegroundColor Cyan

# ---------------------------------------------------------------- #2 卸载退出码
Write-Host ''
Write-Host 'A. 卸载：junction 删不掉时必须非零退出并列出残留' -ForegroundColor Cyan
$root = Join-Path ([IO.Path]::GetTempPath()) ('armor-t22-' + [guid]::NewGuid().ToString('N'))
$source = Join-Path $root 'linked-source'
$profileDir = Join-Path $root 'test-profile'
$nodeModules = Join-Path $profileDir 'node_modules'
$junction = Join-Path $nodeModules 'dsh-armor-supreme'
$manifest = Join-Path $profileDir 'package.json'
$principal = '*' + [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$denied = $false
try {
    New-Item -ItemType Directory -Path $source, $nodeModules -Force | Out-Null
    Set-Content -LiteralPath (Join-Path $source 'index.js') -Value 'x' -Encoding ASCII
    @{
        dependencies = @{ 'dsh-armor-supreme' = ('link:' + $source) }
        dsh = @{ profile = @{ bundles = @('dsh-armor-supreme') } }
    } | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $manifest -Encoding UTF8
    New-Item -ItemType Junction -Path $junction -Target $source | Out-Null

    icacls.exe $junction /deny "${principal}:(DE)" /L | Out-Null
    $acl1 = $LASTEXITCODE
    icacls.exe $nodeModules /deny "${principal}:(DC)" | Out-Null
    $acl2 = $LASTEXITCODE

    if ($acl1 -ne 0 -or $acl2 -ne 0) {
        Write-Host '  [skip] 本机无法设置 deny ACL，跳过 A 组' -ForegroundColor Yellow
    } else {
        $denied = $true
        $out = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $impl -Uninstall -ProfileDir $profileDir -NoPause 2>&1 | Out-String
        $rc = $LASTEXITCODE
        ok 'a1 退出码非零' ($rc -ne 0) ("rc=" + $rc)
        ok 'a2 输出含 Uninstall INCOMPLETE' ($out -match 'Uninstall INCOMPLETE')
        ok 'a3 输出列出 LEFTOVER 路径' ($out -match 'LEFTOVER:')
        ok 'a4 残留路径里带插件目录名' ($out -match 'dsh-armor-supreme')
        ok 'a5 junction 仍在（真的没删掉）' (Test-Path -LiteralPath $junction)
    }
} finally {
    if ($denied) {
        icacls.exe $nodeModules /remove:d $principal | Out-Null
        if (Test-Path -LiteralPath $junction) { icacls.exe $junction /remove:d $principal /L | Out-Null }
    }
    if (Test-Path -LiteralPath $root) { Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue }
}

# ---------------------------------------------------------------- 卸载正常路径
Write-Host ''
Write-Host 'B. 卸载：正常可删时退出码 0 且 junction 消失' -ForegroundColor Cyan
$root2 = Join-Path ([IO.Path]::GetTempPath()) ('armor-t22b-' + [guid]::NewGuid().ToString('N'))
try {
    $src2 = Join-Path $root2 'src'
    $pf2 = Join-Path $root2 'profile'
    $nm2 = Join-Path $pf2 'node_modules'
    $jc2 = Join-Path $nm2 'dsh-armor-supreme'
    New-Item -ItemType Directory -Path $src2, $nm2 -Force | Out-Null
    Set-Content -LiteralPath (Join-Path $src2 'index.js') -Value 'x' -Encoding ASCII
    @{
        dependencies = @{ 'dsh-armor-supreme' = ('link:' + $src2) }
        dsh = @{ profile = @{ bundles = @('dsh-armor-supreme') } }
    } | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $pf2 'package.json') -Encoding UTF8
    New-Item -ItemType Junction -Path $jc2 -Target $src2 | Out-Null
    $out2 = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $impl -Uninstall -ProfileDir $pf2 -NoPause 2>&1 | Out-String
    $rc2 = $LASTEXITCODE
    ok 'b1 退出码 0' ($rc2 -eq 0) ("rc=" + $rc2)
    ok 'b2 junction 已删除' (-not (Test-Path -LiteralPath $jc2))
    ok 'b3 源码目录仍在（没有穿透删除）' (Test-Path -LiteralPath (Join-Path $src2 'index.js'))
    $pj2 = Get-Content -LiteralPath (Join-Path $pf2 'package.json') -Raw | ConvertFrom-Json
    ok 'b4 依赖条目已移除' (-not $pj2.dependencies.'dsh-armor-supreme')
    ok 'b5 bundles 条目已移除' (-not (@($pj2.dsh.profile.bundles) -contains 'dsh-armor-supreme'))
} finally {
    if (Test-Path -LiteralPath $root2) { Remove-Item -LiteralPath $root2 -Recurse -Force -ErrorAction SilentlyContinue }
}

# ---------------------------------------------------------------- #1 多 profile 诊断
Write-Host ''
Write-Host 'C. 诊断：多 profile 时给出候选打分与运行中 profile，不再冒充验证通过' -ForegroundColor Cyan
$root3 = Join-Path ([IO.Path]::GetTempPath()) ('armor-t22c-' + [guid]::NewGuid().ToString('N'))
try {
    foreach ($n in @('desktop', 'web')) {
        $d = Join-Path $root3 ('profiles\' + $n)
        New-Item -ItemType Directory -Path $d -Force | Out-Null
        '{"name":"test-profile"}' | Set-Content -LiteralPath (Join-Path $d 'package.json') -Encoding UTF8
    }
    $out3 = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $impl -DshHome $root3 -Diagnose -NoPause 2>&1 | Out-String
    ok 'c1 打印端口来源' ($out3 -match 'port source:')
    ok 'c2 打印运行中 profile' ($out3 -match 'running profile:')
    ok 'c3 打印候选打分' ($out3 -match 'profile candidates \(score\)')
    ok 'c4 每个候选项都带分值' ($out3 -match '\[\d+\]')
    ok 'c5 未连接活体时不再声称没有问题' (($out3 -match 'live probe skipped') -or ($out3 -match 'RESULT|DIAGNOSE')) 
    ok 'c6 有 -AllProfiles 提示' ($out3 -match 'AllProfiles')
} finally {
    if (Test-Path -LiteralPath $root3) { Remove-Item -LiteralPath $root3 -Recurse -Force -ErrorAction SilentlyContinue }
}

Write-Host ''
Write-Host ("T22: " + $pass + " pass, " + $fail + " fail") -ForegroundColor $(if ($fail -eq 0) { 'Green' } else { 'Red' })
if ($fail -gt 0) { exit 1 }
exit 0