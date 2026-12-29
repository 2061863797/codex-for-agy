<#
.SYNOPSIS
  在当前解压目录校验并安装或升级 codex-for-agy 原生插件。
.PARAMETER Upgrade
  若本机已安装 codex-for-agy，先卸载旧版本再重新安装当前目录。
.PARAMETER DryRun
  只打印将要执行的命令，不做任何修改。
.PARAMETER AgyPath
  可选，手动指定 agy.exe 可执行文件路径。
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\install.ps1
#>
param(
  [switch]$Upgrade,
  [switch]$DryRun,
  [string]$AgyPath
)
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot

if (-not (Test-Path -LiteralPath (Join-Path $root 'plugin.json') -PathType Leaf) -or
    -not (Test-Path -LiteralPath (Join-Path $root 'dist\index.js') -PathType Leaf)) {
  throw '安装包不完整：请在解压后的插件根目录（包含 plugin.json 与 dist\index.js）中运行本脚本。'
}

$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) { throw '未找到 Node.js。请先安装 Node.js 20 或更高版本。' }
$nodeVersion = (& node --version).Trim()
$nodeMajor = [int](($nodeVersion -replace '^v', '') -split '\.')[0]
if ($nodeMajor -lt 20) { throw "Node.js 版本过低（当前 $nodeVersion），需要 20 或更高版本。" }

if (-not (Get-Command codex -ErrorAction SilentlyContinue)) {
  Write-Warning '未在 PATH 中找到 codex。插件仍可安装，但运行任务前需安装并登录 Codex CLI，或配置 codexPath。'
}

function Resolve-Agy([string]$Explicit) {
  if ($Explicit) {
    if (-not (Test-Path -LiteralPath $Explicit -PathType Leaf)) {
      throw "指定的 -AgyPath 不存在：$Explicit"
    }
    return (Resolve-Path -LiteralPath $Explicit).Path
  }
  if ($env:AGY_PATH) {
    if (-not (Test-Path -LiteralPath $env:AGY_PATH -PathType Leaf)) {
      throw "环境变量 AGY_PATH 指向的文件不存在：$($env:AGY_PATH)"
    }
    return (Resolve-Path -LiteralPath $env:AGY_PATH).Path
  }
  $cmd = Get-Command agy -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  if ($env:LOCALAPPDATA) {
    $fallback = Join-Path $env:LOCALAPPDATA 'agy\bin\agy.exe'
    if (Test-Path -LiteralPath $fallback -PathType Leaf) { return $fallback }
  }
  throw '未找到 agy CLI。请先安装 Antigravity CLI，或通过 -AgyPath / AGY_PATH 指定 agy.exe 路径。'
}

function Invoke-Step([string]$Executable, [string[]]$Arguments) {
  $line = ($Arguments | ForEach-Object { if ($_ -match '\s') { '"' + $_ + '"' } else { $_ } }) -join ' '
  Write-Host ("> $Executable $line")
  if ($DryRun) { return '' }
  $output = & $Executable @Arguments
  if ($LASTEXITCODE -ne 0) { throw "$Executable 执行失败（退出码 $LASTEXITCODE）。" }
  return $output
}

$agy = Resolve-Agy $AgyPath

[void](Invoke-Step $agy @('plugin', 'validate', '--strict', '--json', $root))

if ($DryRun) {
  if ($Upgrade) {
    [void](Invoke-Step $agy @('plugin', 'uninstall', 'codex-for-agy'))
  }
} else {
  $listJson = (& $agy plugin list --json) -join "`n"
  if ($LASTEXITCODE -ne 0) { throw "agy plugin list --json 执行失败（退出码 $LASTEXITCODE）。" }
  $parsed = if ($listJson -and $listJson.Trim()) { $listJson | ConvertFrom-Json } else { @() }
  $plugins = @($parsed)
  if ($plugins | Where-Object { $_.name -eq 'codex-for-agy' }) {
    if (-not $Upgrade) {
      throw '已安装 codex-for-agy。如需覆盖升级，请附加 -Upgrade 参数，或先运行：agy plugin uninstall codex-for-agy'
    }
    [void](Invoke-Step $agy @('plugin', 'uninstall', 'codex-for-agy'))
  }
}

[void](Invoke-Step $agy @('plugin', 'install', $root))
[void](Invoke-Step $agy @('plugin', 'list', '--json'))

if ($DryRun) {
  Write-Host "`n（DryRun：以上命令未执行）"
} else {
  Write-Host "`n安装完成。请打开新会话，确认 /codex、/codex-完美协作 技能和 MCP 服务各出现一次。"
}
