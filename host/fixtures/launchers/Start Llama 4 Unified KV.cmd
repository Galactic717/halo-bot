@echo off
setlocal
set "MODELS=%~dp0models"
set "MODEL=%MODELS%\llama-4-scout.gguf"
set "PORT=9941"
set "SLOTS=4"
set "CTX=65536"
set "PER_SLOT=32768"
"%~dp0llama-server.exe" --model="%MODEL%" --alias=llama-4-scout ^
    --host=0.0.0.0 --port %PORT% ^
    --ctx-size %CTX% --parallel %SLOTS% --kv-unified-per-slot %PER_SLOT% ^
    --mmproj "%MODELS%\mmproj-llama-4.gguf" --no-mmproj
if errorlevel 1 exit /b 1
exit /b 0
