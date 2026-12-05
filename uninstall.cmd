@echo off
rem dsh-armor-supreme / uninstall.cmd  (root launcher)
rem Optional args: -ProfileDir "D:\path\profiles\web"   -Purge
setlocal
cd /d "%~dp0"
set "PS=%~dp0tools\install.ps1"
set "LOG=%~dp0uninstall.log"
if exist "%LOG%" del /q "%LOG%" >nul 2>&1
echo ============================================================
echo  dsh-armor-supreme / uninstall
echo  work dir : %~dp0
echo  log file : %LOG%
echo ============================================================
echo.
if not exist "%PS%" (
  echo [fail] tools\install.ps1 not found next to uninstall.cmd.
  echo        If you are running this from inside the zip, extract it first.
  echo.
  goto END
)
rem -NoPause: this batch already pauses, do not stop twice
powershell -NoProfile -ExecutionPolicy Bypass -File "%PS%" -Uninstall -NoPause %*
set RC=%ERRORLEVEL%
echo.
if "%RC%"=="0" (
  echo [done] exit code 0
) else (
  echo [done] exit code %RC%  -- leftovers were listed above.
  echo        Full log: %LOG%
)
:END
echo.
echo Press any key to close this window...
pause >nul
if "%RC%"=="" set RC=1
exit /b %RC%
