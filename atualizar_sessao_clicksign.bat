@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo ===================================================
echo   Atualizar Sessao Clicksign (Cloudflare R2)
echo ===================================================
echo.
python scripts\exportar-sessao-clicksign.py
echo.
pause
