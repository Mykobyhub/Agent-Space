# Installs AI Agent Office hooks into a target project's .claude/settings.json
# and writes this plugin's local config (relay URL + write-key).
#
# Usage (the write-key is asked for with hidden input):
#   .\install.ps1 -TargetPath "C:\path\to\project" -RelayUrl "https://relay.example.com"
#
# Optional:
#   -ApiKey "<write-key>"  pass the key instead of typing it (it stays in your shell history)
#   -ProjectName "name"    name shown on the dashboard (default: the project folder name)
#   -SkipVerify            install without checking the key against the relay

param(
  [string]$TargetPath = ".",
  [string]$RelayUrl = "",
  [string]$ApiKey = "",
  [string]$ProjectName = "",
  [switch]$SkipVerify
)

$ErrorActionPreference = "Stop"

function Stop-Install([string]$Message) {
  Write-Host "ERROR: $Message" -ForegroundColor Red
  Write-Host "Nothing was changed."
  exit 1
}

$pluginDir = $PSScriptRoot
$sendEventScript = Join-Path $pluginDir "send_event.js"
$configPath = Join-Path $pluginDir "config.json"

# PowerShell's -Encoding utf8 writes a BOM, which breaks Node's JSON.parse on these files.
# Read and write plain UTF-8 (no BOM) instead.
$utf8NoBom = New-Object System.Text.UTF8Encoding $false
function Write-Utf8NoBom([string]$Path, [string]$Content) {
  [System.IO.File]::WriteAllText($Path, $Content, $utf8NoBom)
}
function Read-JsonObject([string]$Path) {
  $text = [System.IO.File]::ReadAllText($Path, $utf8NoBom)
  if (-not $text.Trim()) { return [PSCustomObject]@{} }
  try { $parsed = $text | ConvertFrom-Json } catch { Stop-Install "$Path is not valid JSON. Fix it and run the installer again." }
  if ($parsed -isnot [System.Management.Automation.PSCustomObject]) { Stop-Install "$Path does not contain a JSON object." }
  return $parsed
}

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Stop-Install "Node.js was not found on PATH. The hook needs it: install Node.js and run the installer again."
}
if (-not (Test-Path -LiteralPath $TargetPath -PathType Container)) {
  Stop-Install "Target folder '$TargetPath' does not exist."
}
$TargetPath = (Resolve-Path -LiteralPath $TargetPath).ProviderPath

if (-not $RelayUrl) {
  try { $RelayUrl = Read-Host "Relay URL" } catch { Stop-Install "Pass -RelayUrl." }
}
$RelayUrl = "$RelayUrl".Trim()
if (-not $RelayUrl) { Stop-Install "A relay URL is required (-RelayUrl)." }

