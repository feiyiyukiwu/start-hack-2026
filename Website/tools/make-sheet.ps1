# Builds the compact customer and hub sheet (Website/data/sheet/*.csv) from the full workbook import
# (Website/data/workbook/*.csv, written by tools/import_workbook.py from Hack_locations_Hub_optimization_cleaned.xlsx).
#   powershell -ExecutionPolicy Bypass -File Website/tools/make-sheet.ps1
#
# The sheet is what the website reads (tools/build-sheet.ps1 -> js/data/workbook.js). Run this script only after a new
# workbook import: it OVERWRITES customers.csv, hubs.csv, hub_district_access.csv and demand_peak.csv, so hand edits
# there are lost. districts.csv and categories.csv are hand-maintained and never overwritten.
#
# Decisions taken here (team decision of 2026-12-06):
#   - Demand is reduced to ONE number per customer: roll_containers_day, whole roll containers per delivery day.
#     1 roll container = 0.5 EUP (workbook: roll_containers_per_delivery = 2 x eup_per_delivery). The workbook's
#     eup_day is ROUNDED UP to the next whole roll container, minimum 1: that is what physically goes on the vehicle.
#   - Only the hubs the website shows are kept (rank 1 and 2 of each group, minus IC3 which the team dropped).
#     in_use = yes marks the rank-1 hub of each group: the hub the website uses by default.
#   - Hub text that mixes in figures from the full workbook demand base (Kreis 1 included) is left out, so the
#     sheet never shows numbers of a hidden district.
#   - Demand-weighted hub distances are recomputed with roll_containers_day over the ACTIVE districts only.

$ErrorActionPreference = 'Stop'
$web   = Split-Path -Parent $PSScriptRoot
$src   = Join-Path $web 'data\workbook'
$out   = Join-Path $web 'data\sheet'
$inv   = [Globalization.CultureInfo]::InvariantCulture
$EUP_PER_RC = 0.5
$EXCLUDED_HUBS = @('IC3')   # Druckzentrum Zuerich: dropped by team decision
$BLENDED = '(?i)km|\bmin\b|%|CHF|demand|average day|peak|pallet|tours|vehicles|Kreis 1|Altstadt|Kreis \d\s*/'
$BULLET = '^[+\-' + [char]0x2212 + [char]0x2022 + ']\s*'   # leading +, -, minus sign or bullet (kept ASCII: PowerShell 5.1 reads scripts as ANSI)
New-Item -ItemType Directory -Force $out | Out-Null

function Read-Table($name) {
    $p = Join-Path $src $name
    if (-not (Test-Path $p)) { throw "file not found: $p (run tools/import_workbook.py first)" }
    return @(Import-Csv -Path $p -Encoding UTF8)
}
function Num($s) {
    $v = 0.0
    if ([double]::TryParse(("$s").Trim(), [Globalization.NumberStyles]::Float, $inv, [ref]$v)) { return $v }
    return $null
}
function Txt($v, $digits = 6) {   # numbers as invariant text ('.' decimal point whatever the PC's language)
    if ($null -eq $v) { return '' }
    return ([math]::Round([double]$v, $digits)).ToString('R', $inv)
}
function Write-Table($name, $rows) {
    $p = Join-Path $out $name
    $rows | Export-Csv -Path $p -NoTypeInformation -Encoding UTF8   # UTF-8 with BOM: Excel shows umlauts correctly
    Write-Output ("  {0,-26} {1,4} rows" -f $name, ($rows | Measure-Object).Count)
}
function Clean-List($txt) {
    $items = @()
    foreach ($x in ("$txt" -split ' \| ')) {
        $x = $x.Trim()
        if (-not $x -or $x -match $BLENDED) { continue }
        $items += ($x -replace $BULLET, '')
    }
    return ($items -join ' | ')
}

# ---------------------------------------------------------------- districts (hand-maintained)
$dpath = Join-Path $out 'districts.csv'
if (-not (Test-Path $dpath)) { throw "missing $dpath (columns kreis,name,status,note; status = active or hidden)" }
$active = @(Import-Csv $dpath -Encoding UTF8 | Where-Object { $_.status.Trim().ToLower() -eq 'active' } | ForEach-Object { [int]$_.kreis })
if (-not $active.Count) { throw 'no active district in districts.csv' }

# ---------------------------------------------------------------- customers
$customers = New-Object Collections.Generic.List[object]
# premium_early (ASSUMPTION): a customer whose own preferred delivery window opens before 06:00 needs its goods before the
# normal day tours start (06:00 without night work), so it is taken as willing to pay the premium early-delivery surcharge.
function Premium($window) {
    $m = [regex]::Match([string]$window, '^\s*(\d{1,2}):(\d{2})')
    if (-not $m.Success) { return 'no' }
    if (([int]$m.Groups[1].Value * 60 + [int]$m.Groups[2].Value) -lt 360) { return 'yes' } else { return 'no' }
}
function Rc($eup) { return [int][math]::Max(1, [math]::Ceiling((Num $eup) / $EUP_PER_RC - 1e-9)) }
foreach ($r in (Read-Table 'supermarkets.csv')) {
    $customers.Add([pscustomobject][ordered]@{
        id = $r.id; name = $r.branch; category = 'supermarket'; type = $r.store_format; brand = $r.brand
        kreis = [int]$r.kreis; address = $r.full_address; lat = $r.lat; lon = $r.lon
        roll_containers_day = (Rc $r.eup_day); delivery_window = $r.preferred_window
        delivery_days_week = $r.opening_days_week
        deliveries_week_bundled = ''                      # supermarkets have one delivery profile only
        deliveries_week_separate = (Txt (Num $r.deliveries_week) 3)
        load_carrier = $r.load_carrier
        premium_early = (Premium $r.preferred_window)
    })
}
foreach ($r in (Read-Table 'restaurants.csv')) {
    $customers.Add([pscustomobject][ordered]@{
        id = $r.id; name = $r.name; category = 'restaurant'; type = $r.type; brand = ''
        kreis = [int]$r.kreis; address = $r.full_address; lat = $r.lat; lon = $r.lon
        roll_containers_day = (Rc $r.eup_day); delivery_window = $r.preferred_window
        delivery_days_week = $r.opening_days_week
        deliveries_week_bundled = (Txt (Num $r.bundled_deliveries_week) 3)
        deliveries_week_separate = (Txt (Num $r.separate_deliveries_week) 3)
        load_carrier = $r.load_carrier
        premium_early = (Premium $r.preferred_window)
    })
}
if (@($customers | Select-Object -ExpandProperty id -Unique).Count -ne $customers.Count) { throw 'duplicate customer id' }

