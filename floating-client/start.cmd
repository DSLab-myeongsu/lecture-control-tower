@echo off
cd /d "%~dp0"
if exist dist\LectureHelper.exe (start "" "dist\LectureHelper.exe") else (.venv\Scripts\python.exe window.py)
