#Requires -Version 5.1
<#
.SYNOPSIS
  Устанавливает dsh-agent-informator в профиль DSH из переносимого архива .tgz.

.DESCRIPTION
  Скрипт рассчитан на другой компьютер, где уже установлен DeepSeek Harness:
    1. находит каталог DSH (~/.dsh или -DshHome) и нужный профиль;
    2. берёт архив dsh-agent-informator-<версия>.tgz рядом со скриптом
       (или каталог пакета, если архив ещё не собран);
    3. кладёт архив в стабильное место %DSH_HOME%\plugins, чтобы зависимость
       профиля не сломалась после удаления папки переноса;
    4. ставит пакет в профиль через `dsh plugin add`;
    5. регистрирует бандл в dsh.profile.bundles профиля (с резервной копией);
    6. прогоняет selftest установленного пакета (без реального звука).

  Приложение DSH после установки надо перезапустить: состав плагинов
  применяется при загрузке профиля.

.PARAMETER Profile
  Имя профиля DSH. По умолчанию desktop.

.PARAMETER DshHome
  Каталог DSH. По умолчанию $env:DSH_HOME, затем ~/.dsh.

.PARAMETER Source
  Каталог пакета или путь к .tgz. По умолчанию каталог, где лежит скрипт.

.PARAMETER Dsh
  Путь к dsh.cmd, если CLI не в PATH и приложение установлено не стандартно.

.PARAMETER NoVerify
  Не запускать selftest после установки.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\install.ps1

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\install.ps1 -Profile desktop -Source .\dsh-agent-informator-0.6.0.tgz

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\install.ps1 -DshHome C:\Users\user\.dsh -Dsh C:\APPS\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd
#>
[CmdletBinding()]
param(
  [string]$Profile = 'desktop',
  [string]$DshHome = '',
  [string]$Source = '',
  [string]$Dsh = '',
  [switch]$NoVerify
)

$ErrorActionPreference = 'Stop'

$script:step = 0

function Step([string]$Text) {
  $script:step += 1
  Write-Host "`n[$script:step/7] $Text" -ForegroundColor Cyan
}

function Ok([string]$Text) {
  Write-Host "      OK  $Text" -ForegroundColor Green
}

function Note([string]$Text) {
  Write-Host "          $Text" -ForegroundColor DarkGray
}

function Fail([string]$Text) {
  Write-Host "`nОШИБКА: $Text" -ForegroundColor Red
  Write-Host ''
  exit 1
}

function Write-Utf8NoBom([string]$Path, [string]$Text) {
  $encoding = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText($Path, $Text, $encoding)
}

function Read-Utf8Text([string]$Path) {
  # PowerShell 5.1 читает UTF-8 без BOM как ANSI (кодовую страницу): кириллица в
  # пути DSH_HOME превратилась бы в мусор, а запись манифеста испортила бы
  # file-зависимость профиля. Читаем байты явно.
  $encoding = New-Object System.Text.UTF8Encoding($false)
  return [System.IO.File]::ReadAllText($Path, $encoding)
}

Write-Host 'dsh-agent-informator: установка в профиль DSH' -ForegroundColor White

# --- 1. Каталог DSH и профиль -------------------------------------------------
Step 'Каталог DSH и профиль'

if ([string]::IsNullOrWhiteSpace($DshHome)) { $DshHome = [string]$env:DSH_HOME }
if ([string]::IsNullOrWhiteSpace($DshHome)) {
  $DshHome = Join-Path ([Environment]::GetFolderPath('UserProfile')) '.dsh'
}
if (-not (Test-Path -LiteralPath $DshHome -PathType Container)) {
  Fail "каталог DSH не найден: $DshHome`nУкажите его явно: -DshHome <путь>"
}
$DshHome = (Resolve-Path -LiteralPath $DshHome).ProviderPath
$profilesDir = Join-Path $DshHome 'profiles'
$profileDir = Join-Path $profilesDir $Profile
$profileManifest = Join-Path $profileDir 'package.json'

if (-not (Test-Path -LiteralPath $profileManifest)) {
  $known = @(Get-ChildItem -LiteralPath $profilesDir -Directory -ErrorAction SilentlyContinue | ForEach-Object { $_.Name })
  $list = if ($known.Count -gt 0) { $known -join ', ' } else { 'нет ни одного' }
  Fail "профиль '$Profile' не найден: $profileManifest`nДоступные профили: $list`nПрофиль создаётся при первом запуске DSH; либо укажите другой -Profile."
}
Ok "DSH: $DshHome"
Ok "профиль: $profileDir"

# --- 2. Источник пакета -------------------------------------------------------
Step 'Источник пакета'

if ([string]::IsNullOrWhiteSpace($Source)) { $Source = $PSScriptRoot }
if (-not (Test-Path -LiteralPath $Source)) {
  Fail "источник не найден: $Source`nПоложите install.ps1 рядом с dsh-agent-informator-<версия>.tgz или укажите -Source <путь>."
}
$Source = (Resolve-Path -LiteralPath $Source).ProviderPath

$tgz = $null
$packageDir = $null

