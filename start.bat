@echo off
cd /d "%~dp0"

powershell -NoProfile -Command "$c = Get-NetTCPConnection -LocalPort 8787 -State Listen -ErrorAction SilentlyContinue; if ($c) { $ids = ($c.OwningProcess | Select-Object -Unique) -join ','; Write-Host ('Server already running (PID ' + $ids + ')'); Write-Host 'http://127.0.0.1:8787'; exit 0 }; $p = Start-Process -FilePath 'node' -ArgumentList 'server.js' -WorkingDirectory '%~dp0' -WindowStyle Hidden -PassThru; Start-Sleep -Milliseconds 700; if (Get-Process -Id $p.Id -ErrorAction SilentlyContinue) { Write-Host ('Server started (PID ' + $p.Id + ')'); Write-Host 'http://127.0.0.1:8787' } else { Write-Host 'Failed to start: check that Node.js is on PATH.'; exit 1 }"
