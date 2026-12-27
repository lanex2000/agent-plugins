#Requires -Version 7
<#
  prune-logs.ps1 —— 日志归档（2026-10-07 · 批2 · 女仆3）

  为什么有它：数据根三类按日日志（audit/calls/load）实测单件 1.3–2.0 MB/天，
  只增不减；既无自动读方也无生命周期（对照检查已报 H1/S3）；本件给它**唯一处置口径**：
 **超龄(> RetainDays＝7 天)⇒ 移入`<数据根>\logs\归档\<yyyyMMdd-HHmmss>\`；再超`DeleteDays`(14 天)⇒ 整个归档批次进回收站**(2026-10-12 大人令：留 7、14 删)

  口径（真源一处）：
    · 现写点＝`<数据根>\logs\`（`lib\log.js`/`lib\modules\audit.js` 都写这里；实测 10-06 起全部落此）
    · 旧位＝`<数据根>\` 直下（2026-10-05 搬迁遗留）⇒ 该处三类按日件**一律归档**（无例外）
    · `logs\` 层按年龄：`-RetainDays`（默认 7）天以前才算超龄；`-DeleteDays`（默认 14）天以前的归档批次直接清除
    · 账本类 `ledger-*.jsonl` **一律不碰**（M1 台账迁移会读旧位）
    · 年龄按**文件名里的日期**算（不按 mtime：mtime 会被追加写刷新）
    · 归档件名＝**来源前缀 ＋ 原名**（2026-10-07 收口 · 依体检块1 #8）：旧位 ⇒ `old-`／超龄 ⇒ `aged-`
      为什么：两处可存在**同名**按日件（同一 `audit-YYYYMMDD.jsonl`）⇒ 归档到一处即撞名，
      取证件「同名不同源」无从分辨；加前缀后并存且一眼可判来源（**只改名，不改内容、不删件**）

  【Temp 兜底 · 2026-10-07 批4 件三】**宿主行为我方不改，只做兜底**：DSH 每起一个子进程会在
  `%TEMP%` 建一个 `dsh-subprocess-<6位>`（实测建后不自清，够量解释「Temp 清出 43.7 万项」）
  ⇒ 本脚本收尾顺带**只删「空 且 非在用」**的那类目录；**三条护栏**（缺一不删）：
    ① **空**——顶层项数＝0（**不做递归**，免跟 junction）
    ② **非在用**——路径**不是本进程 CWD 及其祖先**，且 `LastWriteTime` 早于 `-TempMinAgeSec`（默认 60 秒，
       新落盘的一瞬可能正被某个子进程当作用工作目录 ⇒ 让它老一会儿再判）
    ③ **非重解析点**（junction／symlink 不碰）
  另：非空即**留**（`Remove-Item` 不带 `-Recurse`，万一期间被写入 ⇒ 自然失败、不误伤）
  关掉本段：`-NoTempSweep`（默认**开**，故 hatch 每轮开格即顺带清一轮）；沙箱/定向用 `-TempRoot <目录>`

  用法：
    pwsh -File prune-logs.ps1 -DataRoot <数据根>            # 真归档（移）
    pwsh -File prune-logs.ps1 -DataRoot <数据根> -DryRun    # 只报不动
  输出（一行，供 hatch 报告行取用）：归档 N 件（旧位 X/超龄 Y）｜保留 M 件｜移入 <dir>｜tmp空目录清 K/留 J
  退出码：0＝已判｜2＝缺 -DataRoot 或数据根不存在（响亮，不写『跳过』充绿）
#>
[CmdletBinding()]
param(
  [string]$DataRoot = '',
  [int]$RetainDays = 7,                # 活区保留 7 天（2026-10-12 大人令）
  [int]$DeleteDays = 14,               # 超 14 天：进回收站（不再只归档）
  [string]$TempRoot = '',            # 缺省＝[IO.Path]::GetTempPath()（沙箱/定向时显式给）
  [int]$TempMinAgeSec = 60,          # 「非在用」年龄门槛（秒）
  [switch]$NoTempSweep,              # 关掉 Temp 兜底段
  [switch]$DryRun
)
$ErrorActionPreference = 'Continue'

if ($DataRoot -eq '') {
  Write-Host 'prune-logs: 需要 -DataRoot <数据根>（例：E:\Dev\DSH-Plugins\_logs\maid-agent-team-dsh）'
  exit 2
}
if (-not (Test-Path -LiteralPath $DataRoot)) {
  Write-Host "prune-logs: 数据根不存在（$DataRoot）⇒ 未归档，exit 2"
  exit 2
}
if ($RetainDays -lt 1 -or $DeleteDays -lt 1) {
  Write-Host "prune-logs: 非法天数（RetainDays=$RetainDays DeleteDays=$DeleteDays）⇒ 须 >= 1，exit 2"
  exit 2
}

$today = (Get-Date).Date
$re = '^(audit|calls|load)-(\d{8})\.(jsonl|log)$'
$OLD_PREFIX = 'old-'    # 来源前缀：数据根直下（搬迁遗留旧位）
$AGED_PREFIX = 'aged-'  # 来源前缀：logs\ 层超龄件
$logsDir = Join-Path $DataRoot 'logs'
$dest = Join-Path $logsDir ('归档\' + (Get-Date).ToString('yyyyMMdd-HHmmss'))
$oldMoved = @(); $agedMoved = @(); $agedDeleted = @(); $kept = 0

# ① 旧位(数据根直下)：三类按日件一律归档(搬迁遗留，写入点已统一到logs\)
foreach ($f in @(Get-ChildItem -LiteralPath $DataRoot -File -ErrorAction SilentlyContinue)) {
  if (-not ([regex]::Match($f.Name, $re)).Success) { continue }
  $oldMoved += $f
}
# ② 现写点(logs\)：超龄才归档(按文件名日期)
if (Test-Path -LiteralPath $logsDir) {
  foreach ($f in @(Get-ChildItem -LiteralPath $logsDir -File -ErrorAction SilentlyContinue)) {
    $m = [regex]::Match($f.Name, $re)
    if (-not $m.Success) { continue }
    try { $dt = [datetime]::ParseExact($m.Groups[2].Value, 'yyyyMMdd', $null) } catch { continue }
    $age = ($today - $dt.Date).Days
    if ($age -gt $DeleteDays) { $agedDeleted += $f } elseif ($age -gt $RetainDays) { $agedMoved += $f } else { $kept++ }
  }
}

$all = @($oldMoved) + @($agedMoved)
if ($all.Count -gt 0 -and -not $DryRun) {
  New-Item -ItemType Directory -Force -Path $dest | Out-Null
 # 归档名＝来源前缀＋原名(见头注)：旧位`old-`/超龄`aged-` ⇒ 同名不同源可并存、可分辨
  $plan = @()
  foreach ($f in $oldMoved) { $plan += [pscustomobject]@{ From = $f.FullName; Name = ($OLD_PREFIX + $f.Name) } }
  foreach ($f in $agedMoved) { $plan += [pscustomobject]@{ From = $f.FullName; Name = ($AGED_PREFIX + $f.Name) } }
  foreach ($it in $plan) {
    try { Move-Item -LiteralPath $it.From -Destination (Join-Path $dest $it.Name) -Force } catch { Write-Warning ("prune-logs: 移动失败（$($it.Name)）：$($_.Exception.Message)") }
  }
}
# ── ④ Temp兜底(2026-10-07 · 批4 件三)：只清「空 且 非在用」的宿主临时目录 ─────────────
# 宿主每起一个子进程建一个`dsh-subprocess-*`且不自清(**上游行为，我方不改**)⇒ 这里兜底
# 三条护栏见头注：① 空(顶层 0 项·**不递归**，免跟junction)② 非在用(非本进程CWD及其祖先＋年龄门槛)
# ③ 非重解析点；删除**不带 -Recurse**：万一期间被写入 ⇒ 自然失败、不误伤
$tmpSwept = 0; $tmpKept = 0
if (-not $NoTempSweep) {
  $tmpDir = if ($TempRoot -ne '') { $TempRoot } else { [IO.Path]::GetTempPath() }
  if (Test-Path -LiteralPath $tmpDir) {
    $cwdFull = ([IO.Path]::GetFullPath((Get-Location).Path)).TrimEnd('\')
    $ageSec = if ($TempMinAgeSec -lt 0) { 0 } else { $TempMinAgeSec }
    $cut = (Get-Date).AddSeconds(-1 * $ageSec)
    foreach ($d in @(Get-ChildItem -LiteralPath $tmpDir -Directory -Force -ErrorAction SilentlyContinue | Where-Object { $_.Name -like 'dsh-subprocess-*' })) {
      $full = ([IO.Path]::GetFullPath($d.FullName)).TrimEnd('\')
      $isCwd = ($cwdFull -eq $full) -or $cwdFull.StartsWith($full + '\')
      $isLink = ([string]$d.Attributes) -match 'ReparsePoint'
      $isEmpty = (@(Get-ChildItem -LiteralPath $d.FullName -Force -ErrorAction SilentlyContinue).Count -eq 0)
      $tooNew = $d.LastWriteTime -gt $cut
      if ((-not $isCwd) -and (-not $isLink) -and $isEmpty -and (-not $tooNew)) {
        if ($DryRun) { $tmpSwept++ }
        else {
          try { Remove-Item -LiteralPath $d.FullName -Force -ErrorAction Stop; $tmpSwept++ }
          catch { $tmpKept++ }
        }
      }
      else { $tmpKept++ }
    }
  }
}

# ⑤ 留 7、7-14 归档、超 14 删(2026-10-12 大人令)：按**文件自身日期**判，不看批次年龄
$deleted = 0
$errors = @()
Add-Type -AssemblyName Microsoft.VisualBasic -ErrorAction SilentlyContinue
foreach ($f in @($agedDeleted)) {
  if ($DryRun) { $deleted++ } else {
    try { [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($f.FullName, 'OnlyErrorDialogs', 'SendToRecycleBin'); $deleted++ }
    catch {
      $msg = "删除超龄日志失败（$($f.FullName)）：$($_.Exception.Message)"
      $errors += $msg
      Write-Warning "prune-logs: $msg"
    }
  }
}
$archRoot = Join-Path $logsDir '归档'
$reArch = '^(?:old-|aged-)?(audit|calls|load)-(\d{8})\.(jsonl|log)$'
if (Test-Path -LiteralPath $archRoot) {
  foreach ($af in @(Get-ChildItem -LiteralPath $archRoot -Recurse -File -Attributes !ReparsePoint -ErrorAction SilentlyContinue)) {
    $ma = [regex]::Match($af.Name, $reArch)
    if (-not $ma.Success) { continue }
    try { $da = [datetime]::ParseExact($ma.Groups[2].Value, 'yyyyMMdd', $null) } catch { continue }
    if (($today - $da.Date).Days -le $DeleteDays) { continue }
    if ($DryRun) { $deleted++ } else {
      try { [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($af.FullName, 'OnlyErrorDialogs', 'SendToRecycleBin'); $deleted++ }
      catch {
        $msg = "删除归档文件失败（$($af.FullName)）：$($_.Exception.Message)"
        $errors += $msg
        Write-Warning "prune-logs: $msg"
      }
    }
  }
  if (-not $DryRun) {
    foreach ($bd in @(Get-ChildItem -LiteralPath $archRoot -Directory -ErrorAction SilentlyContinue)) {
      if (@(Get-ChildItem -LiteralPath $bd.FullName -Recurse -Force -ErrorAction SilentlyContinue).Count -eq 0) {
        try { [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($bd.FullName, 'OnlyErrorDialogs', 'SendToRecycleBin') }
        catch {
          $msg = "删除空归档目录失败（$($bd.FullName)）：$($_.Exception.Message)"
          $errors += $msg
          Write-Warning "prune-logs: $msg"
        }
      }
    }
  }
}
$destText = if ($all.Count -gt 0) { $dest } else { '—' }
Write-Output ("归档 " + $all.Count + " 件（旧位 " + $oldMoved.Count + "/超龄 " + $agedMoved.Count + "/删 " + $deleted + "）｜保留 " + $kept + " 件｜移入 " + $destText + "｜tmp空目录 清 " + $tmpSwept + "/留 " + $tmpKept + $(if ($errors.Count -gt 0) { "｜错误 " + $errors.Count } else { '' }) + $(if ($DryRun) { '｜DRY' } else { '' }))
if ($errors.Count -gt 0) {
  Write-Host ("prune-logs: 汇总失败 " + $errors.Count + " 项")
  exit 1
}
exit 0
