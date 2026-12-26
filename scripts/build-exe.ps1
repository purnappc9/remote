# Build a standalone Windows aerosync-host.exe with Node's Single Executable Application (SEA).
# Run on Windows from the repo root:  powershell -ExecutionPolicy Bypass -File scripts\build-exe.ps1
# Needs Node 20+ and internet (npx fetches esbuild + postject once).
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root
New-Item -ItemType Directory -Force -Path dist | Out-Null

Write-Output "1/4 bundling app + ws into one file..."
npx --yes esbuild cli/aerosync-host.js --bundle --platform=node --target=node20 --outfile=dist/bundle.cjs --external:bufferutil --external:utf-8-validate

Write-Output "2/4 generating SEA blob (with assets)..."
node --experimental-sea-config sea-config.json

Write-Output "3/4 copying node.exe as the base binary..."
$nodeExe = (Get-Command node).Source
Copy-Item $nodeExe dist\aerosync-host.exe -Force

Write-Output "4/4 injecting the blob..."
npx --yes postject dist\aerosync-host.exe NODE_SEA_BLOB dist\sea-prep.blob --sentinel-fuse NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2

Write-Output "Done -> dist\aerosync-host.exe"
