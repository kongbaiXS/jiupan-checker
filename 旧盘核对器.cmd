@echo off
cd /d "%~dp0"
if not exist "src\main.mjs" goto zip
if exist "runtime\node.exe" goto bundled
where node >nul 2>nul || (start "" "%~dp0web\need-node.html" & exit /b 1)
node --no-warnings src\main.mjs
goto done
:bundled
runtime\node.exe --no-warnings src\main.mjs
:done
if errorlevel 1 pause
exit /b
:zip
chcp 65001 >nul
echo Please extract the whole ZIP first, then run this file from the extracted folder.
echo 请先把压缩包全部解压，再到解压出来的文件夹里双击它。
pause
