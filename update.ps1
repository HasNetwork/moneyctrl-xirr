$ErrorActionPreference = "Stop"

Write-Host "Pulling latest updates from GitHub..."
git pull --ff-only
if ($LASTEXITCODE -ne 0) {
  Write-Error "git pull failed. Resolve any local changes and try again."
  exit $LASTEXITCODE
}

$manifestPath = Join-Path $PSScriptRoot "mc-xirr-extension\manifest.json"
$manifest = Get-Content -Raw -Path $manifestPath | ConvertFrom-Json

Write-Host ""
Write-Host "Updated to Moneycontrol Portfolio XIRR v$($manifest.version)." -ForegroundColor Green
Write-Host "Next step: open chrome://extensions/ and click the Reload button on 'Moneycontrol Portfolio XIRR'."