if (Test-Path -LiteralPath $Source -PathType Container) {
  $sourceManifest = Join-Path $Source 'package.json'
  if (Test-Path -LiteralPath $sourceManifest) {
    $packageDir = $Source
    $dist = Join-Path $Source 'dist'
    if (Test-Path -LiteralPath $dist) {
      $tgz = Get-ChildItem -LiteralPath $dist -Filter 'dsh-agent-informator-*.tgz' -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTime -Descending |
        Select-Object -First 1
    }
    if (-not $tgz) {
      Note 'собранного архива нет — ставлю каталог как link-зависимость.'
      Note 'Исходный каталог после установки удалять нельзя. Для переноса лучше собрать tgz: node scripts/pack.mjs'
    }
  }
  else {
    $tgz = Get-ChildItem -LiteralPath $Source -Filter 'dsh-agent-informator-*.tgz' -ErrorAction SilentlyContinue |
      Sort-Object LastWriteTime -Descending |
      Select-Object -First 1
    if (-not $tgz) {
      Fail "в каталоге нет ни package.json, ни dsh-agent-informator-*.tgz: $Source"
    }
  }
}
elseif ($Source -like '*.tgz') {
  $tgz = Get-Item -LiteralPath $Source
}
else {
  Fail "неизвестный источник (ожидался каталог пакета или .tgz): $Source"
}

$version = ''
if ($tgz) {
  if ($tgz.Name -match '^dsh-agent-informator-(\d+\.\d+\.\d+)\.tgz$') {
    $version = $Matches[1]
  }
  else {
    Fail "имя архива не похоже на dsh-agent-informator-<версия>.tgz: $($tgz.Name)"
  }
  Ok "архив: $($tgz.FullName)"
}
else {
  $manifest = (Read-Utf8Text (Join-Path $packageDir 'package.json')) | ConvertFrom-Json
  $version = [string]$manifest.version
  Ok "каталог пакета: $packageDir (версия $version)"
}

# --- 3. Стабильное место архива ----------------------------------------------
Step 'Стабильное место архива'

$installSource = if ($tgz) { $tgz.FullName } else { $packageDir }
if ($tgz) {
  $pluginsDir = Join-Path $DshHome 'plugins'
  if (-not (Test-Path -LiteralPath $pluginsDir -PathType Container)) {
    New-Item -ItemType Directory -Path $pluginsDir -Force | Out-Null
  }
  $stable = Join-Path $pluginsDir $tgz.Name
  $samePath = [string]::Equals($stable, $tgz.FullName, [StringComparison]::OrdinalIgnoreCase)
  if (-not $samePath) {
    Copy-Item -LiteralPath $tgz.FullName -Destination $stable -Force
    Note "скопировано: $stable"
  }
  $installSource = $stable
  Ok "зависимость профиля будет указывать на $stable"
}
else {
  Note 'пропущено: установка идёт из каталога, архив не нужен'
}

# --- 4. dsh CLI ---------------------------------------------------------------
Step 'Поиск dsh CLI'

