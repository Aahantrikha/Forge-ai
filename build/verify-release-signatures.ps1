[CmdletBinding()]
param(
  [Parameter(Mandatory)]
  [ValidatePattern('^[A-Fa-f0-9]{40}$')]
  [string]$ExpectedSignerThumbprint,
  [string]$PackageDirectory
)
$ErrorActionPreference = 'Stop'
if (-not $PackageDirectory) {
  $repo = Split-Path $PSScriptRoot -Parent
  $version = (Get-Content -Raw -LiteralPath (Join-Path $repo 'package.json') | ConvertFrom-Json).version
  $PackageDirectory = Join-Path $repo "release/$version"
}
$setups = @(Get-ChildItem -LiteralPath $PackageDirectory -File -Filter 'Forge AI-Windows-*-Setup.exe')
if ($setups.Count -ne 1) { throw 'Expected one Forge Windows setup executable in the package directory.' }
$app = Get-Item -LiteralPath (Join-Path $PackageDirectory 'win-unpacked/Forge AI.exe')
$proof = foreach ($file in @($setups[0], $app)) {
  $sig = Get-AuthenticodeSignature -LiteralPath $file.FullName
  if ($sig.Status -ne 'Valid') { throw "$($file.Name) Authenticode status is $($sig.Status)." }
  if ($sig.SignerCertificate.Thumbprint -ne $ExpectedSignerThumbprint) { throw "$($file.Name) signer differs from the approved release certificate." }
  if (-not $sig.TimeStamperCertificate) { throw "$($file.Name) has no Authenticode timestamp." }
  [pscustomobject]@{
    file = $file.Name
    sha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $file.FullName).Hash
    signer = $sig.SignerCertificate.Thumbprint
    publisher = $sig.SignerCertificate.Subject
    timestampAuthority = $sig.TimeStamperCertificate.Subject
  }
}
$proof | ConvertTo-Json
