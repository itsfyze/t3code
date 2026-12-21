# Run only an upgrade built from this checkout. The test executes its transaction code.
[CmdletBinding()]
param(
    [Parameter(Mandatory)] [string] $Upgrade,
    [Parameter(Mandatory)] [string] $PackageDir,
    [Parameter(Mandatory)] [string] $PreviousPackageDir,
    [string] $ScratchDir = [IO.Path]::GetTempPath()
)
$ErrorActionPreference = 'Stop'
$scratch = (Get-Item -LiteralPath $ScratchDir).FullName
$fixture = Join-Path $scratch ('t3-package-' + [Guid]::NewGuid().ToString('N'))
$upgradeExe = (Get-Item -LiteralPath $Upgrade).FullName
$before = (Get-Item -LiteralPath $PreviousPackageDir).FullName
$after = (Get-Item -LiteralPath $PackageDir).FullName
foreach ($directory in @($before, $after)) {
    if ((Test-Path -LiteralPath (Join-Path $directory 'Uninstall T3 Code (Beta).exe')) -or
        (Test-Path -LiteralPath (Join-Path $directory 'debug.log')) -or
        $fixture.StartsWith("$directory\", [StringComparison]::OrdinalIgnoreCase)) {
        throw 'Use two pristine win-unpacked directories and a separate scratch directory.'
    }
}
if ((Get-Item -LiteralPath $upgradeExe).VersionInfo.ProductName -ne 'T3 Code upgrade') {
    throw 'Expected the output of Build.ps1.'
}
$check = Start-Process -FilePath $upgradeExe -ArgumentList '--verify' -WindowStyle Hidden -Wait -PassThru
if ($check.ExitCode -ne 0) { throw 'The upgrade failed verification.' }
$null = New-Item -ItemType Directory -Path $fixture
try {
    $compiler = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
    $test = Join-Path $fixture 'TestPackage.exe'
    $options = @('/nologo', '/optimize+', '/warnaserror+', '/platform:x64', '/target:exe', "/out:$test", "/win32manifest:$PSScriptRoot\Upgrade.manifest")
    & $compiler @options "$PSScriptRoot\TestPackage.cs"
    if ($LASTEXITCODE -ne 0) { throw 'Test harness compilation failed.' }
    & $test $fixture $upgradeExe $before $after
    if ($LASTEXITCODE -ne 0) { throw 'The package test failed.' }
    Get-FileHash -LiteralPath $upgradeExe -Algorithm SHA256
} finally {
    $resolved = (Get-Item -LiteralPath $fixture).FullName
    if ((Split-Path -Parent $resolved) -eq $scratch -and (Split-Path -Leaf $resolved) -match '^t3-package-[a-f0-9]{32}$') {
        Remove-Item -LiteralPath $resolved -Recurse -Force
    }
}
