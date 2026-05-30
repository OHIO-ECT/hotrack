<#
.SYNOPSIS
  Distill real front-panel art from the (gitignored) vendor Visio stencils
  into images/faces/<catalogId>-front.png for the Hotrack rack view.

.DESCRIPTION
  Maintainer-side tool. NOT shipped, NOT run at deploy. Reads
  reference/stencils/*.zip (each holds nested .vssx OOXML stencils) and, for
  each id in mapping.json, resolves the named master shape to its embedded
  media, rasterizes EMF -> PNG via LibreOffice, trims whitespace + downscales,
  and writes images/faces/<id>-front.png. The committed PNGs are the artifact;
  the source binaries stay gitignored.

  Legacy binary .vss stencils (HPE, Cisco Catalyst, Pure, Eaton) have no XML to
  walk - mark them "manual": true in mapping.json, hand-export the shape from
  LibreOffice Draw, then feed it back through -NormalizeOnly.

.PARAMETER List
  Dump every master NameU in the stencils inside the named zip (curation aid),
  e.g.  -List Dell-PowerEdge-RackServers.zip   (optionally -Filter R650).

.PARAMETER Only
  Process a single catalog id from mapping.json instead of all of them.

.PARAMETER NormalizeOnly
  Trim+resize an already-exported image into images/faces/<Id>-front.png
  (used for the manual legacy-.vss path). Requires -Id.

.EXAMPLE
  ./extract-faces.ps1 -List Dell-PowerEdge-RackServers.zip -Filter R650
  ./extract-faces.ps1 -Only dell-poweredge-r650
  ./extract-faces.ps1                       # process every non-manual mapping entry
  ./extract-faces.ps1 -NormalizeOnly C:\tmp\dl360.png -Id hpe-proliant-dl360-gen11
#>
[CmdletBinding()]
param(
  [string]$List,
  [string]$Filter,
  [string]$Only,
  [string]$NormalizeOnly,
  [string]$Id,
  [ValidateSet('front','rear')][string]$Side = 'front',   # which face to extract (UI16=front, UI17=rear)
  [switch]$Composite,                                       # F8: overlay ALL layers (multi-layer rears) instead of Pick-BestLayer
  [int]$MaxWidth = 1000
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
Add-Type -AssemblyName System.Drawing

$Root      = Split-Path (Split-Path $PSScriptRoot -Parent) -Parent   # repo root
$StencilDir= Join-Path $Root 'reference\stencils'
$OutDir    = Join-Path $Root 'images\faces'
$MapPath   = Join-Path $PSScriptRoot 'mapping.json'
$Soffice   = 'C:\Program Files\LibreOffice\program\soffice.exe'
$Tmp       = Join-Path $env:TEMP 'hotrack-faces'
$LoProfile = Join-Path $env:TEMP 'hotrack-faces-loprofile'   # NB: $Profile is a built-in automatic var
New-Item -ItemType Directory -Force -Path $OutDir, $Tmp | Out-Null

# ── nested-zip + OOXML helpers ────────────────────────────────────────────
function Open-Nested($zipPath, $vssxName) {
  $outer = [System.IO.Compression.ZipFile]::OpenRead($zipPath)
  $e = $outer.Entries | Where-Object { $_.Name -eq $vssxName } | Select-Object -First 1
  if (-not $e) { $outer.Dispose(); throw "vssx '$vssxName' not in $zipPath" }
  $ms = New-Object System.IO.MemoryStream
  $s = $e.Open(); $s.CopyTo($ms); $s.Close(); $ms.Position = 0
  $inner = New-Object System.IO.Compression.ZipArchive($ms, [System.IO.Compression.ZipArchiveMode]::Read)
  return @{ outer = $outer; inner = $inner }
}
function Get-VssxNames($zipPath) {
  $outer = [System.IO.Compression.ZipFile]::OpenRead($zipPath)
  # Skip AppleDouble (._*) resource forks - they are not real archives.
  $names = $outer.Entries |
    Where-Object { $_.Name -like '*.vssx' -and $_.Name -notlike '._*' -and $_.FullName -notlike '__MACOSX/*' } |
    ForEach-Object { $_.Name }
  $outer.Dispose(); return $names
}
function Read-Entry($zip, $path) {
  $e = $zip.Entries | Where-Object { $_.FullName -eq $path } | Select-Object -First 1
  if (-not $e) { return $null }
  $r = New-Object System.IO.StreamReader($e.Open()); $t = $r.ReadToEnd(); $r.Close(); return $t
}
function Save-Entry($zip, $path, $out) {
  $e = $zip.Entries | Where-Object { $_.FullName -eq $path } | Select-Object -First 1
  if (-not $e) { return $false }
  $fs = [System.IO.File]::Create($out); $es = $e.Open(); $es.CopyTo($fs); $es.Close(); $fs.Close(); return $true
}
function Get-Masters($inner) {
  $mx = Read-Entry $inner 'visio/masters/masters.xml'
  if (-not $mx) { return @() }
  # Visio exports attributes single- OR double-quoted depending on the tool;
  # match either so every vendor's masters.xml parses.
  ($mx -split '<Master ') | Where-Object { $_ -match "^ID=[`"']\d+[`"']" } | ForEach-Object {
    [pscustomobject]@{
      ID    = ([regex]::Match($_, "^ID=[`"'](\d+)[`"']")).Groups[1].Value
      NameU = ([regex]::Match($_, "NameU=[`"']([^`"']*)[`"']")).Groups[1].Value
      RelId = ([regex]::Match($_, "r:id=[`"']([^`"']+)[`"']")).Groups[1].Value
    }
  }
}
# NameU -> list of media targets (e.g. ../media/image234.emf)
function Get-MasterMedia($inner, $nameU) {
  $m = Get-Masters $inner | Where-Object { $_.NameU -eq $nameU } | Select-Object -First 1
  if (-not $m -or -not $m.RelId) { return $null }
  $mrels = Read-Entry $inner 'visio/masters/_rels/masters.xml.rels'
  $rel = [regex]::Match($mrels, "<Relationship[^>]*Id=`"$($m.RelId)`"[^>]*>").Value
  $target = ([regex]::Match($rel, 'Target="([^"]+)"')).Groups[1].Value
  if (-not $target) { return $null }
  $masterFile = ($target -replace '^.*/', '')
  $childRels = Read-Entry $inner "visio/masters/_rels/$masterFile.rels"
  if (-not $childRels) { return $null }
  [regex]::Matches($childRels, 'Target="([^"]+)"') |
    ForEach-Object { $_.Groups[1].Value } | Where-Object { $_ -match 'media' }
}

