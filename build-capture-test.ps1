$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot
$stage = Join-Path $PSScriptRoot "student-extension\build\preview-$([Guid]::NewGuid())"
$vsce = Join-Path $PSScriptRoot 'student-extension\node_modules\@vscode\vsce\vsce'
$target = Join-Path $PSScriptRoot 'student-extension\dist'
New-Item -ItemType Directory -Force -Path $stage,$target | Out-Null
foreach ($item in @('src','README.md','.vscodeignore','package.json')) {
  Copy-Item -LiteralPath "student-extension\$item" -Destination $stage -Recurse
}
Push-Location -LiteralPath $stage
try {
  $manifest = Get-Content -Raw -Encoding utf8 package.json | ConvertFrom-Json
  $manifest.contributes.configuration.properties.'lectureControl.serverUrl'.default = 'http://127.0.0.1:3100'
  $manifest.displayName = 'Lecture Control Student (Test 3100)'
  [IO.File]::WriteAllText((Join-Path $stage 'package.json'), ($manifest | ConvertTo-Json -Depth 20), [Text.UTF8Encoding]::new($false))
  if ($manifest.dependencies) { throw "Include runtime dependencies before packaging." }
  node $vsce package --no-dependencies --out (Join-Path $target "lecture-control-student-test-$($manifest.version).vsix")
  if ($LASTEXITCODE) { throw 'VSIX build failed' }
} finally { Pop-Location }
if ($args -contains '-ExtensionOnly') { return }
Push-Location floating-client
try {
  .\.venv\Scripts\python.exe -m PyInstaller --noconfirm --onefile --windowed --name LectureHelper-Test --specpath build --add-data "$($PWD.Path)\ui:ui" --runtime-hook "$($PWD.Path)\preview_env.py" --hidden-import webview.platforms.edgechromium --hidden-import webview.platforms.winforms --collect-all webview --collect-data pythonnet window.py
  if ($LASTEXITCODE) { throw 'EXE build failed' }
} finally { Pop-Location }
