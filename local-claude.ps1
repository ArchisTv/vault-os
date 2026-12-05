# Local Claude: Claude Code running on the small local model (Ollama), in its own window.
# Started by Vault OS (Local AI window → "Open Local Claude"). The settings that point
# Claude Code at Ollama are set only for this window's process, by Vault OS; nothing in
# your normal Claude Code settings or sign-in is changed. It keeps its own history
# (data\local-claude), so it never appears among your normal Claude sessions.

$ErrorActionPreference = 'Stop'
$Host.UI.RawUI.WindowTitle = 'Local Claude - small local model (Vault OS)'

Write-Host ''
Write-Host '  LOCAL CLAUDE' -ForegroundColor Yellow
Write-Host "  Claude Code on the local model $env:VAULT_OS_LOCAL_MODEL ($env:VAULT_OS_LOCAL_INFO)." -ForegroundColor Yellow
Write-Host '  It is a small model on this computer: much weaker and much slower than Claude.' -ForegroundColor Yellow
Write-Host '  The first answer can take several minutes while it reads its instructions;' -ForegroundColor Yellow
Write-Host '  it may misread files or get the vault rules wrong. Check what it writes.' -ForegroundColor Yellow
Write-Host '  It can read and edit notes (it asks first); it cannot run commands or use the web.' -ForegroundColor Yellow
Write-Host '  Use the Vault OS terminal or advisor (real Claude) for deep work.' -ForegroundColor Yellow
Write-Host '  Close this window to stop it. The model unloads two minutes after the last answer.' -ForegroundColor Yellow
Write-Host ''

$claude = $env:VAULT_OS_CLAUDE_BIN
if (-not $claude -or -not (Test-Path $claude)) { Write-Host 'Claude Code was not found.' -ForegroundColor Red; return }

& $claude --bare --model $env:VAULT_OS_LOCAL_MODEL --strict-mcp-config --tools 'Read,Grep,Glob,Edit,Write' --append-system-prompt 'You run on a small local model inside an Obsidian vault. Its rules are in CLAUDE.md in this folder: read the parts you need before writing a note. Keep answers short. Say when you are unsure.'
