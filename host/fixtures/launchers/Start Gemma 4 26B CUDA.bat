@echo off
setlocal
title gemma-4-26B-A4B-it-UD-IQ4_NL - CUDA
set "SERVER=%~dp0releases\b12242-cuda13.5\llama-server.exe"
set "MODEL=%~dp0models\gemma-4-26B-A4B-it-UD-IQ4_NL.gguf"
if not exist "%SERVER%" (
    echo llama-server.exe not found: "%SERVER%"
    goto failed
)
set "FREE_VRAM="
for /f "tokens=1" %%V in ('nvidia-smi --id=0 --query-gpu=memory.free --format=csv^,noheader^,nounits 2^>nul ^| findstr /r /x "[0-9][0-9]*"') do set "FREE_VRAM=%%V"
if not defined FREE_VRAM (
    echo Could not read free VRAM from nvidia-smi.
    goto failed
)
if %FREE_VRAM% LSS 14600 (
    echo Need 14600 MiB of free VRAM. Available: %FREE_VRAM% MiB.
    goto failed
)
echo Gemma CUDA: 114688-token context, %FREE_VRAM% MiB free VRAM.
"%SERVER%" --model "%MODEL%" --alias gemma-4-26B-A4B-it-UD-IQ4_NL ^
    --host 127.0.0.1 --port 9934 --cors-origins http://127.0.0.1:9934 --offline ^
    --device CUDA0 --gpu-layers all --fit off ^
    --ctx-size 114688 --parallel 1 --batch-size 512 --ubatch-size 128 ^
    --flash-attn on --cache-type-k q4_0 --cache-type-v q4_0 ^
    --cache-ram 0 --mmproj "%~dp0models\mmproj-gemma-4-26B-A4B-it-F16.gguf" --no-mmproj-offload
if errorlevel 1 goto failed
exit /b 0

:failed
if /i not "%~1"=="--no-pause" pause
exit /b 1
