@echo off
rem Launcher used by the "Hankha Print Bridge" scheduled task.
rem
rem It exists for two reasons: the task runs as SYSTEM with nowhere to show output, so the log
rem has to be a file; and the bind address has to be overridable after install without editing
rem the task definition.

setlocal enabledelayedexpansion

set "PRINT_BRIDGE_PORT=9200"
rem Loopback by default: a POS served over https can only reach a bridge on localhost, so a
rem till gains nothing from listening wider. The installer's "serve other terminals" option
rem writes bridge.env to override this.
set "PRINT_BRIDGE_HOST=127.0.0.1"
rem How the bridge knows what is supervising it, without shelling out to schtasks to guess.
rem Read by src/service.ts; the "This computer" card on its page depends on getting this right.
set "PRINT_BRIDGE_MANAGED=scheduled-task"

set "DATADIR=%ProgramData%\Hankha\PrintBridge"
rem The LAN print API (port 9201) is switched by %DATADIR%\lan.json, which the BRIDGE reads itself;
rem this launcher deliberately never creates, edits or deletes it, so a restart, a reboot and an
rem upgrade all keep whatever install.ps1 -LanApi chose.
set "ENVFILE=%DATADIR%\bridge.env"
set "LOGDIR=%DATADIR%\logs"
set "LOGFILE=%LOGDIR%\bridge.log"

if not exist "%LOGDIR%" mkdir "%LOGDIR%" 2>nul

if exist "%ENVFILE%" (
  for /f "usebackq eol=# tokens=1,* delims==" %%A in ("%ENVFILE%") do (
    if not "%%~A"=="" set "%%~A=%%~B"
  )
)

rem Keep one previous log. Without this the file grows for the life of the till, and it is the
rem first thing anyone is asked to send when printing breaks.
if exist "%LOGFILE%" (
  for %%F in ("%LOGFILE%") do if %%~zF GTR 5242880 (
    move /y "%LOGFILE%" "%LOGDIR%\bridge.log.1" >nul 2>&1
  )
)

echo. >> "%LOGFILE%"
echo ==== started %DATE% %TIME% ==== >> "%LOGFILE%"
if exist "%DATADIR%\lan.json" echo lan.json present: the bridge decides from its contents whether to open the LAN print API >> "%LOGFILE%"
rem  --supervise: the bridge runs as a child of a small supervisor in the same exe, which starts it
rem  again whenever it stops for any reason but a deliberate one (exit 0). Task Scheduler's own
rem  restart-on-failure never fired on a till (13 exits in a row in one venue's log), and the task's
rem  5-minute repeat only arms at a real boot. The supervisor writes bridge.log itself (--log) so it
rem  can rotate it while running; anything the runtime prints outside the logger goes to
rem  supervisor.out beside it.
"%~dp0hankha-print-bridge.exe" --supervise --log "%LOGFILE%" >> "%LOGDIR%\supervisor.out" 2>&1
