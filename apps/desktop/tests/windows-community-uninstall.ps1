<# Exercise the production cleanup functions in a native NSIS fixture with private roots. #>
param([Parameter(Mandatory)][string]$FixtureData, [Parameter(Mandatory)][guid]$FixtureId)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'windows-installer-process.ps1')
$registry = "Software\DSHUninstallTests\$FixtureId"
$roaming = Join-Path $FixtureData 'Roaming'
$local = Join-Path $FixtureData 'Local'
$installation = Join-Path $FixtureData 'Uninstall App'
$exe = Join-Path $installation 'fixture.exe'
$officialHome = Join-Path $FixtureData 'Official Home'
$previewRoot = Join-Path $roaming 'DSHCommunity\preview'
$stableRoot = Join-Path $roaming 'DSHCommunity\stable'
$previewElectron = Join-Path $previewRoot 'electron'
$previewCache = Join-Path $local 'dsh-community-preview-updater'
$previewProtocol = "$registry\Protocols\dsh-community-preview"
$customPath = (Join-Path $FixtureData 'Custom Tools') + ';' + (Join-Path $installation 'resources\runtime\cli\bin')
$originalHome = $env:DSH_HOME
$originalTemp = $env:TEMP
$originalTmp = $env:TMP

function Set-RegistryValue([string]$Key, [string]$Name, [object]$Value) {
    $handle = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($Key)
    try { $handle.SetValue($Name, $Value) } finally { $handle.Dispose() }
}
function Get-RegistryValue([string]$Key, [string]$Name) {
    $handle = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($Key)
    if (-not $handle) { throw "Missing registry key $Key" }
    try { return $handle.GetValue($Name) } finally { $handle.Dispose() }
}
function Write-State([string]$Directory) {
    [void][IO.Directory]::CreateDirectory($Directory)
    [IO.File]::WriteAllText((Join-Path $Directory '状态.txt'), $Directory)
}

$protected = @($officialHome, (Join-Path $roaming 'DeepSeek Harness'), (Join-Path $roaming 'official-package'),
    (Join-Path $previewRoot 'home'), (Join-Path $stableRoot 'home'), (Join-Path $stableRoot 'electron'),
    (Join-Path $local 'dsh-community-updater'), (Join-Path $local 'official-updater'))
try {
    $env:DSH_HOME = $officialHome
    $env:TEMP = $FixtureData
    $env:TMP = $FixtureData
    foreach ($path in ($protected + @($previewElectron, $previewCache))) { Write-State $path }
    $setup = Start-Process -FilePath (Join-Path $FixtureData 'write-uninstaller.exe') -PassThru -WindowStyle Hidden
    try { Wait-InstallerProcess $setup } finally { $setup.Dispose() }
    [IO.File]::WriteAllText($exe, 'test payload')
    Set-RegistryValue "$registry\Installation\preview" 'InstallLocation' $installation
    Set-RegistryValue "$registry\Environment" 'Path' $customPath
    $protectedRegistry = [ordered]@{}
    foreach ($scheme in @('dsh', 'dsh-community', 'dsh-community-preview')) {
        $key = "$registry\Protocols\$scheme\shell\open\command"
        $target = if ($scheme -eq 'dsh-community-preview') { $exe } else { Join-Path $FixtureData "$scheme.exe" }
        $command = '"' + $target + '" "%1"'
        Set-RegistryValue $key '' $command
        if ($scheme -ne 'dsh-community-preview') { $protectedRegistry[$key] = $command }
    }
    $owners = [ordered]@{
        official = (Join-Path $FixtureData 'Official CLI')
        stable = (Join-Path $FixtureData 'Stable CLI')
        preview = (Join-Path $installation 'resources\runtime\cli\bin')
    }
    foreach ($channel in $owners.Keys) {
        Set-RegistryValue "$registry\Command\$channel" 'Directory' $owners[$channel]
        Set-RegistryValue "$registry\Command\$channel" 'RetainedEntries' 0
    }
    $uninstaller = Join-Path $FixtureData 'uninstall-copy.exe'
    Copy-Item -LiteralPath (Join-Path $installation 'Uninstall Fixture.exe') -Destination $uninstaller
    $process = Start-Process -FilePath $uninstaller -ArgumentList ('/S _?=' + $installation) -PassThru -WindowStyle Hidden
    try { Wait-InstallerProcess $process } finally { $process.Dispose() }

    foreach ($path in @($installation, $previewElectron, $previewCache)) {
        if (Test-Path -LiteralPath $path) { throw "Eligible preview data remained: $path" }
    }
    foreach ($path in $protected) {
        if ([IO.File]::ReadAllText((Join-Path $path '状态.txt')) -cne $path) { throw "Protected state changed: $path" }
    }
    $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($previewProtocol)
    if ($key) { $key.Dispose(); throw 'Owned preview protocol remained' }
    foreach ($key in $protectedRegistry.Keys) {
        if ((Get-RegistryValue $key '') -cne $protectedRegistry[$key]) { throw "Protected protocol changed: $key" }
    }
    foreach ($channel in $owners.Keys) {
        if ((Get-RegistryValue "$registry\Command\$channel" 'Directory') -cne $owners[$channel]) {
            throw "Command owner changed: $channel"
        }
    }
    if ((Get-RegistryValue "$registry\Environment" 'Path') -cne $customPath) { throw 'Custom PATH changed' }
    Write-Output 'Community NSIS cleanup preserved both homes, official and sibling state, command owners, and PATH.'
} finally {
    $env:DSH_HOME = $originalHome
    $env:TEMP = $originalTemp
    $env:TMP = $originalTmp
    [Microsoft.Win32.Registry]::CurrentUser.DeleteSubKeyTree($registry, $false)
}
