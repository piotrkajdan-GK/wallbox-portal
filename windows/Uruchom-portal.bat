@echo off
chcp 65001 >nul
title Portal wallboxow
cd /d "%~dp0"
if not exist "node.exe" (
  echo Najpierw wypakuj caly plik ZIP, a potem uruchom ten plik z wypakowanego folderu.
  pause
  exit /b 1
)
echo Uruchamiam portal, to potrwa kilka sekund...
node.exe src\main.ts --demo
echo.
echo Portal zostal wylaczony.
pause
