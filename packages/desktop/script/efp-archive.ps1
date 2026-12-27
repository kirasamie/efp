# Stage the exact packaged application that passed the Windows check. No publishing or installation.
[CmdletBinding()]
param(
  [Parameter(Mandatory)][string]$Version,
  [Parameter(Mandatory)][string]$Revision
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
if (-not $IsWindows -or $Version -cnotmatch '\A(?:0|[1-9]\d{0,7})(?:\.(?:0|[1-9]\d{0,7})){2}\z' -or
    $Revision -cnotmatch '\A[a-f0-9]{40}\z') { throw 'Expected Windows, X.Y.Z and a full lowercase commit SHA' }
$repo = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../../..')).Path
$head = git -C $repo rev-parse --verify HEAD
if ($LASTEXITCODE -ne 0 -or $head -cne $Revision) { throw 'Checkout no longer matches approved revision' }
$app = [IO.Path]::GetFullPath((Join-Path $repo 'dist/desktop/app'))
$output = Join-Path $repo 'dist/desktop/archive'
if ((Get-Item -LiteralPath $app -Force).LinkType -or
    (Get-ChildItem -LiteralPath $app -Recurse -Force -Attributes ReparsePoint | Select-Object -First 1)) {
  throw 'Unexpected link in Windows package'
}
$package = Get-Content -Raw -LiteralPath (Join-Path $app 'efp-desktop-demo.json') | ConvertFrom-Json
$arch = $package.arch
# Electron can append a zero Windows build component. The release manifest still requires exact X.Y.Z.
$productVersion = (Get-Item -LiteralPath (Join-Path $app 'EFP.exe')).VersionInfo.ProductVersion
if ($package.version -cne $Version -or $package.platform -cne 'win32' -or $arch -cnotin @('x64','arm64') -or
    [Runtime.InteropServices.RuntimeInformation]::ProcessArchitecture.ToString().ToLowerInvariant() -cne $arch -or
    $productVersion -cnotin @($Version, "$Version.0")) {
  throw 'Packaged version or architecture mismatch'
}
foreach ($name in @('EFP.exe','resources/app.asar','resources/opencode-cli.exe')) {
  $file = Get-Item -LiteralPath (Join-Path $app $name)
  if ($file.PSIsContainer -or $file.Length -eq 0) { throw "Required package file unavailable: $name" }
}
if (Test-Path -LiteralPath (Join-Path $app 'efp-desktop-demo-installed')) { throw 'Unexpected demo installation marker' }
$null = New-Item -ItemType Directory -Path $output
$name = "EFP-$Version-win-$arch-$Revision.zip"
$file = Join-Path $output $name
[IO.Compression.ZipFile]::CreateFromDirectory($app, $file, [IO.Compression.CompressionLevel]::Fastest, $false)
$zip = [IO.Compression.ZipFile]::OpenRead($file)
try {
  $seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
  foreach ($entry in $zip.Entries) {
    if (!$entry.Name) { continue }
    $path = [IO.Path]::GetFullPath((Join-Path $app $entry.FullName))
    if (!$path.StartsWith($app + '\', [StringComparison]::OrdinalIgnoreCase) -or !$seen.Add($path)) {
      throw 'Duplicate or invalid ZIP entry'
    }
    $stream = $entry.Open()
    try { $actual = (Get-FileHash -InputStream $stream -Algorithm SHA256).Hash }
    finally { $stream.Dispose() }
    if ((Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -cne $actual) { throw 'ZIP content mismatch' }
  }
  if ($seen.Count -ne @(Get-ChildItem -LiteralPath $app -File -Recurse -Force).Count) { throw 'Incomplete ZIP' }
} finally { $zip.Dispose() }
$bytes = (Get-Item -LiteralPath $file).Length
if ($bytes -le 0 -or $bytes -gt [int]::MaxValue) { throw 'Archive is outside the desktop download limit' }
$metadata = [ordered]@{
  version = $Version
  revision = $Revision
  platform = 'win32'
  arch = $arch
  archive = $name
  size = $bytes
  sha256 = (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLowerInvariant()
}
$metadata | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $output "latest-$arch.json") -Encoding utf8NoBOM
