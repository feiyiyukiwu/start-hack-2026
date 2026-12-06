# Builds Website/js/data/workbook.js from the compact customer and hub sheet (Website/data/sheet/*.csv).
#   powershell -ExecutionPolicy Bypass -File Website/tools/build-sheet.ps1      (build-data.ps1 also runs it)
#
# Only districts whose status is `active` in data/sheet/districts.csv reach the browser. Hidden districts
# (Kreis 1 for now) stay in the sheet but are not in the markers, the customer list, the totals or the hub texts.
#
# The website loads workbook.js after params.js and geo.js and overrides:
#   CST_DATA.customers   -> the sheet's supermarkets and restaurants of the active districts
#   CST_DATA.categories  -> 'restaurant' and 'supermarket': mean demand and delivery window (categories.csv)
#   hub_lat/hub_lon, hub_edge_lat/hub_edge_lon -> the hubs with in_use = yes
# Demand: roll_containers_day x 0.5 EUP per roll container. Every customer keeps its own demand through the
# factor in CST_DATA.customers (5th value), so category mean x factor = the customer's sheet demand.

$ErrorActionPreference = 'Stop'
$web  = Split-Path -Parent $PSScriptRoot
$db   = Join-Path $web 'data\sheet'
$out  = Join-Path $web 'js\data\workbook.js'
$inv  = [Globalization.CultureInfo]::InvariantCulture
$EUP_PER_RC = 0.5
$SOURCE = 'Hack_locations_Hub_optimization_cleaned.xlsx, compact sheet Website/data/sheet'

function Read-Table($name) {
    $p = Join-Path $db $name
    if (-not (Test-Path $p)) { throw "file not found: $p" }
    return @(Import-Csv -Path $p -Encoding UTF8)
}
function Num($s, $what) {
    $v = 0.0
    if ([double]::TryParse(("$s").Trim(), [Globalization.NumberStyles]::Float, $inv, [ref]$v)) { return $v }
    if ($what) { throw "$what is not a number: '$s'" }
    return $null
}
function Opt($s) { if ("$s".Trim()) { return "$s".Trim() } return $null }   # empty cell -> null
function Rnd($v, $d) { return [math]::Round([double]$v, $d) }
function Json($o) { return (ConvertTo-Json -InputObject $o -Depth 10 -Compress) }
function List($txt) { if (-not "$txt".Trim()) { return ,@() } return ,@("$txt" -split ' \| ' | ForEach-Object { $_.Trim() } | Where-Object { $_ }) }

# ---------------------------------------------------------------- districts
$districts = Read-Table 'districts.csv'
$active = @($districts | Where-Object { $_.status.Trim().ToLower() -eq 'active' } | ForEach-Object { [int]$_.kreis } | Sort-Object)
if (-not $active.Count) { throw 'no active district in districts.csv' }
$hidden = @($districts | Where-Object { $active -notcontains [int]$_.kreis } | ForEach-Object { [int]$_.kreis })
$dname = @{}; foreach ($d in $districts) { $dname[[int]$d.kreis] = $d.name }

# ---------------------------------------------------------------- customers (order: supermarkets, then restaurants)
$all = Read-Table 'customers.csv'
foreach ($c in $all) {
    if ($c.category -ne 'supermarket' -and $c.category -ne 'restaurant') { throw "$($c.id): category must be supermarket or restaurant, not '$($c.category)'" }
    $rc = Num $c.roll_containers_day "$($c.id) roll_containers_day"
    if ($rc -lt 1 -or $rc -ne [math]::Floor($rc)) { throw "$($c.id): roll_containers_day must be a whole number >= 1, not '$($c.roll_containers_day)'" }
    [void](Num $c.lat "$($c.id) lat"); [void](Num $c.lon "$($c.id) lon")
    if ($c.premium_early -ne 'yes' -and $c.premium_early -ne 'no') { throw "$($c.id): premium_early must be yes or no, not '$($c.premium_early)'" }
}
$act = @($all | Where-Object { $active -contains [int]$_.kreis })
$sm = @($act | Where-Object { $_.category -eq 'supermarket' })
$rest = @($act | Where-Object { $_.category -eq 'restaurant' })
if (-not $sm.Count -or -not $rest.Count) { throw 'need at least one supermarket and one restaurant in the active districts' }
function Eup($c) { return [int]$c.roll_containers_day * $EUP_PER_RC }
$meanS = ($sm | ForEach-Object { Eup $_ } | Measure-Object -Sum).Sum / $sm.Count
$meanR = ($rest | ForEach-Object { Eup $_ } | Measure-Object -Sum).Sum / $rest.Count

