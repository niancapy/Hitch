@echo off
setlocal DisableDelayedExpansion
set "HITCH_CLI_AS_HITCH=1"
"%~dp0..\hitchd.exe" %*
exit /b %errorlevel%
