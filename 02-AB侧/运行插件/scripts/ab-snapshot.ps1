# ab-snapshot.ps1 —— AB 侧定级快照（周/月），计划任务调它
# 做什么：库先走 sqlite 一致副本、其余文件 robocopy 到暂存，再打一个 7z 包；超期包进回收站
# 入口：pwsh -NoProfile -File ab-snapshot.ps1 -Kind week|month [-OutRoot <dir>]
# 判据：退出码 0＝包已生成且 7z l 能列出条目；1＝7z 缺失或打包/备份失败；2＝源不存在
# 变更：2026-11-01（02-034）新建；每日快照任务指向的 daily-job.py 已不在盘，本件不复用那条链
# ⚠ 2026-11-01 实测：直接 7z 打 data_v4.db／pulse.db 会被活着的后端锁住，rc=1 ⇒ 库必须走 backup API
param(
  [Parameter(Mandatory = $true)][ValidateSet("week", "month")][string]$Kind,
  [string]$OutRoot = "",
  [string]$SevenZip = "",
  [string]$Py = ""
)

$ErrorActionPreference = "Stop"
if (-not $OutRoot) { $OutRoot = if ($env:AB_BACKUP_ROOT) { $env:AB_BACKUP_ROOT } else { Join-Path $env:USERPROFILE "Backup\AB" } }
if (-not $SevenZip) {
  $SevenZip = if ($env:AB_7Z_PATH) { $env:AB_7Z_PATH } else { (Get-Command 7z -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Source) }
}
if (-not $Py) {
  $Py = if ($env:AB_PYTHON_PATH) { $env:AB_PYTHON_PATH } else { (Get-Command python -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Source) }
}
$Data = if ($env:AB_DATA_DIR) { $env:AB_DATA_DIR } else { Join-Path $env:USERPROFILE ".astrbot\data" }
$Plug = Join-Path $Data "plugins"

if (-not $SevenZip -or -not (Test-Path -LiteralPath $SevenZip)) { Write-Output ("MISS-7Z " + $SevenZip); exit 1 }
if (-not $Py -or -not (Test-Path -LiteralPath $Py)) { Write-Output ("MISS-PY " + $Py); exit 1 }
if (-not (Test-Path -LiteralPath $Plug)) { Write-Output ("MISS-SRC " + $Plug); exit 2 }

New-Item -ItemType Directory -Force -Path $OutRoot | Out-Null
$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$name = "ab-$Kind-$stamp.7z"
$dest = Join-Path $OutRoot $name
$stage = Join-Path $env:TEMP ("ab-snap-" + $stamp + "-" + $PID)
New-Item -ItemType Directory -Force -Path $stage | Out-Null

try {
  # 1) 库副本：正在跑的库裸拷必被锁，走 sqlite3 backup API
  & $Py -X utf8 (Join-Path $PSScriptRoot "ab-snapshot-db.py") $stage
  if ($LASTEXITCODE -ne 0) { Write-Output ("FAIL-DB rc=" + $LASTEXITCODE); exit 1 }

  # 2) 其余文件：robocopy 排除缓存与库三件套；rc<8 算成功（robocopy 自己用 1 表示「有文件拷贝」）
  $dst = Join-Path $stage "plugins"
  robocopy $Plug $dst /E /XD __pycache__ /XF *.db *.db-wal *.db-shm /NFL /NDL /NJH /NJS /NP | Out-Null
  if ($LASTEXITCODE -ge 8) { Write-Output ("FAIL-COPY rc=" + $LASTEXITCODE); exit 1 }

  & $SevenZip a -t7z -mx=5 -sccUTF-8 $dest (Join-Path $stage "*") | Out-Null
  if ($LASTEXITCODE -ne 0) { Write-Output ("FAIL-7Z rc=" + $LASTEXITCODE); exit 1 }

  $listing = & $SevenZip l -slt -sccUTF-8 $dest
  if ($LASTEXITCODE -ne 0) { Write-Output ("FAIL-LIST rc=" + $LASTEXITCODE); exit 1 }
  $entries = @($listing | Where-Object { $_ -like "Path = *" }).Count - 1
} finally {
  Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue
}

# 保留：周包 8 份、月包 6 份；超期包走回收站（房规：不直删）
$keep = 8
if ($Kind -eq "month") { $keep = 6 }
Add-Type -AssemblyName Microsoft.VisualBasic
$old = @(Get-ChildItem -LiteralPath $OutRoot -Filter ("ab-$Kind-*.7z") |
  Sort-Object LastWriteTime -Descending | Select-Object -Skip $keep)
foreach ($f in $old) {
  [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($f.FullName, "OnlyErrorDialogs", "SendToRecycleBin")
}

$size = (Get-Item -LiteralPath $dest).Length
Write-Output ("OK " + $name + " entries=" + $entries + " bytes=" + $size + " pruned=" + $old.Count)
exit 0
