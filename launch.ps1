# Opens Vault OS: starts the local server if it isn't running, then opens the
# dashboard as its own window in Microsoft Edge (app mode, no browser bars).
#
# -Background: the keeper started at sign-in. It opens no window; it starts the
# server and checks every minute that it is still running, so news and data are
# collected all day. "Close Vault OS" in the Start menu pauses it until Vault OS
# is opened again. Only one keeper runs at a time.

param([switch]$Background)

$ErrorActionPreference = 'Stop'
$app = $PSScriptRoot
$port = 4517
try { $cfg = Get-Content (Join-Path $app 'config.json') -Raw | ConvertFrom-Json; if ($cfg.port) { $port = $cfg.port } } catch {}
$url = "http://127.0.0.1:$port/"
$stopped = Join-Path $app 'data\stopped'

function Test-Up {
  try { return (Invoke-WebRequest -UseBasicParsing -TimeoutSec 2 -Uri ($url + 'api/ping')).StatusCode -eq 200 } catch { return $false }
}

function Show-Message($text) {
  Add-Type -AssemblyName PresentationFramework
  [System.Windows.MessageBox]::Show($text, 'Vault OS') | Out-Null
}

function Start-Server {
  $node = (Get-Command node -ErrorAction SilentlyContinue).Source
  if (-not $node) { return $false }
  Start-Process -FilePath $node -ArgumentList "`"$app\server.js`"" -WorkingDirectory $app -WindowStyle Hidden
  for ($i = 0; $i -lt 40 -and -not (Test-Up); $i++) { Start-Sleep -Milliseconds 250 }
  return (Test-Up)
}

if ($Background) {
  $mutex = New-Object System.Threading.Mutex($false, 'VaultOS-background-keeper')
  if (-not $mutex.WaitOne(0)) { exit 0 }
  # Signing in starts a new day of collecting, even if it was closed last time.
  Remove-Item $stopped -ErrorAction SilentlyContinue
  while ($true) {
    if (-not (Test-Path $stopped) -and -not (Test-Up)) { [void](Start-Server) }
    Start-Sleep -Seconds 60
  }
}

# Opening Vault OS by hand lifts a "Close Vault OS" pause.
Remove-Item $stopped -ErrorAction SilentlyContinue

if (-not (Test-Up)) {
  if (-not (Get-Command node -ErrorAction SilentlyContinue)) { Show-Message 'Vault OS needs Node.js. Install it from nodejs.org, then open Vault OS again.'; exit 1 }
  if (-not (Start-Server)) { Show-Message "Vault OS did not start. The reason is in:`n$app\data\server.log"; exit 1 }
}

$edge = @("${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe", "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe") |
  Where-Object { Test-Path $_ } | Select-Object -First 1
# Opens like its own system: maximized, or full screen when that is switched on in Settings.
$full = $false
try { $full = [bool]((Get-Content (Join-Path $app 'data\settings.json') -Raw | ConvertFrom-Json).fullscreen) } catch {}
# Its own Edge profile (data\edge-profile): the window runs as separate Edge
# processes, so the governor can measure its processor, memory and graphics use
# apart from your other tabs. Costs about 150-250 MB more than a tab would.
$profileDir = Join-Path $app 'data\edge-profile'
# Trimmed: the window shows only Vault OS, so it needs no extensions, no component
# downloads (shopping, wallet, AI models: about 350 MB in this profile) and none of
# Edge's shopping, wallet, sidebar, Copilot, rewards or nudges. The feature names are
# those in this Edge's own msedge.dll (158.0); a name Edge no longer knows is ignored.
$edgeOff = 'msEdgeShoppingUI,msShoppingTrigger,msEdgeHubAppShopping,msWalletCheckout,msWalletHubEntry,msEntityExtraction,msProvenanceValidatorTrigger,msProvenanceValidatorToggleOnByDefault,msCopilotInStandardSidePanel,msStandaloneSidebarFramework,msHubAppsInEdgeSidePaneFramework,msEdgeEnableNurturingFramework,msEdgeRewardsHub,msDesktopRewards'
$edgeArgs = @("--app=$url", "--user-data-dir=`"$profileDir`"", '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-component-update', "--disable-features=$edgeOff", $(if ($full) { '--start-fullscreen' } else { '--start-maximized' }))
if ($edge) { Start-Process -FilePath $edge -ArgumentList $edgeArgs }
else { Start-Process $url }
