# Builds Website/js/data/roads.js: the drivable OSM road graph around Kreis 4 + 5 (ODbL, (c) OpenStreetMap contributors).
# Source: map/zurich_roads.json (Overpass extract, `out geom`). Run from anywhere:
#   powershell -ExecutionPolicy Bypass -File Website/tools/build-roads.ps1
#
# What is kept per road piece ("edge" between two junctions):
#   class (OSM highway type), maxspeed tag (0 = untagged), one-way (reverse ways are flipped), hgv=no flag,
#   length in metres, and the shape between the two junctions.
# What is NOT here: speeds for untagged roads (those are ASSUMPTIONs: speed_kmh_<class> in assumptions.csv),
# congestion (urban_speed_factor) and vehicle limits - all applied in the browser so the jury can change them.

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Web.Extensions
$web  = Split-Path -Parent $PSScriptRoot
$repo = Split-Path -Parent $web
$src  = Join-Path $repo 'map\zurich_roads.json'
$out  = Join-Path $web 'js\data\roads.js'
$inv  = [Globalization.CultureInfo]::InvariantCulture

# study area: Kreis 4 + 5, both urban hubs (Pfingstweidstrasse, Altstetten) and a margin for detours
$latMin = 47.360; $latMax = 47.405; $lonMin = 8.462; $lonMax = 8.552
$scale = 1000000   # output coordinates are integers in 1e-6 degrees (about 0.1 m)

$classes = @('motorway','motorway_link','trunk','trunk_link','primary','primary_link','secondary','secondary_link',
             'tertiary','tertiary_link','unclassified','residential','living_street','service')
$classIdx = @{}; for ($i = 0; $i -lt $classes.Count; $i++) { $classIdx[$classes[$i]] = $i }
$skipService = @('parking_aisle','driveway','emergency_access','drive-through')

function Haversine($la1, $lo1, $la2, $lo2) {
    $r = 6371008.8; $p = [math]::PI / 180
    $dla = ($la2 - $la1) * $p; $dlo = ($lo2 - $lo1) * $p
    $a = [math]::Sin($dla / 2) * [math]::Sin($dla / 2) + [math]::Cos($la1 * $p) * [math]::Cos($la2 * $p) * [math]::Sin($dlo / 2) * [math]::Sin($dlo / 2)
    return 2 * $r * [math]::Asin([math]::Sqrt($a))
}
function Key($lat, $lon) { return ([long][math]::Round($lat * 1e7)).ToString() + '_' + ([long][math]::Round($lon * 1e7)).ToString() }

$ser = New-Object System.Web.Script.Serialization.JavaScriptSerializer
$ser.MaxJsonLength = [int]::MaxValue; $ser.RecursionLimit = 100
$data = $ser.DeserializeObject([IO.File]::ReadAllText($src))

# ---- 1. pick drivable ways inside the study area
$ways = New-Object Collections.Generic.List[object]
$skipped = @{ access = 0; type = 0; outside = 0; service = 0 }
foreach ($e in $data['elements']) {
    $t = $e['tags']
    $hw = $t['highway']
    if (-not $classIdx.ContainsKey($hw)) { $skipped.type++; continue }
    $blocked = $false
    foreach ($k in 'access', 'motor_vehicle', 'vehicle') { if ($t.ContainsKey($k) -and ($t[$k] -eq 'no' -or $t[$k] -eq 'private')) { $blocked = $true } }
    if ($t.ContainsKey('motor_vehicle') -and @('delivery','destination','yes','permissive') -contains $t['motor_vehicle']) { $blocked = $false }
    if ($blocked) { $skipped.access++; continue }
    if ($hw -eq 'service' -and $t.ContainsKey('service') -and ($skipService -contains $t['service'])) { $skipped.service++; continue }
    $pts = $e['geometry']
    $inside = $false
    foreach ($p in $pts) { if ($p['lat'] -ge $latMin -and $p['lat'] -le $latMax -and $p['lon'] -ge $lonMin -and $p['lon'] -le $lonMax) { $inside = $true; break } }
    if (-not $inside) { $skipped.outside++; continue }
    $ow = 0
    $v = $t['oneway']
    if ($v -eq 'yes' -or $v -eq 'true' -or $v -eq '1') { $ow = 1 }
    elseif ($v -eq '-1') { $ow = -1 }
    elseif ($t['junction'] -eq 'roundabout' -or $t['junction'] -eq 'circular' -or $hw -eq 'motorway' -or $hw -eq 'motorway_link') { $ow = 1 }
    $ms = 0
    if ($t.ContainsKey('maxspeed')) {
        $s = "$($t['maxspeed'])".Trim()
        if ($s -match '^(\d+)$') { $ms = [int]$s }
        elseif ($s -eq 'walk') { $ms = 7 }
    }
    $hgvNo = ($t.ContainsKey('hgv') -and $t['hgv'] -eq 'no')
    $ways.Add(@{ pts = $pts; ow = $ow; ms = $ms; cls = $classIdx[$hw]; hgvNo = $hgvNo })
}
Write-Output ("ways kept: {0}; skipped: type {1}, access {2}, service {3}, outside {4}" -f $ways.Count, $skipped.type, $skipped.access, $skipped.service, $skipped.outside)