# ── image trim + downscale (GDI+) ─────────────────────────────────────────
# Content bounding box of a PNG (background = transparent OR near-white).
# Returns @{minX;minY;maxX;maxY;w;h;area} or $null for a blank image.
function Get-Bbox($path) {
  $bmp = New-Object System.Drawing.Bitmap($path)
  $w = $bmp.Width; $h = $bmp.Height
  $rect = New-Object System.Drawing.Rectangle 0, 0, $w, $h
  $bd = $bmp.LockBits($rect, [System.Drawing.Imaging.ImageLockMode]::ReadOnly, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $stride = $bd.Stride
  $buf = New-Object byte[] ($stride * $h)
  [System.Runtime.InteropServices.Marshal]::Copy($bd.Scan0, $buf, 0, $buf.Length)
  $bmp.UnlockBits($bd); $bmp.Dispose()
  $minX = $w; $minY = $h; $maxX = -1; $maxY = -1
  for ($y = 0; $y -lt $h; $y++) {
    $row = $y * $stride
    for ($x = 0; $x -lt $w; $x++) {
      $i = $row + $x * 4
      # BGRA. Background = transparent or near-white.
      $bg = ($buf[$i + 3] -lt 16) -or ($buf[$i] -gt 244 -and $buf[$i + 1] -gt 244 -and $buf[$i + 2] -gt 244)
      if (-not $bg) {
        if ($x -lt $minX) { $minX = $x }; if ($x -gt $maxX) { $maxX = $x }
        if ($y -lt $minY) { $minY = $y }; if ($y -gt $maxY) { $maxY = $y }
      }
    }
  }
  if ($maxX -lt 0) { return $null }
  @{ minX = $minX; minY = $minY; maxX = $maxX; maxY = $maxY;
     w = ($maxX - $minX + 1); h = ($maxY - $minY + 1); area = ($maxX - $minX + 1) * ($maxY - $minY + 1) }
}
function Trim-Resize($inPath, $outPath, $maxW) {
  $bb = Get-Bbox $inPath
  if (-not $bb) { return $false }                          # blank image
  $bmp = New-Object System.Drawing.Bitmap($inPath)
  $pad = 4
  $minX = [Math]::Max(0, $bb.minX - $pad); $minY = [Math]::Max(0, $bb.minY - $pad)
  $maxX = [Math]::Min($bmp.Width - 1, $bb.maxX + $pad); $maxY = [Math]::Min($bmp.Height - 1, $bb.maxY + $pad)
  $cw = $maxX - $minX + 1; $ch = $maxY - $minY + 1
  $crop = New-Object System.Drawing.Bitmap $cw, $ch, ([System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($crop)
  $g.DrawImage($bmp, (New-Object System.Drawing.Rectangle 0, 0, $cw, $ch), (New-Object System.Drawing.Rectangle $minX, $minY, $cw, $ch), [System.Drawing.GraphicsUnit]::Pixel)
  $g.Dispose(); $bmp.Dispose()
  $final = $crop
  if ($maxW -gt 0 -and $cw -gt $maxW) {
    $nh = [int][Math]::Round($ch * $maxW / $cw)
    $rz = New-Object System.Drawing.Bitmap $maxW, $nh, ([System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g2 = [System.Drawing.Graphics]::FromImage($rz)
    $g2.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g2.DrawImage($crop, 0, 0, $maxW, $nh)
    $g2.Dispose(); $crop.Dispose(); $final = $rz
  }
  $final.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)
  $dim = "$($final.Width)x$($final.Height)"; $final.Dispose()
  return $dim
}
# Rasterize one or more EMFs to PNG in one LibreOffice invocation. Returns the
# map emfPath -> pngPath for the ones that converted.
function Convert-Emf([string[]]$emfPaths) {
  $argList = @("-env:UserInstallation=file:///$($LoProfile -replace '\\','/')",
    '--headless', '--convert-to', 'png', '--outdir', $Tmp) + $emfPaths
  & $Soffice @argList | Out-Null
  $out = @{}
  foreach ($e in $emfPaths) {
    $png = Join-Path $Tmp ([System.IO.Path]::GetFileNameWithoutExtension($e) + '.png')
    if (Test-Path $png) { $out[$e] = $png }
  }
  return $out
}
# A master may reference several image layers (chassis + small overlays like a
# status icon, the blue LCD, or a faint model watermark). The complete front is
# the layer that spans the full rack WIDTH - overlays are either narrow (the
# control-panel ear) or short (the watermark). Width discriminates better than
# area, since a tall-thin ear has a large bbox area despite little content.
# (Dell/Lenovo bake the drives into the chassis layer, so no compositing needed.)
function Pick-BestLayer([string[]]$pngPaths) {
  $best = $null; $bestW = -1; $bestArea = -1
  foreach ($p in $pngPaths) {
    $bb = Get-Bbox $p
    if (-not $bb) { continue }
    # width primary; area breaks near-ties (within 5% width)
    if ($bb.w -gt $bestW * 1.05) { $bestW = $bb.w; $bestArea = $bb.area; $best = $p }
    elseif ($bb.w -ge $bestW * 0.95 -and $bb.area -gt $bestArea) { $bestW = [Math]::Max($bestW, $bb.w); $bestArea = $bb.area; $best = $p }
  }
  return $best
}

# -Composite (F8): some REAR masters split the chassis across several layers
# (frame + PSU bank + I/O module), so Pick-BestLayer's single-widest choice is
# only a partial sub-component. Each layer's EMF rasterizes to the SAME canvas
# (it encodes the full master bounds), so overlay them at (0,0) in document
# order to rebuild the whole face. The layers carry an OPAQUE WHITE background,
# which would erase the layer beneath - colour-key near-white to transparent on
# each before drawing. Returns a temp composite PNG path (or $null on failure).
function Composite-Layers([string[]]$orderedPngs) {
  $maxW = 0; $maxH = 0
  foreach ($p in $orderedPngs) { $b = New-Object System.Drawing.Bitmap($p); if ($b.Width -gt $maxW) { $maxW = $b.Width }; if ($b.Height -gt $maxH) { $maxH = $b.Height }; $b.Dispose() }
  if ($maxW -le 0) { return $null }
  $canvas = New-Object System.Drawing.Bitmap $maxW, $maxH, ([System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($canvas)
  $g.CompositingMode = [System.Drawing.Drawing2D.CompositingMode]::SourceOver
  foreach ($p in $orderedPngs) {
    $b = New-Object System.Drawing.Bitmap($p)
    $r = New-Object System.Drawing.Rectangle 0, 0, $b.Width, $b.Height
    $bd = $b.LockBits($r, [System.Drawing.Imaging.ImageLockMode]::ReadWrite, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $buf = New-Object byte[] ($bd.Stride * $b.Height); [System.Runtime.InteropServices.Marshal]::Copy($bd.Scan0, $buf, 0, $buf.Length)
    for ($k = 0; $k -lt $buf.Length; $k += 4) { if ($buf[$k] -gt 244 -and $buf[$k+1] -gt 244 -and $buf[$k+2] -gt 244) { $buf[$k+3] = 0 } }
    [System.Runtime.InteropServices.Marshal]::Copy($buf, 0, $bd.Scan0, $buf.Length); $b.UnlockBits($bd)
    $g.DrawImage($b, 0, 0, $b.Width, $b.Height); $b.Dispose()
  }
  $g.Dispose()
  $out = Join-Path $Tmp ('composite-' + [System.IO.Path]::GetRandomFileName() + '.png')
  $canvas.Save($out, [System.Drawing.Imaging.ImageFormat]::Png); $canvas.Dispose()
  return $out
}

# ── modes ─────────────────────────────────────────────────────────────────
if ($List) {
  $zipPath = Join-Path $StencilDir $List
  if (-not (Test-Path $zipPath)) { throw "no such zip: $zipPath" }
  foreach ($vssx in (Get-VssxNames $zipPath)) {
    "===== $vssx ====="
    try {
      $h = Open-Nested $zipPath $vssx
      $names = Get-Masters $h.inner | ForEach-Object { $_.NameU }
      if ($Filter) { $names = $names | Where-Object { $_ -match $Filter } }
      $names | Sort-Object
      $h.inner.Dispose(); $h.outer.Dispose()
    } catch { Write-Host "  (skipped: $_)" -ForegroundColor DarkYellow }
  }
  return
}

if ($NormalizeOnly) {
  if (-not $Id) { throw '-NormalizeOnly requires -Id' }
  $out = Join-Path $OutDir "$Id-$Side.png"
  $dim = Trim-Resize $NormalizeOnly $out $MaxWidth
  if ($dim) { "OK  $Id  ($dim)  <- $NormalizeOnly" } else { "BLANK image, skipped: $NormalizeOnly" }
  return
}

# default / -Only : walk mapping.json
$map = Get-Content $MapPath -Raw | ConvertFrom-Json
$written = @()
foreach ($prop in $map.PSObject.Properties) {
  $id = $prop.Name; $m = $prop.Value
  if ($id -like '__*') { continue }                        # skip __doc__ etc.
  if ($Only -and $id -ne $Only) { continue }
  if ($m.manual) { Write-Host "SKIP (manual .vss) $id - export by hand, then -NormalizeOnly" -ForegroundColor DarkYellow; continue }
  $masterName = if ($Side -eq 'rear') { $m.masterRear } else { $m.master }
  if (-not $masterName) { Write-Host "SKIP  $id  (no $Side master mapped)" -ForegroundColor DarkYellow; continue }
  $zipPath = Join-Path $StencilDir $m.zip
  try {
    $h = Open-Nested $zipPath $m.vssx
    $media = @(Get-MasterMedia $h.inner $masterName)
    if (-not $media -or $media.Count -eq 0) { Write-Host "MISS  $id  (no media for master '$masterName')" -ForegroundColor Red; $h.inner.Dispose(); $h.outer.Dispose(); continue }
    # materialize every layer (chassis + overlays) to a PNG
    $layerPngs = @(); $emfsToConvert = @(); $i = 0
    foreach ($src in $media) {
      $clean = ($src -replace '\.\./', '') -replace '^/', ''
      $ext = [System.IO.Path]::GetExtension($clean)
      $raw = Join-Path $Tmp "$id-layer$i$ext"
      Save-Entry $h.inner "visio/$clean" $raw | Out-Null
      if ($ext -ieq '.emf') { $emfsToConvert += $raw } else { $layerPngs += $raw }
      $i++
    }
    $h.inner.Dispose(); $h.outer.Dispose()
    if ($emfsToConvert.Count -gt 0) { $conv = Convert-Emf $emfsToConvert; $layerPngs += $conv.Values }
    if ($layerPngs.Count -eq 0) { Write-Host "MISS  $id  (EMF->PNG failed)" -ForegroundColor Red; continue }
    # layer j (png or converted emf) always lands at $Tmp\$id-layer$j.png - rebuild
    # the list in document order for compositing.
    $ordered = @(); for ($j = 0; $j -lt $media.Count; $j++) { $lp = Join-Path $Tmp "$id-layer$j.png"; if (Test-Path $lp) { $ordered += $lp } }
    $src = if ($Composite -and $ordered.Count -gt 1) { Composite-Layers $ordered } else { Pick-BestLayer $layerPngs }
    $out = Join-Path $OutDir "$id-$Side.png"
    $dim = Trim-Resize $src $out $MaxWidth
    $how = if ($Composite -and $ordered.Count -gt 1) { ", $($ordered.Count) layers composited" } elseif ($media.Count -gt 1) { ", $($media.Count) layers (best)" } else { '' }
    if ($dim) { Write-Host ("OK    {0}  ({1})  [{2}{3}]" -f $id, $dim, $masterName, $how) -ForegroundColor Green; $written += $id }
    else { Write-Host "BLANK $id  (trim found nothing)" -ForegroundColor Red }
  } catch {
    Write-Host "ERROR $id : $_" -ForegroundColor Red
  }
}
""
"Written ids (paste into src/faces.js $($Side.ToUpper())_ART):"
($written | ForEach-Object { "    '$_': 1," }) -join "`n"
