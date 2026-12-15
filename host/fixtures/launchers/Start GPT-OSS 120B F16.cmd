@echo off
setlocal
title GPT-OSS 120B F16 Hybrid - 8192 tokens
set "MIN_RAM_MIB=46080"
set "MIN_VRAM_MIB=14656"
set "FREE_RAM="
set "FREE_VRAM="
for /f "tokens=1" %%V in ('nvidia-smi --id=0 --query-gpu=memory.free --format=csv^,noheader^,nounits 2^>nul') do set "FREE_VRAM=%%V"
if not defined FREE_VRAM goto memory_unknown
if %FREE_RAM% LSS %MIN_RAM_MIB% goto memory_low
if %FREE_VRAM% LSS %MIN_VRAM_MIB% goto memory_low
"%~dp0releases\b12242-cuda13.5\llama-server.exe" ^
    --model "%~dp0models\gpt-oss-120b-F16.gguf" --alias gpt-oss-120b-f16 ^
    --host 127.0.0.1 --port 9939 --offline --log-verbosity 4 --fit off --device CUDA0 ^
    --n-cpu-moe 33 --parallel 1 --ctx-size 8192 --no-mmproj --temp 1 --top-p 1
if errorlevel 1 goto failed
exit /b 0
:memory_unknown
echo Could not read available system memory or VRAM.
goto failed
:memory_low
echo Available VRAM: %FREE_VRAM% MiB.
:failed
if /i not "%~1"=="--no-pause" pause
exit /b 1
