@echo off
cd /d "%~dp0"
if not exist .venv\Scripts\python.exe uv venv --python 3.11 .venv
uv pip install --python .venv\Scripts\python.exe -r requirements.txt || exit /b 1
.venv\Scripts\python.exe -m PyInstaller --noconfirm --onefile --windowed --name LectureHelper --specpath build --add-data "%CD%\ui:ui" --hidden-import webview.platforms.edgechromium --hidden-import webview.platforms.winforms --collect-all webview --collect-data pythonnet window.py
