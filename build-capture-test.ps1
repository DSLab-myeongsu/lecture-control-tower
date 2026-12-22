param([switch]$ExtensionOnly, [switch]$UnifiedLocal)
$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot
# npm list redacts UUID-looking paths, which prevents vsce from finding files.
$stage = Join-Path $PSScriptRoot "student-extension\build\preview-$PID-$(Get-Date -Format HHmmssfff)"
if (!(Get-Command npm.cmd -ErrorAction SilentlyContinue) -and (Test-Path "$env:LOCALAPPDATA\floating-demo-tools\bin\npm.cmd")) {
  $env:PATH = "$env:LOCALAPPDATA\floating-demo-tools\bin;$env:PATH"
}
$vsce = Join-Path $PSScriptRoot 'student-extension\node_modules\@vscode\vsce\vsce'
$target = Join-Path $PSScriptRoot 'student-extension\dist'
New-Item -ItemType Directory -Force -Path $stage,$target | Out-Null
foreach ($item in @('src','README.md','LICENSE','.vscodeignore','package.json')) {
  Copy-Item -LiteralPath "student-extension\$item" -Destination $stage -Recurse
}
Push-Location -LiteralPath $stage
try {
  $manifest = Get-Content -Raw -Encoding utf8 package.json | ConvertFrom-Json
  $manifest.contributes.configuration.properties.'lectureControl.floatingAuto'.default = $true
  if (!$UnifiedLocal) {
    $manifest.contributes.configuration.properties.'lectureControl.serverUrl'.default = 'http://127.0.0.1:3100'
    $manifest.displayName = 'Lecture Control Student (Test 3100)'
  }
  [IO.File]::WriteAllText((Join-Path $stage 'package.json'), ($manifest | ConvertTo-Json -Depth 20), [Text.UTF8Encoding]::new($false))
  foreach ($dep in $manifest.dependencies.PSObject.Properties) {
    if ($dep.Name -ne 'ws') { throw "Unreviewed runtime dependency: $($dep.Name)" }
    $source = Join-Path $PSScriptRoot "student-extension\node_modules\ws"
    $installed = Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $source 'package.json') | ConvertFrom-Json
    if ($installed.version -ne $dep.Value) { throw "Run npm install in student-extension first." }
    New-Item -ItemType Directory -Force -Path 'node_modules' | Out-Null
    Copy-Item -LiteralPath $source -Destination 'node_modules\ws' -Recurse
  }
  $packageName = if ($UnifiedLocal) { 'lecture-control-student' } else { 'lecture-control-student-test' }
  $package = Join-Path $target "$packageName-$($manifest.version).vsix"
  node $vsce package --out $package
  if ($LASTEXITCODE) { throw 'VSIX build failed' }
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $zip = [IO.Compression.ZipFile]::OpenRead($package)
  try {
    foreach ($entry in @('extension/node_modules/ws/index.js','extension/src/network/floatingSession.js')) {
      if (!$zip.GetEntry($entry)) { throw "Incomplete VSIX: $entry" }
    }
  } finally { $zip.Dispose() }
} finally { Pop-Location }
if ($ExtensionOnly) { return }
Push-Location floating-client
try {
  $exeName = if ($UnifiedLocal) { "LectureHelper-Local-$($manifest.version)" } else { 'LectureHelper-Test' }
  $runtimeOptions = if ($UnifiedLocal) { @() } else { @('--runtime-hook', "$($PWD.Path)\preview_env.py") }
  .\.venv\Scripts\python.exe -m PyInstaller --noconfirm --onefile --windowed --name $exeName --specpath build --add-data "$($PWD.Path)\ui:ui" @runtimeOptions --hidden-import webview.platforms.edgechromium --hidden-import webview.platforms.winforms --collect-all webview --collect-data pythonnet window.py
  if ($LASTEXITCODE) { throw 'EXE build failed' }
} finally { Pop-Location }
