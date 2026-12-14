@echo off
setlocal
cd /d "%~dp0"
if not exist "app\python\pythonw.exe" goto missing
start "" "app\python\pythonw.exe" "app\server\kit_server.py" stop
exit /b 0
:missing
chcp 936 >nul
echo.
echo   找不到程序文件。请在解压后的「打样确认测试版」文件夹里双击。
echo.
pause
exit /b 1
