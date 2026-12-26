@echo off
setlocal DisableDelayedExpansion
title Inventory PR Camera AI
pushd "%~dp0" || exit /b 1
powershell.exe -NoProfile -NonInteractive -Command ^
  "$ErrorActionPreference = 'Stop';" ^
  "$nodes = @(Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source);" ^
  "$nodes += Join-Path $env:USERPROFILE '.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe';" ^
  "$packages = 'HKCU:\Software\Classes\Local Settings\Software\Microsoft\Windows\CurrentVersion\AppModel\Repository\Packages';" ^
  "foreach ($pkg in (Get-ChildItem -Path ($packages + '\OpenAI.CodexPrimaryRuntime*') -ErrorAction SilentlyContinue)) {" ^
  "  $root = Get-ItemPropertyValue -LiteralPath $pkg.PSPath -Name PackageRootFolder -ErrorAction SilentlyContinue;" ^
  "  if ($root) { $nodes += Join-Path $root 'dependencies\node\bin\node.exe' }" ^
  "};" ^
  "foreach ($node in $nodes) {" ^
  "  if (Test-Path -LiteralPath $node -PathType Leaf) {" ^
  "    $ver = & $node -p process.versions.node;" ^
  "    if ($ver -and [version]$ver -ge [version]'22.14.0') { & $node '.\tools\label-pc.cjs'; exit $LASTEXITCODE }" ^
  "  }" ^
  "};" ^
  "Write-Host 'Camera AI needs Node.js 22.14 or newer. The Codex desktop runtime is also supported.'; exit 1"
set "result=%ERRORLEVEL%"
popd
if not "%result%"=="0" pause
exit /b %result%
