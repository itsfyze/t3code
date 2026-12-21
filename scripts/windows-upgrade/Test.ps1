[CmdletBinding()]
param([string] $ScratchDir = [IO.Path]::GetTempPath())
$ErrorActionPreference = 'Stop'
$fixture = Join-Path ([IO.Path]::GetFullPath($ScratchDir)) ('t3-fixture-' + [Guid]::NewGuid().ToString('N'))
$package = Join-Path $fixture 'win-unpacked'
$null = New-Item -ItemType Directory -Path (Join-Path $package 'resources') -Force
$compiler = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
try {
    foreach ($version in @('0.1.16', '0.1.17')) {
        $sourceFile = Join-Path $fixture 'Stub.cs'
        [IO.File]::WriteAllText($sourceFile, @"
[assembly:System.Reflection.AssemblyProduct("T3 Code (Beta)")]
[assembly:System.Reflection.AssemblyFileVersion("$version")]
class Stub { static void Main() { System.Console.ReadLine(); } }
"@)
        $binary = if ($version -eq '0.1.16') { Join-Path $fixture 'old.exe' } else { Join-Path $package 'T3 Code (Beta).exe' }
        & $compiler '/nologo' '/platform:x64' "/out:$binary" $sourceFile
        if ($LASTEXITCODE -ne 0) { throw 'Could not compile fixture.' }
    }
    [IO.File]::WriteAllText((Join-Path $package 'resources\app.asar'), 'fixture app')
    [IO.File]::WriteAllText((Join-Path $package 'resources\server.asar'), 'fixture server')
    $external = Join-Path $fixture 'outside'
    $null = New-Item -ItemType Directory -Path $external
    [IO.File]::WriteAllText((Join-Path $external 'marker'), 'unchanged')
    $userdata = Join-Path $fixture 'profile\.t3\userdata'
    $null = New-Item -ItemType Directory -Path $userdata -Force
    $null = New-Item -ItemType Junction -Path (Join-Path $userdata 'external') -Target $external
    $output = Join-Path $fixture 'Upgrade.exe'
    & "$PSScriptRoot\Build.ps1" -PackageDir $package -OutFile $output -ScratchDir $ScratchDir -TestFixtureRoot $fixture
    $unknown = Start-Process -FilePath $output -ArgumentList '/S' -WindowStyle Hidden -Wait -PassThru
    if ($unknown.ExitCode -ne 2) { throw 'Unexpected switch accepted.' }
    Write-Output 'PASS Unsupported switches are refused.'
} finally {
    $resolved = (Get-Item -LiteralPath $fixture).FullName
    if ((Split-Path -Parent $resolved) -eq (Get-Item -LiteralPath $ScratchDir).FullName -and
        (Split-Path -Leaf $resolved) -match '^t3-fixture-[a-f0-9]{32}$') {
        Remove-Item -LiteralPath $resolved -Recurse -Force
    }
}
