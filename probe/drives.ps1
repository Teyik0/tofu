param($fs, $verb)
$ErrorActionPreference = "Stop"
$vhd = "C:\probe-$fs.vhdx"
function Part($lines) { $f = New-TemporaryFile; Set-Content $f $lines -Encoding ascii; $o = diskpart /s $f; Write-Output $o; if ($LASTEXITCODE -ne 0) { exit 1 } }
$format = if ($fs -eq "vfat") { "fat32" } else { "exfat" }
switch ($verb) {
  "make" { if (Test-Path $vhd) { Remove-Item $vhd }; Part @("create vdisk file=$vhd maximum=300 type=expandable", "select vdisk file=$vhd", "attach vdisk", "convert mbr", "create partition primary", "format fs=$format quick label=PROBE", "assign letter=T", "detach vdisk") }
  "mount" { Part @("select vdisk file=$vhd", "attach vdisk"); foreach ($i in 1..20) { if (Test-Path "T:\") { exit 0 }; Start-Sleep 1; if ($i -eq 5) { Part @("select vdisk file=$vhd", "select partition 1", "assign letter=T") } }; exit 1 }
  "umount" { Part @("select vdisk file=$vhd", "detach vdisk") }
  "drop" { if (Test-Path "T:\") { Write-VolumeCache T } }
}