$tuples = New-Object Collections.Generic.List[object]
$detail = New-Object Collections.Generic.List[object]
foreach ($c in @($sm) + @($rest)) {
    $e = Eup $c; $mean = if ($c.category -eq 'supermarket') { $meanS } else { $meanR }
    $prem = if ($c.premium_early -eq 'yes') { 1 } else { 0 }   # 6th value: willing to pay for premium early delivery (ASSUMPTION, see make-sheet.ps1)
    $tuples.Add(@((Num $c.lat), (Num $c.lon), $c.category, $c.name, ($e / $mean), $prem))
    $d = [ordered]@{ id = $c.id; kind = $c.category; name = $c.name; kreis = [int]$c.kreis; address = $c.address; type = $c.type
        roll_containers_day = [int]$c.roll_containers_day; eup_day = $e; window = $c.delivery_window
        per_week_separate = (Num $c.deliveries_week_separate); per_week_bundled = (Num $c.deliveries_week_bundled); carrier = $c.load_carrier; premium = ($prem -eq 1) }
    if ($c.category -eq 'supermarket') { $d.brand = $c.brand }
    $detail.Add($d)
}

# ---------------------------------------------------------------- demand summary (active districts only)
$byK = [ordered]@{}
foreach ($k in $active) { $byK["$k"] = [ordered]@{ kreis = $k; supermarkets = 0; restaurants = 0; eup_supermarkets = 0.0; eup_restaurants = 0.0; eup_total = 0.0 } }
foreach ($d in $detail) {
    $k = $byK["$($d.kreis)"]   # string keys: an int index on an ordered dictionary means position, not key
    if ($d.kind -eq 'supermarket') { $k.supermarkets++; $k.eup_supermarkets += $d.eup_day } else { $k.restaurants++; $k.eup_restaurants += $d.eup_day }
    $k.eup_total += $d.eup_day
}
$eupS = ($sm | ForEach-Object { Eup $_ } | Measure-Object -Sum).Sum
$eupR = ($rest | ForEach-Object { Eup $_ } | Measure-Object -Sum).Sum
$eupWeek = ($act | ForEach-Object { (Eup $_) * (Num $_.delivery_days_week "$($_.id) delivery_days_week") } | Measure-Object -Sum).Sum
$pk = @{}; foreach ($r in (Read-Table 'demand_peak.csv')) { $pk[$r.name] = Num $r.value $r.name }
$peak = $eupS * $pk['peak_weekday_factor_supermarket'] * $pk['peak_month_factor_supermarket'] + $eupR * $pk['peak_weekday_factor_restaurant'] * $pk['peak_month_factor_restaurant']
$sepWeek = 0.0; $bunWeek = 0.0
foreach ($d in $detail) {
    $s = if ($null -ne $d.per_week_separate) { $d.per_week_separate } else { 0 }
    $sepWeek += $s
    $bunWeek += $(if ($null -ne $d.per_week_bundled) { $d.per_week_bundled } else { $s })   # supermarkets: one profile (separate = bundled)
}
function Group-Sum($rows, $key, $label, $countName) {
    $g = [ordered]@{}
    foreach ($d in $rows) { $n = $d[$key]; if (-not $g.Contains($n)) { $g[$n] = @{ n = 0; e = 0.0 } }; $g[$n].n++; $g[$n].e += $d.eup_day }
    return @($g.Keys | ForEach-Object { [ordered]@{ $label = $_; $countName = $g[$_].n; eup_day = (Rnd $g[$_].e 2) } })
}
$dS = @($detail | Where-Object { $_.kind -eq 'supermarket' }); $dR = @($detail | Where-Object { $_.kind -eq 'restaurant' })
$summary = [ordered]@{
    customers = $detail.Count; supermarkets = $sm.Count; restaurants = $rest.Count
    eup_day = (Rnd ($eupS + $eupR) 2); eup_supermarkets = (Rnd $eupS 2); eup_restaurants = (Rnd $eupR 2)
    roll_containers_day = [int](($act | Measure-Object roll_containers_day -Sum).Sum)
    eup_week = (Rnd $eupWeek 1); peak_eup_day = (Rnd $peak 1); peak_ratio = (Rnd ($peak / ($eupS + $eupR)) 3)
    deliveries_day_separate = (Rnd ($sepWeek / 7) 1); deliveries_day_bundled = (Rnd ($bunWeek / 7) 1)
    by_kreis = @($byK.Values | ForEach-Object { [ordered]@{ kreis = $_.kreis; supermarkets = $_.supermarkets; restaurants = $_.restaurants
        eup_supermarkets = (Rnd $_.eup_supermarkets 2); eup_restaurants = (Rnd $_.eup_restaurants 2); eup_total = (Rnd $_.eup_total 2) } })
    brands = @(Group-Sum $dS 'brand' 'brand' 'stores' | Sort-Object { -$_.eup_day })
    restaurant_types = @(Group-Sum $dR 'type' 'type' 'count' | Sort-Object { -$_.count })
    load_carriers = @(Group-Sum $detail 'carrier' 'carrier' 'customers' | Sort-Object { -$_.customers })
    top_supermarkets = @($dS | Sort-Object { -$_.eup_day } | Select-Object -First 8 | ForEach-Object { [ordered]@{ name = $_.name; kreis = $_.kreis; eup_day = $_.eup_day } })
    top_restaurants = @($dR | Sort-Object { -$_.eup_day } | Select-Object -First 8 | ForEach-Object { [ordered]@{ name = $_.name; kreis = $_.kreis; type = $_.type; eup_day = $_.eup_day } })
}

