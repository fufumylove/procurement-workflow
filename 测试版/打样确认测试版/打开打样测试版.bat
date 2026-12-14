@echo off
setlocal
cd /d "%~dp0"
if exist "app\python\pythonw.exe" goto run
chcp 936 >nul
echo.
echo   请先把压缩包整个解压出来（例如解压到桌面），再双击「打开打样测试版」。
echo   现在找不到程序文件，可能是直接在压缩包里打开的。
echo.
pause
exit /b 1
:run
start "" "app\python\pythonw.exe" "app\server\kit_server.py" open
exit /b 0
