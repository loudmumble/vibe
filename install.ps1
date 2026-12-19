# Native Windows desktop setup. Run from any directory.
$ErrorActionPreference = 'Stop'
foreach ($option in $args) {
    switch -CaseSensitive ($option) {
        '--minimal' { }
        '--help' { Write-Output 'Windows desktop: npm run setup [-- --minimal]. Launch with npm start.'; exit 0 }
        '-h' { Write-Output 'Windows desktop: npm run setup [-- --minimal]. Launch with npm start.'; exit 0 }
        default { throw "Unsupported Windows setup option: $option" }
    }
}
if ($env:OS -ne 'Windows_NT') { throw 'Use npm run setup on this platform.' }
if (!(Get-Command node.exe -ErrorAction SilentlyContinue) -or !(Get-Command npm.cmd -ErrorAction SilentlyContinue)) {
    throw 'Install Node.js 24 with npm and reopen PowerShell.'
}
$nodeVersion = & node.exe -p "process.versions.node"
if ($LASTEXITCODE -ne 0 -or [version]$nodeVersion -lt [version]"22.12.0") { throw 'Use Node.js 22.12 or newer (24 recommended).' }

$previous = $env:PUPPETEER_SKIP_DOWNLOAD
Push-Location -LiteralPath $PSScriptRoot
try {
    $env:PUPPETEER_SKIP_DOWNLOAD = 'true'
    & npm.cmd run setup:desktop
    if ($LASTEXITCODE -ne 0) {
        Write-Warning 'For native compilation errors, check Python 3 and Visual Studio Build Tools with Desktop development with C++ and the Windows SDK.'
        exit $LASTEXITCODE
    }
    Write-Output 'Vibe built. Run npm start from the checkout.'
} finally {
    $env:PUPPETEER_SKIP_DOWNLOAD = $previous
    Pop-Location
}