if (-not $ApiKey) {
  try {
    $secure = Read-Host "Write-key (input is hidden)" -AsSecureString
  } catch {
    Stop-Install "No write-key given and it cannot be asked for here. Pass -ApiKey."
  }
  $bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
  try {
    $ApiKey = [System.Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
  } finally {
    [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
  }
}
$ApiKey = "$ApiKey".Trim()
if (-not $ApiKey) { Stop-Install "A write-key is required." }
if ($ApiKey -notmatch '^[\x21-\x7e]+$') { Stop-Install "The write-key contains spaces or unexpected characters. Copy it again." }

# The same rule the hook applies: never send the key in clear text to another machine.
$uri = $null
if (-not [System.Uri]::TryCreate($RelayUrl, [System.UriKind]::Absolute, [ref]$uri) -or ($uri.Scheme -ne "http" -and $uri.Scheme -ne "https")) {
  Stop-Install "'$RelayUrl' is not a valid http(s) URL."
}
if ($uri.Scheme -eq "http" -and @("localhost", "127.0.0.1", "[::1]") -notcontains $uri.Host) {
  Stop-Install "The relay URL must use https:// (plain http is only allowed for localhost)."
}

if ($SkipVerify) {
  Write-Host "Key check skipped (-SkipVerify)."
} else {
  # The key goes to the check through the environment, not the command line.
  $env:HIPPRO_RELAY_URL = $RelayUrl
  $env:HIPPRO_API_KEY = $ApiKey
  try {
    $result = "$(& node $sendEventScript --verify)"
  } finally {
    Remove-Item Env:HIPPRO_RELAY_URL, Env:HIPPRO_API_KEY -ErrorAction SilentlyContinue
  }
  switch ($result) {
    "ok" { Write-Host "Write-key accepted by the relay." -ForegroundColor Green }
    "wrong-key" { Stop-Install "The relay rejected this key (wrong or revoked). Create a new write-key and try again." }
    "read-key" { Stop-Install "This is a read-key. The plugin needs a write-key." }
    "rate-limited" { Stop-Install "The relay is limiting requests right now. Wait a minute and try again." }
    "unreachable" { Stop-Install "Cannot connect to the relay at $RelayUrl. Check the URL and that the relay is running (-SkipVerify installs anyway)." }
    "unsupported" { Stop-Install "$RelayUrl answered but cannot check keys (older relay or wrong URL). Update/restart the relay, or use -SkipVerify." }
    default { Stop-Install "The key check failed with an unexpected answer from $RelayUrl (-SkipVerify installs anyway)." }
  }
}

# Read and prepare both files before writing either one.
$config = [PSCustomObject]@{}
if (Test-Path -LiteralPath $configPath) {
  # An unreadable old config is simply replaced: everything in it is re-entered here.
  try { $config = [System.IO.File]::ReadAllText($configPath, $utf8NoBom).TrimStart([char]0xFEFF) | ConvertFrom-Json } catch {}
  if ($config -isnot [System.Management.Automation.PSCustomObject]) { $config = [PSCustomObject]@{} }
}
$config | Add-Member -NotePropertyName "relayUrl" -NotePropertyValue $RelayUrl -Force
$config | Add-Member -NotePropertyName "apiKey" -NotePropertyValue $ApiKey -Force
if ($ProjectName) { $config | Add-Member -NotePropertyName "projectName" -NotePropertyValue $ProjectName -Force }

$claudeDir = Join-Path $TargetPath ".claude"
$settingsPath = Join-Path $claudeDir "settings.json"
$settings = [PSCustomObject]@{}
if (Test-Path -LiteralPath $settingsPath) { $settings = Read-JsonObject $settingsPath }

if (-not ($settings.PSObject.Properties.Name -contains "hooks")) {
  $settings | Add-Member -NotePropertyName "hooks" -NotePropertyValue ([PSCustomObject]@{})
}

$command = "node `"$sendEventScript`""
# A hook from an earlier copy of this plugin in another folder is replaced, not doubled.
$ourHook = '^node\s+".*[\\/]HipproOffice_event[\\/]send_event\.js"$'
$hookEvents = @("SessionStart", "PreToolUse", "PostToolUse", "SubagentStart", "SubagentStop", "Stop", "Notification")
# Notification (FR2.1): "waiting on the human" -> status blocked / action awaiting_approval.
# Re-running this script is idempotent: one entry per event.

foreach ($eventName in $hookEvents) {
  if (-not ($settings.hooks.PSObject.Properties.Name -contains $eventName)) {
    $settings.hooks | Add-Member -NotePropertyName $eventName -NotePropertyValue @()
  }

  $kept = @()
  $found = $false
  foreach ($group in @($settings.hooks.$eventName)) {
    if ($null -eq $group) { continue }
    if (-not $group.hooks) { $kept += $group; continue }
    $inner = @()
    foreach ($hook in @($group.hooks)) {
      if ($hook.command -eq $command -or $hook.command -match $ourHook) {
        if (-not $found) {
          $hook.command = $command
          $inner += $hook
          $found = $true
        }
      } else {
        $inner += $hook
      }
    }
    if ($inner.Count -gt 0) {
      $group.hooks = $inner
      $kept += $group
    }
  }

  if (-not $found) {
    $kept += [PSCustomObject]@{
      matcher = "*"
      hooks   = @([PSCustomObject]@{ type = "command"; command = $command })
    }
  }
  $settings.hooks.$eventName = @($kept)
}

Write-Utf8NoBom $configPath ($config | ConvertTo-Json)
Write-Host "Wrote plugin config to $configPath (it holds your write-key: do not share this file)."
if (-not (Test-Path -LiteralPath $claudeDir)) {
  New-Item -ItemType Directory -Path $claudeDir -Force | Out-Null
}
Write-Utf8NoBom $settingsPath ($settings | ConvertTo-Json -Depth 100)

Write-Host "Installed AI Agent Office hooks into $settingsPath"
Write-Host "Relay URL: $RelayUrl"
Write-Host "Restart your Claude Code session in '$TargetPath' for the hooks to take effect."