# ---------------------------------------------------------------- hubs
$eupOf = @{}
foreach ($c in $customers) { if ($active -contains $c.kreis) { $eupOf[$c.id] = $c.roll_containers_day * $EUP_PER_RC } }
$dist = Read-Table 'customer_hub_distances.csv'
$hubs = New-Object Collections.Generic.List[object]
foreach ($h in (Read-Table 'hubs.csv')) {
    if ($EXCLUDED_HUBS -contains $h.hub_id) { continue }
    $w = 0.0; $km = 0.0; $mn = 0.0; $w10 = 0.0
    foreach ($d in $dist) {
        if ($d.hub_id -ne $h.hub_id -or -not $eupOf.ContainsKey($d.customer_id)) { continue }
        $e = $eupOf[$d.customer_id]; $m = Num $d.min_adjusted
        $w += $e; $km += $e * (Num $d.km); $mn += $e * $m; if ($m -le 10) { $w10 += $e }
    }
    if ($w -le 0) { throw "hub $($h.hub_id): no distances to active customers" }
    $hubs.Add([pscustomobject][ordered]@{
        hub_id = $h.hub_id; name = $h.name; category = $h.category; rank = [int](Num $h.rank_in_category)
        in_use = $(if ([int](Num $h.rank_in_category) -eq 1) { 'yes' } else { 'alternative' })
        address = $h.address; lat = $h.lat; lon = $h.lon
        capacity_eup_day = (Txt (Num $h.daily_eup_capacity) 2)
        dw_km = (Txt ($km / $w) 2); dw_min = (Txt ($mn / $w) 1); share_within_10min = (Txt ($w10 / $w) 3)
        score = (Txt (Num $h.weighted_score) 2); accessibility_score = (Txt (Num $h.accessibility_score) 1)
        access_verified = $h.access_verified; feasibility_score = $h.feasibility_score
        area_m2 = $h.available_area_m2; min_lettable_m2 = $h.min_lettable_m2
        rent_chf_m2_year = $h.rent_chf_m2_year; rent_note = $h.rent_note
        available_from = $h.available_from; lease_term = $h.lease_term; floor = $h.floor_level
        clear_height_m = $h.clear_height_m; floor_load_t_m2 = $h.floor_load_t_m2; loading = $h.loading_facilities
        truck_access = $h.truck_access; van_access = $h.van_access; staging = $h.staging_parking
        operating_hours = $h.operating_hour_restrictions; cst_link = $h.cst_network_link
        window_feasibility = $h.window_feasibility; evaluation_note = $h.evaluation_note
        equipment = $h.equipment_needed; future_risks = $h.future_risks
        pros = (Clean-List $h.pros); cons = (Clean-List $h.cons); conditions = (Clean-List $h.conditions)
        verification = $h.verification_status; source_note = $h.source_description
    })
}
foreach ($g in 'Inner city', 'City edge') {
    if (@($hubs | Where-Object { $_.category -eq $g -and $_.in_use -eq 'yes' }).Count -ne 1) { throw "need exactly one rank-1 hub in '$g'" }
}
$keep = @($hubs | ForEach-Object { $_.hub_id })
$access = @(Read-Table 'hub_kreis_metrics.csv' | Where-Object { $keep -contains $_.hub_id } | ForEach-Object {
    [pscustomobject][ordered]@{ hub_id = $_.hub_id; kreis = [int]$_.kreis; dw_km = (Txt (Num $_.dw_km) 2); dw_min = (Txt (Num $_.dw_min_adjusted) 1) }
})

# ---------------------------------------------------------------- peak factors
$peak = @(Read-Table 'demand_peak_factors.csv' | ForEach-Object {
    [pscustomobject][ordered]@{ name = $_.name; value = $_.value; unit = $_.unit; note = "workbook sheet '$($_.note)'" }
})

Write-Output "writing $out"
Write-Table 'customers.csv' $customers
Write-Table 'hubs.csv' $hubs
Write-Table 'hub_district_access.csv' $access
Write-Table 'demand_peak.csv' $peak
$act = @($customers | Where-Object { $active -contains $_.kreis })
$rcSum = ($act | Measure-Object roll_containers_day -Sum).Sum
Write-Output ("active Kreis {0}: {1} customers, {2} roll containers = {3} EUP per day" -f ($active -join '/'), $act.Count, $rcSum, ($rcSum * $EUP_PER_RC))