# ---------------------------------------------------------------- categories (mean demand + window)
$cats = [ordered]@{}
foreach ($r in (Read-Table 'categories.csv')) {
    $n = $r.category.Trim(); $cnt = if ($n -eq 'supermarket') { $sm.Count } else { $rest.Count }
    $cats[$n] = [ordered]@{ eup_per_day = $(if ($n -eq 'supermarket') { $meanS } else { $meanR })
        window_start_h = (Num $r.window_start_h "$n window_start_h"); window_end_h = (Num $r.window_end_h "$n window_end_h")
        source = "$($r.source); demand: $SOURCE"
        note = "mean of $cnt customers in Kreis $($active -join '/'), whole roll containers (0.5 EUP each); each customer keeps its own demand (factor); $($r.note)" }
}
foreach ($n in 'restaurant', 'supermarket') { if (-not $cats.Contains($n)) { throw "categories.csv has no row for '$n'" } }

# ---------------------------------------------------------------- hubs
$access = Read-Table 'hub_district_access.csv'
$hubs = New-Object Collections.Generic.List[object]
foreach ($h in (Read-Table 'hubs.csv')) {
    $cap = Num $h.capacity_eup_day "$($h.hub_id) capacity_eup_day"
    $hubs.Add([ordered]@{
        id = $h.hub_id; name = $h.name; category = $h.category; rank = [int](Num $h.rank "$($h.hub_id) rank"); in_use = ($h.in_use -eq 'yes')
        score = (Num $h.score); address = $h.address; lat = (Num $h.lat "$($h.hub_id) lat"); lon = (Num $h.lon "$($h.hub_id) lon")
        area_m2 = (Num $h.area_m2); min_lettable_m2 = (Num $h.min_lettable_m2); rent_chf_m2_year = (Num $h.rent_chf_m2_year); rent_note = (Opt $h.rent_note)
        available_from = (Opt $h.available_from); lease_term = (Opt $h.lease_term); floor = (Opt $h.floor)
        clear_height_m = (Num $h.clear_height_m); floor_load_t_m2 = (Num $h.floor_load_t_m2); loading = (Opt $h.loading)
        truck_access = (Opt $h.truck_access); van_access = (Opt $h.van_access); staging = (Opt $h.staging)
        operating_hours = (Opt $h.operating_hours); cst_link = (Opt $h.cst_link); capacity_eup_day = $cap
        capacity_vs_avg_day = (Rnd ($cap / $summary.eup_day) 2); capacity_vs_peak_day = (Rnd ($cap / $summary.peak_eup_day) 2)
        accessibility_score = (Num $h.accessibility_score); feasibility_score = (Num $h.feasibility_score); access_verified = $h.access_verified
        evaluation_note = (Opt $h.evaluation_note); window_feasibility = (Opt $h.window_feasibility); equipment = (Opt $h.equipment)
        future_risks = (Opt $h.future_risks); verification = (Opt $h.verification); source_note = (Opt $h.source_note)
        pros = (List $h.pros); cons = (List $h.cons); conditions = (List $h.conditions)
        dw_km = (Num $h.dw_km "$($h.hub_id) dw_km"); dw_min = (Num $h.dw_min "$($h.hub_id) dw_min"); share_within_10min = (Num $h.share_within_10min "$($h.hub_id) share_within_10min")
        by_kreis = @($access | Where-Object { $_.hub_id -eq $h.hub_id -and $active -contains [int]$_.kreis } | ForEach-Object {
            [ordered]@{ kreis = [int]$_.kreis; dw_km = (Num $_.dw_km); dw_min = (Num $_.dw_min) } })
    })
}
$inUse = @{}
foreach ($h in $hubs) { if ($h.in_use) { if ($inUse.ContainsKey($h.category)) { throw "two hubs in use in '$($h.category)'" }; $inUse[$h.category] = $h } }
foreach ($g in 'Inner city', 'City edge') { if (-not $inUse.ContainsKey($g)) { throw "no hub with in_use = yes in '$g'" } }
$ic = $inUse['Inner city']; $ce = $inUse['City edge']
$hsrc = "$SOURCE, hubs.csv (in_use = yes); workbook sheets 'Hub Candidates' and 'Hub Scoring & Sensitivity'"
$params = [ordered]@{
    hub_lat = [ordered]@{ value = $ic.lat; unit = 'deg'; origin = 'ASSUMPTION'; source = $hsrc; note = "inner-city hub: $($ic.name), $($ic.address)" }
    hub_lon = [ordered]@{ value = $ic.lon; unit = 'deg'; origin = 'ASSUMPTION'; source = $hsrc; note = "inner-city hub: $($ic.name)" }
    hub_edge_lat = [ordered]@{ value = $ce.lat; unit = 'deg'; origin = 'ASSUMPTION'; source = $hsrc; note = "city-edge hub: $($ce.name), $($ce.address)" }
    hub_edge_lon = [ordered]@{ value = $ce.lon; unit = 'deg'; origin = 'ASSUMPTION'; source = $hsrc; note = "city-edge hub: $($ce.name)" }
}

