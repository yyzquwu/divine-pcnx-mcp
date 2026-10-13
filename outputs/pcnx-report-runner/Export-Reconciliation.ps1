param(
    [Parameter(Mandatory)][string]$StartDate,
    [Parameter(Mandatory)][string]$EndDate,
    [Parameter(Mandatory)][string]$CensusStartDate,
    [Parameter(Mandatory)][ValidateSet('authorization-end','authorization-start','authorization-entry')][string]$AuthorizationDateBasis,
    [string[]]$Programs = @('ALL')
)
$ErrorActionPreference = 'Stop'
$export = Join-Path $PSScriptRoot 'Export-PCNX.ps1'
foreach ($report in @('progress-note-status','provider-services-closed','provider-services-submitted','census','discharge-reason','authorization-status')) {
    $argsByReport = @{Report=$report;StartDate=$StartDate;EndDate=$EndDate;Programs=$Programs;Format='csv'}
    if ($report -eq 'census') { $argsByReport.StartDate = $CensusStartDate }
    if ($report -eq 'authorization-status') { $argsByReport.DateBasis = $AuthorizationDateBasis }
    Write-Host "Exporting $report..."
    & $export @argsByReport
}
