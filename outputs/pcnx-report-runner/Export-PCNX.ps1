param(
    [Parameter(Mandatory)][string]$StartDate,
    [Parameter(Mandatory)][string]$EndDate,
    [string[]]$Programs = @('ALL'),
    [string]$Report = 'progress-note-status',
    [ValidateSet('csv','xlsx')][string]$Format = 'csv',
    [ValidateSet('authorization-end','authorization-start','authorization-entry','diagnosis-entry','diagnosis-date')][string]$DateBasis,
    [string]$OutputPath
)
$ErrorActionPreference = 'Stop'
if ($OutputPath -and (Test-Path -LiteralPath $OutputPath)) { throw 'OutputPath already exists. Choose a new filename.' }
$null = & (Join-Path $PSScriptRoot 'Start.ps1') -NoOpen
. (Join-Path $PSScriptRoot 'PCNX-Common.ps1')
$connFile = [IO.Path]::GetFullPath((Join-Path (Get-PCNXStateDir -AppDir $PSScriptRoot) 'private\connection.json'))
$conn = Get-Content -LiteralPath $connFile -Raw | ConvertFrom-Json
$hdr = @{'X-PCNX-Token'=$conn.token}
$filters = @{report=$Report;start_date=$StartDate;end_date=$EndDate;programs=@($Programs);format=$Format}
if ($DateBasis) { $filters.date_basis = $DateBasis }
$body = $filters | ConvertTo-Json
$job = Invoke-RestMethod "$($conn.base)/api/reports/export" -Method Post -Headers $hdr -ContentType 'application/json' -Body $body
do {
    Start-Sleep -Seconds 2
    $job = Invoke-RestMethod "$($conn.base)/api/jobs/$($job.id)" -Headers $hdr
    Write-Progress -Activity 'PCNX report export' -Status $job.message
} while ($job.state -in @('queued','running'))
Write-Progress -Activity 'PCNX report export' -Completed
if ($job.state -ne 'complete') { throw $job.message }
if ($OutputPath) {
    if (Test-Path -LiteralPath $OutputPath) { throw 'OutputPath already exists. Choose a new filename; the original export is in downloads.' }
    Invoke-WebRequest "$($conn.base)$($job.download_url)" -Headers $hdr -OutFile $OutputPath -UseBasicParsing
    Write-Output ([IO.Path]::GetFullPath($OutputPath))
} else { Write-Output (Join-Path $PSScriptRoot "downloads\$($job.result.name)") }
if ($job.result.empty) { Write-Output 'PCNX reported no data for the selected filters.' }
foreach ($warning in $job.result.warnings) { Write-Warning $warning }
