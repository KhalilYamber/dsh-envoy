# pack.ps1 —— 把 DSH Envoy 项目打成可安装的 App 包（zip + entry.json）
#
# 用法（在任意目录）：
#   pwsh -File tools\pack.ps1
#   pwsh -File tools\pack.ps1 -OutDir D:\somewhere
#
# 产物：
#   <OutDir>\app-dsh-envoy-<version>.zip        安装包（根目录即 manifest.json）
#   <OutDir>\app-dsh-envoy-<version>.entry.json 包索引（含 sha256 / size / 图标）
#
# 说明：图标沿用上一次 entry.json 里的 base64（manifest.icon 指向的 png 太小时也够用；
#       想换图标就改 assets\icon.png 后重跑，本脚本会重新内联）。

param(
  [string]$SourceDir = (Split-Path -Parent $PSScriptRoot),
  [string]$OutDir = 'D:\Hanako_OH_Workspace\项目\dsh-envoy-dist'
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem

$manifestPath = Join-Path $SourceDir 'manifest.json'
if (-not (Test-Path -LiteralPath $manifestPath)) { throw "找不到 manifest.json：$manifestPath" }
$manifest = Get-Content -Raw -LiteralPath $manifestPath | ConvertFrom-Json
$version = $manifest.version
$id = $manifest.id
if (-not $id -or -not $version) { throw 'manifest.json 缺少 id / version' }

New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$zipName = "app-$id-$version.zip"
$zipPath = Join-Path $OutDir $zipName
if (Test-Path -LiteralPath $zipPath) { Remove-Item -LiteralPath $zipPath -Force }

# 打包目录内容（不含根目录自身）。必须排除开发用目录：
# .git/.github 不是 App 的一部分，node_modules 与 dist 是依赖与产物，
# 混进去会让包体积膨大且内容不对（实测：带 .git 时从 372 条目涨到 807）。
$excludeTopDirs = @('.git', '.github', 'node_modules', 'dist', '__pycache__', '.vscode', '.idea')
$excludeRelFiles = @('.gitignore', '.gitattributes', 'Thumbs.db', '.DS_Store')
$excludeTopPrefix = @('_backup_')

$files = Get-ChildItem -LiteralPath $SourceDir -Recurse -File -Force | Where-Object {
  $rel = $_.FullName.Substring($SourceDir.Length + 1).Replace('\', '/')
  $segments = $rel -split '/'
  $top = $segments[0]
  if ($excludeTopDirs -contains $top) { return $false }
  foreach ($p in $excludeTopPrefix) { if ($top.StartsWith($p)) { return $false } }
  if ($excludeRelFiles -contains $rel) { return $false }
  return $true
}

$archive = [System.IO.Compression.ZipFile]::Open($zipPath, [System.IO.Compression.ZipArchiveMode]::Create)
try {
  foreach ($f in $files) {
    $rel = $f.FullName.Substring($SourceDir.Length + 1).Replace('\', '/')
    [void][System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
      $archive, $f.FullName, $rel, [System.IO.Compression.CompressionLevel]::Optimal
    )
  }
} finally {
  $archive.Dispose()
}
Write-Output "打包条目数: $($files.Count)"

$hash = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash.ToLower()
$size = (Get-Item -LiteralPath $zipPath).Length

# 图标：优先内联 assets\icon.png；读不到就沿用旧 entry.json
$icon = ''
$iconPath = Join-Path $SourceDir 'assets\icon.png'
if (Test-Path -LiteralPath $iconPath) {
  $icon = 'data:image/png;base64,' + [Convert]::ToBase64String([IO.File]::ReadAllBytes($iconPath))
} else {
  $oldEntry = Get-ChildItem -LiteralPath $OutDir -Filter '*.entry.json' -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending | Select-Object -First 1
  if ($oldEntry) { $icon = (Get-Content -Raw -LiteralPath $oldEntry.FullName | ConvertFrom-Json).icon }
}

$entry = [ordered]@{
  kind = 'app'
  id = $id
  name = $manifest.name
  publisher = 'Khalil'
  description = $manifest.description
  version = $version
  permissions = @($manifest.capabilities | ForEach-Object { [ordered]@{ capability = $_ } })
  compatibility = [ordered]@{ minAppVersion = ($manifest.minAppVersion ?? '1.0.0-beta') }
  icon = $icon
  archive = [ordered]@{
    url = "{{BASE_URL}}/$zipName"
    sha256 = $hash
    size = $size
    format = 'zip'
  }
}

$entryPath = Join-Path $OutDir "app-$id-$version.entry.json"
$entry | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $entryPath -Encoding UTF8

Write-Output "zip   : $zipPath"
Write-Output "size  : $([math]::Round($size / 1MB, 2)) MB"
Write-Output "sha256: $hash"
Write-Output "entry : $entryPath"
