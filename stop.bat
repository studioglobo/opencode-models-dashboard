@echo off
cd /d "%~dp0"

powershell -NoProfile -Command "$c = Get-NetTCPConnection -LocalPort 8787 -State Listen -ErrorAction SilentlyContinue; if (-not $c) { Write-Host 'No server is listening on port 8787.'; exit 0 }; $ids = $c.OwningProcess | Select-Object -Unique; foreach ($id in $ids) { $p = Get-Process -Id $id -ErrorAction SilentlyContinue; if ($p) { Stop-Process -Id $id -Force; Write-Host ('Server stopped (PID ' + $id + ')') } }"