$data = [ordered]@{
    source = $SOURCE; active_kreis = $active; eup_per_roll_container = $EUP_PER_RC
    districts = @($active | ForEach-Object { [ordered]@{ kreis = $_; name = $dname[$_] } })
    summary = $summary; hubs = $hubs.ToArray(); detail = $detail.ToArray()
    note_ranking = 'Ranking and score are taken as is from the workbook (base weights).'
}
$js = "// GENERATED by Website/tools/build-sheet.ps1 from Website/data/sheet/*.csv. Do not edit by hand.`n" +
      "// Active districts: Kreis $($active -join ', '). Hidden districts are not in this file. Project data: keep local.`n" +
      "window.CST_DATA = window.CST_DATA || {};`n" +
      "window.CST_DATA.workbook = " + (Json $data) + ";`n" +
      "window.CST_DATA.customers = " + (Json $tuples.ToArray()) + ";`n" +
      "(function (c) { Object.keys(c).forEach(function (k) { Object.assign(window.CST_DATA.categories[k], c[k]); }); })(" + (Json $cats) + ");`n" +
      "Object.assign(window.CST_DATA.params, " + (Json $params) + ");`n"

# leak check: nothing of a hidden district may be in the output
foreach ($k in $hidden) {
    if (($js -replace "Kreis ${k}0", '') -match "Kreis $k\b") { throw "text 'Kreis $k' found in the output" }
    foreach ($c in @($all | Where-Object { [int]$_.kreis -eq $k })) {
        if ($js.Contains('"' + $c.id + '"')) { throw "hidden record $($c.id) found in the output" }
        if ($js.Contains($c.address)) { throw "hidden customer $($c.id) leaked (address)" }
    }
}
[IO.File]::WriteAllText($out, $js, (New-Object Text.UTF8Encoding($false)))
Write-Output ("workbook.js: Kreis {0}, {1} supermarkets + {2} restaurants = {3} roll containers = {4} EUP/day; hubs in use: {5}, {6}; hidden: Kreis {7}" -f `
    ($active -join '/'), $sm.Count, $rest.Count, $summary.roll_containers_day, $summary.eup_day, $ic.id, $ce.id, $(if ($hidden.Count) { $hidden -join '/' } else { '-' }))
