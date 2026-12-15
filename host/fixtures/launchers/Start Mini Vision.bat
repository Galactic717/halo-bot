@echo off
rem Minimal single-line launcher with -p prompt trap and inline --mmproj=
llama-server.exe -m "%~dp0models\gemma-e4b.gguf" -a gemma-e4b -p "system ready" --port 9945 --mmproj="%~dp0models\mmproj-e4b.gguf"
