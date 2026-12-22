param(
  [string]$Root = "",
  [int]$Port = 8787,
  [int]$DashboardPort = 8788,
  [string]$Bind = ""
)

$ErrorActionPreference = "Stop"
$ProjectDir = Split-Path -Parent $MyInvocation.MyCommand.Path

$argsList = @("$ProjectDir\src\index.mjs", "--port", "$Port", "--dashboard-port", "$DashboardPort")
if ($Root -ne "") {
  $argsList += @("--root", $Root)
}
if ($Bind -ne "") {
  $argsList += @("--bind", $Bind)
}

Write-Host "Starting Muse AI Local MCP Server..." -ForegroundColor Cyan
& node @argsList
