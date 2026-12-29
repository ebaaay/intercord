# Run from tools/client-harness on a disposable hosted Windows desktop.
$ErrorActionPreference = 'Stop'
if (Get-Process nvda -ErrorAction SilentlyContinue) { throw 'Use a machine without a running NVDA instance' }
$scratch = New-Item -ItemType Directory (Join-Path ([IO.Path]::GetTempPath()) ("intercord-nvda-" + [guid]::NewGuid()))
$installer = Join-Path $scratch.FullName 'nvda-installer.exe'
$portable = Join-Path $scratch.FullName 'portable'
$config = New-Item -ItemType Directory (Join-Path $scratch.FullName 'config')
$env:INTERCORD_NVDA_LOG = Join-Path $scratch.FullName 'nvda.log'
$nvda = $null
try {
    Invoke-WebRequest 'https://download.nvaccess.org/releases/2025.3.3/nvda_2025.3.3.exe' -OutFile $installer
    $signature = Get-AuthenticodeSignature -LiteralPath $installer
    if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch 'CN=NV Access') {
        throw "Invalid NV Access installer signature ($($signature.Status))"
    }
    $installed = Start-Process $installer -ArgumentList "--create-portable-silent --portable-path `"$portable`"" -WindowStyle Hidden -PassThru
    if (!$installed.WaitForExit(120000)) { $installed.Kill(); throw 'The portable NVDA installer stalled' }
    $exe = Join-Path $portable 'nvda.exe'
    if (!$([IO.File]::Exists($exe))) { throw "Portable NVDA was not created ($($installed.ExitCode))" }
    @('[general]', 'language = en', 'showWelcomeDialogAtStartup = False', '[update]', 'autoCheck = False',
        'startupNotification = False', 'askedAllowUsageStats = True') | Set-Content (Join-Path $config.FullName 'nvda.ini')
    $nvda = Start-Process $exe -ArgumentList "--disable-addons --log-level 10 --log-file `"$env:INTERCORD_NVDA_LOG`" --config-path `"$($config.FullName)`"" -PassThru
    Write-Host "NVDA $($nvda.Id) in session $($nvda.SessionId), interactive=$([Environment]::UserInteractive)"
    for ($attempt = 0; $attempt -lt 30 -and !(Test-Path $env:INTERCORD_NVDA_LOG); $attempt++) { Start-Sleep -Seconds 1 }
    if (!(Test-Path $env:INTERCORD_NVDA_LOG)) { throw 'NVDA did not start a log in the hosted session' }
    node nvda.mjs
    if ($LASTEXITCODE -ne 0) { throw "NVDA comparison failed ($LASTEXITCODE)" }
} finally {
    if ($nvda -and !$nvda.HasExited) {
        Start-Process $exe -ArgumentList '--quit' -Wait
        if (!$nvda.WaitForExit(10000)) { Stop-Process -Id $nvda.Id }
    }
    if (Test-Path $env:INTERCORD_NVDA_LOG) {
        Get-Content $env:INTERCORD_NVDA_LOG | Where-Object { $_ -match '^(Speaking |ERROR|CRITICAL|Starting NVDA)' }
    }
    if ($scratch.Parent.FullName -eq (Get-Item ([IO.Path]::GetTempPath())).FullName) {
        Remove-Item -LiteralPath $scratch.FullName -Recurse -Force
    }
}
