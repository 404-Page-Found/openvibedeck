& {
$ErrorActionPreference = 'Stop'

# Install the ovd CLI from npm.
# Usage: irm https://github.com/404-Page-Found/openvibedeck/releases/latest/download/install.ps1 | iex
# Set OVD_VERSION to install a specific version (default: latest).
$Package = 'openvibedeck'
$MinNodeMajor = 22
$MinNodeMinor = 13
$Version = if ($env:OVD_VERSION) { $env:OVD_VERSION } else { 'latest' }

function Require-Command([string]$Name, [string]$Hint) {
    if (-not (Get-Command $Name -ErrorAction SilentlyContinue)) {
        throw "$Name is required but was not found in PATH ($Hint)"
    }
}

Require-Command 'node' "install Node.js $MinNodeMajor.$MinNodeMinor or newer: https://nodejs.org"
Require-Command 'npm' "install Node.js $MinNodeMajor.$MinNodeMinor or newer: https://nodejs.org"
Require-Command 'git' 'https://git-scm.com'
Require-Command 'gh' 'https://cli.github.com'

$nodeVersion = (node -p 'process.versions.node').Trim()
$parts = $nodeVersion.Split('.') | ForEach-Object { [int]$_ }
if ($parts[0] -lt $MinNodeMajor -or ($parts[0] -eq $MinNodeMajor -and $parts[1] -lt $MinNodeMinor)) {
    throw "Node.js $MinNodeMajor.$MinNodeMinor or newer is required (found $nodeVersion)"
}

Write-Host "Installing $Package@$Version..."
npm install -g "$Package@$Version"
if ($LASTEXITCODE -ne 0) { throw 'npm install failed' }
Write-Host 'Done. Run "ovd doctor" inside a repository clone to verify your setup.'
}
