@echo off
cd /d "%~dp0"
git add -A
git status
echo.
set /p msg="Commit-Nachricht (Enter fuer 'update'): "
if "%msg%"=="" set msg=update
git commit -m "%msg%"
git push origin master
echo.
echo Fertig! Druecke eine Taste...
pause >nul