if ([string]::IsNullOrWhiteSpace($Dsh)) {
  $command = Get-Command dsh -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($command) { $Dsh = $command.Source }
}
if ([string]::IsNullOrWhiteSpace($Dsh)) {
  $candidates = @(
    (Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd'),
    (Join-Path $env:ProgramFiles 'DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd')
  )
  $programFilesX86 = [Environment]::GetEnvironmentVariable('ProgramFiles(x86)')
  if (-not [string]::IsNullOrWhiteSpace($programFilesX86)) {
    $candidates += (Join-Path $programFilesX86 'DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd')
  }
  foreach ($candidate in $candidates) {
    if (Test-Path -LiteralPath $candidate -PathType Leaf) {
      $Dsh = $candidate
      break
    }
  }
}
if ([string]::IsNullOrWhiteSpace($Dsh)) {
  Fail "не найден dsh CLI.`nОн входит в установку DeepSeek Harness: %LOCALAPPDATA%\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd`nУкажите путь явно: -Dsh <путь к dsh.cmd>"
}
if (-not (Test-Path -LiteralPath $Dsh -PathType Leaf)) {
  Fail "файл dsh CLI не найден: $Dsh"
}
$Dsh = (Resolve-Path -LiteralPath $Dsh).ProviderPath
Ok "dsh: $Dsh"

# --- 5. Установка пакета и регистрация бандла --------------------------------
Step 'Установка пакета в профиль'

$spec = 'file:' + ($installSource -replace '\\', '/')
Note "dsh plugin --profile $Profile add $spec"
$env:DSH_HOME = $DshHome
& $Dsh plugin --profile $Profile add $spec
if ($LASTEXITCODE -ne 0) {
  Fail "установка пакета завершилась с кодом $LASTEXITCODE.`nПроверьте, что профиль $profileDir не занят другим процессом, и повторите запуск."
}
Ok 'пакет установлен'

Step 'Регистрация бандла в профиле'

$raw = Read-Utf8Text $profileManifest
$manifest = $raw | ConvertFrom-Json
$bundles = @()
if ($null -ne $manifest.dsh -and $null -ne $manifest.dsh.profile -and $null -ne $manifest.dsh.profile.bundles) {
  $bundles = @($manifest.dsh.profile.bundles)
}

if ($bundles -contains 'dsh-agent-informator') {
  Ok 'бандл уже зарегистрирован'
}
else {
  Copy-Item -LiteralPath $profileManifest -Destination ($profileManifest + '.bak') -Force
  Note "резервная копия: $profileManifest.bak"

  if ($null -eq $manifest.dsh) {
    $manifest | Add-Member -NotePropertyName dsh -NotePropertyValue ([pscustomobject]@{})
  }
  if ($null -eq $manifest.dsh.profile) {
    $manifest.dsh | Add-Member -NotePropertyName profile -NotePropertyValue ([pscustomobject]@{})
  }
  $bundles += 'dsh-agent-informator'
  if ($null -eq $manifest.dsh.profile.bundles) {
    $manifest.dsh.profile | Add-Member -NotePropertyName bundles -NotePropertyValue $bundles
  }
  else {
    $manifest.dsh.profile.bundles = $bundles
  }

  $json = $manifest | ConvertTo-Json -Depth 20
  Write-Utf8NoBom -Path $profileManifest -Text ($json + "`n")

  $check = (Read-Utf8Text $profileManifest) | ConvertFrom-Json
  $checkBundles = @($check.dsh.profile.bundles)
  if ($checkBundles -notcontains 'dsh-agent-informator') {
    Fail "не удалось зарегистрировать бандл в $profileManifest.`nВерните файл из резервной копии .bak и добавьте 'dsh-agent-informator' в dsh.profile.bundles вручную."
  }
  Ok 'бандл добавлен в dsh.profile.bundles'
}

# --- 6. Проверка --------------------------------------------------------------
Step 'Проверка установки'

$installedDir = Join-Path $profileDir 'node_modules\dsh-agent-informator'
$installedManifest = Join-Path $installedDir 'package.json'
if (-not (Test-Path -LiteralPath $installedManifest -PathType Leaf)) {
  Fail "пакет не появился в профиле: $installedDir`nСодержимое dsh.profile.bundles не изменилось. Перезапустите установку и покажите вывод выше."
}
$installed = (Read-Utf8Text $installedManifest) | ConvertFrom-Json
Ok "версия в профиле: $($installed.version)"

if ($NoVerify) {
  Note 'selftest пропущен (-NoVerify)'
}
else {
  $node = $null
  $nodeCommand = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($nodeCommand) { $node = $nodeCommand.Source }
  if (-not $node) {
    $dshDir = Split-Path -Parent $Dsh
    $bundledNode = Join-Path $dshDir '..\..\primary-runtime\dependencies\node\bin\node.exe'
    if (Test-Path -LiteralPath $bundledNode -PathType Leaf) {
      $node = (Resolve-Path -LiteralPath $bundledNode).ProviderPath
    }
  }

  if (-not $node) {
    Note 'node.exe не найден ни в PATH, ни в поставке DSH — selftest пропущен'
  }
  else {
    $selftest = Join-Path $installedDir 'scripts\selftest.mjs'
    if (-not (Test-Path -LiteralPath $selftest -PathType Leaf)) {
      Note "в пакете нет scripts\selftest.mjs — проверка пропущена"
    }
    else {
      Note "selftest: $node $selftest"
      $savedDryRun = [string]$env:DSH_AGENT_INFORMATOR_DRYRUN
      $env:DSH_AGENT_INFORMATOR_DRYRUN = '1'
      try {
        & $node $selftest
        $selftestCode = $LASTEXITCODE
      }
      finally {
        if ([string]::IsNullOrEmpty($savedDryRun)) { Remove-Item Env:\DSH_AGENT_INFORMATOR_DRYRUN -ErrorAction SilentlyContinue }
        else { $env:DSH_AGENT_INFORMATOR_DRYRUN = $savedDryRun }
      }
      if ($selftestCode -ne 0) {
        Fail "selftest установленного пакета завершился с кодом $selftestCode.`nПлагин установлен, но работать будет неправильно. Покажите вывод выше."
      }
      Ok 'selftest пройден'
    }
  }
}

Write-Host ''
Write-Host 'ГОТОВО.' -ForegroundColor Green
Write-Host 'Перезапустите DeepSeek Harness: состав плагинов применяется при загрузке профиля.'
Write-Host ''
Write-Host '  звук и карточка у часов включены по умолчанию (карточка — только Windows);'
Write-Host '  выключить звук: config.enabled: false в патче профиля или DSH_AGENT_INFORMATOR_DISABLE=1;'
Write-Host '  выключить карточку: config.toast: false; карточку на вопросы — config.toastOnQuestion: true;'
Write-Host '  тишина при перезапуске ожидаема: первый idle после старта не озвучивается.'
Write-Host ''
Write-Host 'Удалить плагин:'
Write-Host "  dsh plugin --profile $Profile remove dsh-agent-informator"
Write-Host "  затем убрать 'dsh-agent-informator' из dsh.profile.bundles в $profileManifest"
