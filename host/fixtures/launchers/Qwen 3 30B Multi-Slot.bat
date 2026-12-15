@echo off
setlocal
rem Old setup left as comment: llama-server.exe --port 1111 --ctx-size 4096 --mmproj old.gguf
:: if %FREE_VRAM% LSS 99999 goto failed
:: llama-server.exe --port 2222
set "BIN=%~dp0bin\llama-server.exe"
if %GPU_VRAM% LSS 8192 goto failed
if %AVAIL_RAM% LSS 16384 goto failed
"%BIN%" -m "%~dp0models\qwen3-30b-a3b-Q4_K_M.gguf" -a qwen3-30b ^
    --port=8088 -c 65536 -np 4 --jinja
if errorlevel 1 goto failed
exit /b 0
:failed
if /i not "%~1"=="--no-pause" pause
exit /b 1