# ---- 2. junctions = coordinates used by more than one way (or twice by one way) and way endpoints
$count = @{}
foreach ($w in $ways) { foreach ($p in $w.pts) { $k = Key $p['lat'] $p['lon']; $count[$k] = 1 + [int]$count[$k] } }

# ---- 3. cut ways at junctions into edges
$nodeId = @{}; $nodes = New-Object Collections.Generic.List[object]
function NodeOf($lat, $lon) {
    $k = Key $lat $lon
    if (-not $nodeId.ContainsKey($k)) { $nodeId[$k] = $nodes.Count; $nodes.Add(@($lat, $lon)) }
    return $nodeId[$k]
}
$edges = New-Object Collections.Generic.List[object]
foreach ($w in $ways) {
    $pts = $w.pts; $n = $pts.Count
    if ($n -lt 2) { continue }
    $start = 0
    for ($i = 1; $i -lt $n; $i++) {
        $k = Key $pts[$i]['lat'] $pts[$i]['lon']
        if ($i -eq $n - 1 -or $count[$k] -gt 1) {
            $seg = @(); $len = 0.0
            for ($j = $start; $j -le $i; $j++) {
                $seg += , @([double]$pts[$j]['lat'], [double]$pts[$j]['lon'])
                if ($j -gt $start) { $len += Haversine $pts[$j - 1]['lat'] $pts[$j - 1]['lon'] $pts[$j]['lat'] $pts[$j]['lon'] }
            }
            $start = $i
            if ($len -lt 0.5) { continue }
            if ($w.ow -eq -1) { [array]::Reverse($seg) }
            $a = NodeOf $seg[0][0] $seg[0][1]
            $b = NodeOf $seg[$seg.Count - 1][0] $seg[$seg.Count - 1][1]
            if ($a -eq $b -and $seg.Count -lt 4) { continue }
            $flags = 0
            if ($w.ow -ne 0) { $flags += 1 }      # 1 = only a -> b
            if ($w.hgvNo) { $flags += 2 }         # 2 = closed to heavy goods vehicles
            $edges.Add(@{ a = $a; b = $b; cls = $w.cls; ms = $w.ms; flags = $flags; len = $len; seg = $seg })
        }
    }
}
Write-Output ("junction nodes: {0}; edges: {1}" -f $nodes.Count, $edges.Count)

# ---- 4. write the JS file
function S($v) { return [long][math]::Round($v * $scale) }
$sb = New-Object Text.StringBuilder
[void]$sb.AppendLine('// GENERATED by Website/tools/build-roads.ps1 from map/zurich_roads.json (OpenStreetMap, ODbL). Do not edit by hand.')
[void]$sb.AppendLine('// Coordinates are integers in 1e-6 degrees. edges: [from, to, class, maxspeed (0 = untagged), flags (1 one-way a->b, 2 no HGV), metres, shape]')
[void]$sb.AppendLine('// shape = interior vertices as delta pairs (dlat, dlon), the first one relative to the from-node.')
[void]$sb.AppendLine('window.CST_DATA = window.CST_DATA || {};')
[void]$sb.AppendLine('window.CST_DATA.roads = {')
[void]$sb.AppendLine('  scale: ' + $scale + ',')
[void]$sb.AppendLine('  classes: [' + (($classes | ForEach-Object { '"' + $_ + '"' }) -join ',') + '],')
$nl = New-Object Collections.Generic.List[string]
foreach ($nd in $nodes) { $nl.Add((S $nd[0]).ToString()); $nl.Add((S $nd[1]).ToString()) }
[void]$sb.AppendLine('  nodes: [' + ($nl -join ',') + '],')
[void]$sb.AppendLine('  edges: [')
foreach ($ed in $edges) {
    $seg = $ed.seg
    $pla = S $seg[0][0]; $plo = S $seg[0][1]
    $sh = New-Object Collections.Generic.List[string]
    for ($j = 1; $j -lt $seg.Count - 1; $j++) {
        $la = S $seg[$j][0]; $lo = S $seg[$j][1]
        $sh.Add(($la - $pla).ToString()); $sh.Add(($lo - $plo).ToString()); $pla = $la; $plo = $lo
    }
    [void]$sb.AppendLine(('    [{0},{1},{2},{3},{4},{5},[{6}]],' -f $ed.a, $ed.b, $ed.cls, $ed.ms, $ed.flags, ([math]::Round($ed.len, 1)).ToString($inv), ($sh -join ',')))
}
[void]$sb.AppendLine('  ],')
[void]$sb.AppendLine('};')
[IO.File]::WriteAllText($out, $sb.ToString(), (New-Object Text.UTF8Encoding($false)))
Write-Output ("roads.js written: {0:N0} KB" -f ((Get-Item $out).Length / 1KB))
