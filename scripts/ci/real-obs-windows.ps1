# T6 (CI only): the Windows installer against the real OBS Studio on GitHub's
# x64 Windows machine. Each step of the "Windows, real OBS" job in
# .github/workflows/installer-tests.yml calls one step of this script:
#
#   InstallObs  installs the official OBS installer silently, into a folder
#               that is NOT C:\Program Files\obs-studio, so install.ps1 can
#               only find OBS through its uninstall registry entry.
#   FirstRun    opens OBS once so it saves its own settings folder, then
#               closes it. Adds a second scene collection, so "every
#               collection" means more than one.
#   Install     runs install.ps1 the operator's way, irm <raw GitHub URL> | iex,
#               on Windows PowerShell 5.1, with LC_ZIP_URL at the zip this job
#               built (served on 127.0.0.1), then checks every change.
#               T8: when the job is started by hand with a page address
#               (workflow_dispatch input page_url, here LC_PAGE_URL), the
#               scripts come from that page instead and install.ps1 downloads
#               the real release zip it names, so the job checks production.
#   Rerun       runs it again and checks that nothing changed.
#   RunObs      opens OBS with Live Counter installed, reads its log for the
#               hotkey script lines, then closes it.
#   Uninstall   runs uninstall.ps1 the same way and checks what is left.
#
# Closing OBS by force (Stop-Process) is never allowed in the product; here it
# is the fallback when a polite close does not work, and the log says so.
# The WebSocket password is never printed: it is masked in the job log and the
# installers' output is checked for it.

param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('InstallObs', 'FirstRun', 'Install', 'Rerun', 'RunObs', 'Uninstall')]
  [string]$Step
)

Set-StrictMode -Version 2
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$Repo = 'theenactorist/live-counter-for-obs'
$ObsVersion = $env:OBS_VERSION
$ObsDir = 'C:\Tools\OBS Studio'
$Cfg = Join-Path $env:APPDATA 'obs-studio'
$InstallDir = Join-Path $Cfg 'live-counter'
$WsPath = Join-Path $Cfg 'plugin_config\obs-websocket\config.json'
$State = Join-Path $env:RUNNER_TEMP 'lc-real-obs'
$Artifacts = Join-Path $env:RUNNER_TEMP 'lc-real-obs-artifacts'
$ObsFlags = @('--disable-updater', '--disable-shutdown-check', '--disable-missing-files-check')
$ZipPort = 8765
foreach ($d in @($State, $Artifacts)) {
  if (-not (Test-Path -LiteralPath $d)) { $null = New-Item -ItemType Directory -Path $d }
}

function Note([string]$Text) { Write-Host "== $Text" }
function Pass([string]$Text) { Write-Host "PASS $Text" }
function Fail([string]$Text) { throw "FAIL $Text" }
function Expect([bool]$Ok, [string]$Text) { if ($Ok) { Pass $Text } else { Fail $Text } }

function Read-Text([string]$Path) { return [IO.File]::ReadAllText($Path, (New-Object System.Text.UTF8Encoding $false)) }
function Write-Text([string]$Path, [string]$Text) { [IO.File]::WriteAllText($Path, $Text, (New-Object System.Text.UTF8Encoding $false)) }

function Test-Bom([string]$Path) {
  $b = [IO.File]::ReadAllBytes($Path)
  return ($b.Length -ge 3 -and $b[0] -eq 0xEF -and $b[1] -eq 0xBB -and $b[2] -eq 0xBF)
}

function Get-Value($Item, [string]$Name) {
  if ($null -eq $Item) { return $null }
  $p = $Item.PSObject.Properties[$Name]
  if ($null -eq $p) { return $null }
  return $p.Value
}

function Save-State([string]$Name, [string]$Value) { Write-Text (Join-Path $State $Name) $Value }
function Get-State([string]$Name) {
  $p = Join-Path $State $Name
  if (-not (Test-Path -LiteralPath $p)) { return '' }
  return (Read-Text $p).Trim()
}

function Get-ObsExe { return (Join-Path $ObsDir 'bin\64bit\obs64.exe') }

function Get-Collections {
  $dir = Join-Path $Cfg 'basic\scenes'
  if (-not (Test-Path -LiteralPath $dir)) { return @() }
  return @(Get-ChildItem -LiteralPath $dir -File | Where-Object { $_.Name.EndsWith('.json', [StringComparison]::OrdinalIgnoreCase) } | Sort-Object Name)
}

# The [BasicWindow] ExtraBrowserDocks list from user.ini, as objects.
function Get-Docks {
  $lines = [regex]::Split((Read-Text (Join-Path $Cfg 'user.ini')), '\r?\n')
  $inSection = $false
  foreach ($line in $lines) {
    if ($line -match '^\s*\[') { $inSection = ($line.Trim() -eq '[BasicWindow]'); continue }
    if ($inSection -and $line.StartsWith('ExtraBrowserDocks=')) {
      $value = $line.Substring('ExtraBrowserDocks='.Length).Trim()
      if ($value -eq '') { return @() }
      # Assigned first: 5.1 writes a parsed array as one object.
      $parsed = ConvertFrom-Json -InputObject $value
      return $parsed
    }
  }
  return @()
}

function Get-OurScripts([string]$Path) {
  $j = ConvertFrom-Json -InputObject (Read-Text $Path)
  $modules = Get-Value $j 'modules'
  $list = @(Get-Value $modules 'scripts-tool')
  return @($list | Where-Object { $null -ne $_ -and ([string](Get-Value $_ 'path')).EndsWith('counter-hotkeys.lua') })
}

function Save-Screenshot([string]$Name) {
  try {
    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -AssemblyName System.Drawing
    $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
    $bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size)
    $out = Join-Path $Artifacts "$Name.png"
    $bmp.Save($out, [System.Drawing.Imaging.ImageFormat]::Png)
    $g.Dispose(); $bmp.Dispose()
    Note "Screenshot $Name.png ($($b.Width) x $($b.Height))"
  } catch {
    Note "No screenshot ($Name): $($_.Exception.Message)"
  }
}

function Start-Obs([string[]]$Extra = @()) {
  $exe = Get-ObsExe
  $flags = @($ObsFlags) + @($Extra)
  Note "Starting $exe $($flags -join ' ')"
  # OBS needs its own folder as the working folder, or it misses its locale files.
  $p = Start-Process -FilePath $exe -WorkingDirectory (Split-Path $exe) -ArgumentList $flags -PassThru
  $null = $p.Handle  # keeps the exit code readable after it exits
  return $p
}

# The visible top-level windows of one process, so a dialog OBS opens over
# its main window (the first-run Auto-Configuration Wizard) can be closed.
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class LcWindows {
  public delegate bool EnumProc(IntPtr hwnd, IntPtr lparam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc callback, IntPtr lparam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int max);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hwnd, uint msg, IntPtr wparam, IntPtr lparam);
  public static List<KeyValuePair<IntPtr, string>> Of(int pid) {
    var found = new List<KeyValuePair<IntPtr, string>>();
    EnumWindows(delegate (IntPtr h, IntPtr l) {
      uint owner;
      GetWindowThreadProcessId(h, out owner);
      if (owner == (uint)pid && IsWindowVisible(h)) {
        var sb = new StringBuilder(512);
        GetWindowText(h, sb, 512);
        found.Add(new KeyValuePair<IntPtr, string>(h, sb.ToString()));
      }
      return true;
    }, IntPtr.Zero);
    return found;
  }
  public static bool Close(IntPtr hwnd) { return PostMessage(hwnd, 0x0010, IntPtr.Zero, IntPtr.Zero); }
}
'@

function Show-ObsWindows([System.Diagnostics.Process]$P) {
  if ($P.HasExited) { return }
  $P.Refresh()
  Note "OBS main window: '$($P.MainWindowTitle)' (handle $($P.MainWindowHandle))"
  foreach ($w in [LcWindows]::Of($P.Id)) { Note "  OBS window: '$($w.Value)' (handle $($w.Key))" }
}

# Closes every OBS window other than the main one (as Cancel or the X would),
# so the main window's close is not blocked by a modal dialog.
function Close-ObsDialogs([System.Diagnostics.Process]$P) {
  foreach ($w in [LcWindows]::Of($P.Id)) {
    if ($w.Key -ne $P.MainWindowHandle -and $w.Value -ne '') {
      Note "Closing the OBS window '$($w.Value)'"
      $null = [LcWindows]::Close($w.Key)
      Start-Sleep -Seconds 2
    }
  }
}

# Polite first; Stop-Process only as the CI fallback. Returns polite, forced or exited.
function Stop-Obs([System.Diagnostics.Process]$P) {
  if ($P.HasExited) {
    Note "OBS had already exited (exit code $($P.ExitCode))."
    return 'exited'
  }
  Show-ObsWindows $P
  Close-ObsDialogs $P
  Show-ObsWindows $P
  $how = 'polite'
  $asked = $P.CloseMainWindow()
  if (-not ($asked -and $P.WaitForExit(60000))) {
    Write-Host "::warning::OBS did not close after a polite close (CloseMainWindow returned $asked). Closing it by force, which is for CI only."
    Save-Screenshot 'did-not-close'
    Stop-Process -Id $P.Id -Force
    $null = $P.WaitForExit(20000)
    $how = 'forced'
  } else {
    Pass "OBS closed politely (exit code $($P.ExitCode))."
  }
  $left = @(Get-Process -Name obs64 -ErrorAction SilentlyContinue)
  if ($left.Count -gt 0) { $left | Stop-Process -Force; Start-Sleep -Seconds 2 }
  Expect (@(Get-Process -Name obs64 -ErrorAction SilentlyContinue).Count -eq 0) 'OBS is not running'
  return $how
}

function Get-NewestLog {
  $dir = Join-Path $Cfg 'logs'
  if (-not (Test-Path -LiteralPath $dir)) { return $null }
  return (Get-ChildItem -LiteralPath $dir -File -Filter '*.txt' | Sort-Object LastWriteTime -Descending | Select-Object -First 1)
}

function Show-LogLines([string]$Path, [string]$Pattern) {
  # FileShare ReadWrite: OBS keeps its log open while it runs.
  $fs = New-Object IO.FileStream $Path, ([IO.FileMode]::Open), ([IO.FileAccess]::Read), ([IO.FileShare]::ReadWrite)
  $sr = New-Object IO.StreamReader $fs
  $text = $sr.ReadToEnd()
  $sr.Close()
  if ($Pattern -ne '') {
    foreach ($l in [regex]::Split($text, '\r?\n')) { if ($l -match $Pattern) { Write-Host "   log: $l" } }
  }
  return $text
}

function Wait-Port([int]$Port, [int]$Seconds) {
  $deadline = (Get-Date).AddSeconds($Seconds)
  while ((Get-Date) -lt $deadline) {
    $c = New-Object Net.Sockets.TcpClient
    try { $c.Connect('127.0.0.1', $Port); $c.Close(); return $true } catch { $c.Close(); Start-Sleep -Milliseconds 500 }
  }
  return $false
}

function Start-ZipServer {
  # T8: against a live page the installer must fetch the release zip itself.
  if (-not [string]::IsNullOrEmpty($env:LC_PAGE_URL)) {
    Remove-Item Env:LC_ZIP_URL -ErrorAction SilentlyContinue
    Note "page run: no local zip server; install.ps1 downloads the release zip from $env:LC_PAGE_URL"
    return $null
  }
  $zip = Join-Path (Get-Location) 'release\live-counter-for-obs.zip'
  Expect (Test-Path -LiteralPath $zip) "the job built release\live-counter-for-obs.zip ($((Get-Item -LiteralPath $zip).Length) bytes)"
  $p = Start-Process -FilePath 'node' -ArgumentList @('scripts/ci/serve-release.mjs', "$ZipPort") -NoNewWindow -PassThru `
    -RedirectStandardOutput (Join-Path $State 'zip-server.log') -RedirectStandardError (Join-Path $State 'zip-server.err')
  Expect (Wait-Port $ZipPort 20) "the zip is served on 127.0.0.1:$ZipPort"
  $env:LC_ZIP_URL = "http://127.0.0.1:$ZipPort/live-counter-for-obs.zip"
  return $p
}

function Stop-ZipServer($P) {
  if ($null -eq $P) { return }
  if (-not $P.HasExited) { Stop-Process -Id $P.Id -Force }
  $log = Join-Path $State 'zip-server.log'
  # Shared read: this PowerShell still holds the redirect handle.
  if (Test-Path -LiteralPath $log) { Note "zip server: $((Show-LogLines $log '').Trim() -replace '\r?\n', '; ')" }
}

# The operator's way: the script text fetched over HTTPS and run by iex, on
# Windows PowerShell 5.1. Returns everything it printed, as one string.
function Invoke-Operator([string]$Name) {
  if (-not [string]::IsNullOrEmpty($env:LC_PAGE_URL)) {
    # T8: the install page serves the four scripts at its root.
    $url = "$($env:LC_PAGE_URL.TrimEnd('/'))/$Name"
  } else {
    $sha = $env:LC_SHA
    if ([string]::IsNullOrEmpty($sha)) { Fail 'LC_SHA is not set' }
    $url = "https://raw.githubusercontent.com/$Repo/$sha/installer/windows/$Name"
  }
  Note "PowerShell $($PSVersionTable.PSVersion) $($PSVersionTable.PSEdition); TLS setting before the fetch: $([Net.ServicePointManager]::SecurityProtocol)"
  Note "irm $url | iex"
  $started = Get-Date
  $out = (& { irm $url | iex } *>&1 | Out-String)
  Note ("{0} finished in {1:N1} s" -f $Name, ((Get-Date) - $started).TotalSeconds)
  return $out
}

function Get-Password {
  $ws = ConvertFrom-Json -InputObject (Read-Text $WsPath)
  return [string](Get-Value $ws 'server_password')
}

# Prints the installer's output after checking it never shows the password.
function Show-Output([string]$Out) {
  $pw = Get-Password
  if ($pw -ne '') {
    Write-Host "::add-mask::$pw"
    Expect (-not $Out.Contains($pw)) 'the output never shows the WebSocket password'
  }
  Write-Host '----- output -----'
  Write-Host $Out.TrimEnd()
  Write-Host '------------------'
}

# Hashes of every OBS file the installer may touch and of the installed
# files, except live-counter-config.js (its revision is the install time, so
# it changes on every run by design), plus the list of backup copies.
function Get-Snapshot {
  $h = @{}
  $files = New-Object System.Collections.ArrayList
  $null = $files.Add((Join-Path $Cfg 'user.ini'))
  $null = $files.Add($WsPath)
  foreach ($c in (Get-Collections)) { $null = $files.Add($c.FullName) }
  foreach ($f in @(Get-ChildItem -LiteralPath $InstallDir -File)) {
    if ($f.Name -ne 'live-counter-config.js') { $null = $files.Add($f.FullName) }
  }
  foreach ($f in $files) { $h[$f] = (Get-FileHash -LiteralPath $f -Algorithm SHA256).Hash }
  $backups = @(Get-ChildItem -LiteralPath $Cfg -Recurse -File -Filter '*.live-counter-backup-*' | ForEach-Object { $_.FullName } | Sort-Object)
  return @{ Hashes = $h; Backups = $backups }
}

function Test-Installed([string]$Out) {
  Expect ($Out.Contains("Found OBS $ObsVersion.")) "install.ps1 found OBS $ObsVersion (registry entry, the real obs64.exe version)"
  Expect ($Out.Contains('Downloading Live Counter...')) 'install.ps1 downloaded the zip from LC_ZIP_URL'
  Expect ($Out.Contains('Done. Open OBS.')) 'install.ps1 finished with Done. Open OBS.'

  foreach ($f in @('dock.html', 'overlay.html', 'counter-hotkeys.lua', 'live-counter-config.js')) {
    Expect (Test-Path -LiteralPath (Join-Path $InstallDir $f) -PathType Leaf) "live-counter\$f is installed"
  }

  $ws = ConvertFrom-Json -InputObject (Read-Text $WsPath)
  Expect ((Get-Value $ws 'server_enabled') -eq $true) 'WebSocket server_enabled is true'
  Expect ((Get-Value $ws 'auth_required') -eq $true) 'WebSocket auth_required is true'
  $pw = [string](Get-Value $ws 'server_password')
  Expect ($pw.Length -ge 6) 'WebSocket has a password'

  $conn = Join-Path $InstallDir 'live-counter-config.js'
  $m = [regex]::Match((Read-Text $conn), '^window\.LIVE_COUNTER_CONFIG = \{ port: (\d+), password: ("(?:[^"\\]|\\.)*"), revision: ("[^"]+") \};\n$')
  Expect $m.Success 'live-counter-config.js has the expected shape'
  Expect ([int]$m.Groups[1].Value -eq [int](Get-Value $ws 'server_port')) "live-counter-config.js port matches OBS ($($m.Groups[1].Value))"
  Expect ((ConvertFrom-Json -InputObject $m.Groups[2].Value) -ceq $pw) 'live-counter-config.js password matches OBS'
  Save-State 'revision.txt' $m.Groups[3].Value

  $acl = Get-Acl -LiteralPath $conn
  $rules = @($acl.Access)
  $me = [Security.Principal.WindowsIdentity]::GetCurrent().User
  Expect $acl.AreAccessRulesProtected 'live-counter-config.js inherits no permissions'
  Expect ($rules.Count -eq 1) "live-counter-config.js has one access rule ($($rules.Count))"
  $sid = $rules[0].IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value
  Expect ($sid -eq $me.Value -and $rules[0].AccessControlType -eq 'Allow') "that rule is this user ($([Security.Principal.WindowsIdentity]::GetCurrent().Name)), $($rules[0].FileSystemRights)"

  $url = ([System.Uri](Join-Path $InstallDir 'dock.html')).AbsoluteUri
  $mine = @(Get-Docks | Where-Object { (Get-Value $_ 'title') -ceq 'Live Counter' })
  Expect ($mine.Count -eq 1) 'user.ini has one Live Counter dock'
  Expect ((Get-Value $mine[0] 'url') -ceq $url) "its address is $url"
  Expect ([string](Get-Value $mine[0] 'uuid') -match '^[0-9a-f]{32}$') 'its uuid is 32 hex characters'
  Note "user.ini starts with a UTF-8 BOM: $(Test-Bom (Join-Path $Cfg 'user.ini'))"

  $lua = (Join-Path $InstallDir 'counter-hotkeys.lua') -replace '\\', '/'
  $cols = @(Get-Collections)
  Expect ($cols.Count -ge 2) "there are $($cols.Count) scene collections"
  foreach ($c in $cols) {
    $ours = @(Get-OurScripts $c.FullName)
    Expect ($ours.Count -eq 1 -and (Get-Value $ours[0] 'path') -ceq $lua) "$($c.Name) has the hotkey script once, at $lua"
  }
}

switch ($Step) {
  'InstallObs' {
    $cache = Join-Path $env:RUNNER_TEMP 'obs-installer'
    if (-not (Test-Path -LiteralPath $cache)) { $null = New-Item -ItemType Directory -Path $cache }
    $exe = Join-Path $cache "OBS-Studio-$ObsVersion-Windows-x64-Installer.exe"
    if (Test-Path -LiteralPath $exe) {
      Note "OBS installer from the cache: $exe"
    } else {
      $url = "https://github.com/obsproject/obs-studio/releases/download/$ObsVersion/OBS-Studio-$ObsVersion-Windows-x64-Installer.exe"
      Note "Downloading $url"
      Invoke-WebRequest -Uri $url -OutFile $exe -UseBasicParsing
    }
    $hash = (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash.ToLowerInvariant()
    Expect ($hash -eq $env:OBS_SHA256.ToLowerInvariant()) "the OBS installer's SHA-256 is the one GitHub lists ($hash)"

    Note "Installing OBS $ObsVersion silently into $ObsDir"
    # NSIS: /S silent; /D= must come last and is not quoted.
    $p = Start-Process -FilePath $exe -ArgumentList "/S /D=$ObsDir" -PassThru -Wait
    Note "OBS installer exit code: $($p.ExitCode)"
    $obs = Get-ObsExe
    $deadline = (Get-Date).AddSeconds(120)
    while (-not (Test-Path -LiteralPath $obs) -and (Get-Date) -lt $deadline) { Start-Sleep -Seconds 2 }
    Expect (Test-Path -LiteralPath $obs) "OBS is installed at $obs"
    $v = (Get-Item -LiteralPath $obs).VersionInfo
    Note ("obs64.exe file version {0}.{1}.{2}.{3}, product version {4}" -f $v.FileMajorPart, $v.FileMinorPart, $v.FileBuildPart, $v.FilePrivatePart, $v.ProductVersion)
    Expect (-not (Test-Path -LiteralPath (Join-Path $env:ProgramFiles 'obs-studio\bin\64bit\obs64.exe'))) 'nothing in C:\Program Files\obs-studio, so install.ps1 must use the registry'

    $found = 0
    foreach ($key in @(
        'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*',
        'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*',
        'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*')) {
      foreach ($item in @(Get-ItemProperty -Path $key -ErrorAction SilentlyContinue)) {
        if ([string](Get-Value $item 'DisplayName') -like 'OBS Studio*') {
          $found++
          Note "Registry $($item.PSPath -replace '^.*::', '')"
          foreach ($n in @('DisplayName', 'DisplayVersion', 'InstallLocation', 'DisplayIcon', 'UninstallString')) {
            Note "  $n = $(Get-Value $item $n)"
          }
        }
      }
    }
    Expect ($found -ge 1) 'OBS has an uninstall registry entry'
    Expect (-not (Test-Path -LiteralPath $Cfg)) 'no OBS settings folder yet'
  }

  'FirstRun' {
    $p = Start-Obs
    $ini = Join-Path $Cfg 'user.ini'
    $ready = $false
    $deadline = (Get-Date).AddSeconds(120)
    while ((Get-Date) -lt $deadline) {
      if ($p.HasExited) { break }
      if ((Test-Path -LiteralPath $ini) -and @(Get-Collections).Count -gt 0 -and (Test-Path -LiteralPath $WsPath)) { $ready = $true; break }
      Start-Sleep -Seconds 2
    }
    if ($ready) { Start-Sleep -Seconds 10 }
    Show-ObsWindows $p
    Save-Screenshot 'first-run'
    $how = Stop-Obs $p
    Save-State 'first-run-close.txt' $how
    $log = Get-NewestLog
    if ($null -ne $log) {
      Copy-Item -LiteralPath $log.FullName -Destination (Join-Path $Artifacts "obs-first-run-$($log.Name)")
      $null = Show-LogLines $log.FullName '(?i)error|failed|d3d|warp|adapter|renderer|obs-websocket'
    }

    if ($ready) {
      Save-State 'obs-runs.txt' 'yes'
      Pass "OBS opened on this machine and saved its settings (closed: $how)"
    } else {
      # OBS could not start here: write the smallest settings OBS itself
      # writes, in the shapes from docs/installer-spike.md, and say so.
      Save-State 'obs-runs.txt' 'no'
      Write-Host '::warning::OBS did not save its settings on this machine. Writing a minimal user.ini, scene collection and WebSocket config in the shapes from docs/installer-spike.md instead.'
      foreach ($d in @($Cfg, (Join-Path $Cfg 'basic\scenes'), (Split-Path $WsPath))) {
        if (-not (Test-Path -LiteralPath $d)) { $null = New-Item -ItemType Directory -Path $d }
      }
      if (-not (Test-Path -LiteralPath $ini)) {
        Write-Text $ini "[General]`r`nFirstRun=true`r`n`r`n[Basic]`r`nProfile=Untitled`r`nProfileDir=Untitled`r`nSceneCollection=Untitled`r`nSceneCollectionFile=Untitled`r`n`r`n[BasicWindow]`r`n"
      }
      if (@(Get-Collections).Count -eq 0) {
        Write-Text (Join-Path $Cfg 'basic\scenes\Untitled.json') '{"current_program_scene": "Scene", "current_scene": "Scene", "groups": [], "modules": {}, "name": "Untitled", "scene_order": [{"name": "Scene"}], "sources": []}'
      }
      if (-not (Test-Path -LiteralPath $WsPath)) {
        Write-Text $WsPath "{`n  `"alerts_enabled`": false,`n  `"auth_required`": true,`n  `"first_load`": false,`n  `"server_enabled`": false,`n  `"server_password`": `"`",`n  `"server_port`": 4455`n}`n"
      }
    }

    # A second scene collection, so "every collection" is tested on more than one.
    $first = @(Get-Collections)[0]
    $j = ConvertFrom-Json -InputObject (Read-Text $first.FullName)
    $j.name = 'LC second'
    Write-Text (Join-Path $first.DirectoryName 'LC_second.json') (ConvertTo-Json -InputObject $j -Depth 100)
    Note "Scene collections: $((Get-Collections | ForEach-Object { $_.Name }) -join ', ')"
    $ws = ConvertFrom-Json -InputObject (Read-Text $WsPath)
    Note "WebSocket before the install: server_enabled=$(Get-Value $ws 'server_enabled') auth_required=$(Get-Value $ws 'auth_required') port=$(Get-Value $ws 'server_port')"
    Note "Settings folder: $((Get-ChildItem -LiteralPath $Cfg -Recurse -File | ForEach-Object { $_.FullName.Substring($Cfg.Length + 1) }) -join ', ')"
  }

  'Install' {
    Expect (@(Get-Process -Name obs64 -ErrorAction SilentlyContinue).Count -eq 0) 'OBS is closed before the install'
    $server = Start-ZipServer
    try { $out = Invoke-Operator 'install.ps1' } finally { Stop-ZipServer $server }
    Show-Output $out
    Test-Installed $out
    $backups = @(Get-ChildItem -LiteralPath $Cfg -Recurse -File -Filter '*.live-counter-backup-*')
    Note "Backup copies kept: $(($backups | ForEach-Object { $_.FullName.Substring($Cfg.Length + 1) }) -join ', ')"
    Expect ($backups.Count -ge 3) 'a backup copy was kept of each changed OBS file'
  }

  'Rerun' {
    $before = Get-Snapshot
    $pw = Get-Password
    $server = Start-ZipServer
    try { $out = Invoke-Operator 'install.ps1' } finally { Stop-ZipServer $server }
    Show-Output $out
    Expect ($out.Contains('Done. Open OBS.')) 'the second run finished with Done. Open OBS.'
    foreach ($line in @('The OBS WebSocket server is on (password kept).', 'The hotkey script is in every scene collection.', 'The Live Counter panel is in OBS.')) {
      Expect ($out.Contains($line)) "the second run says: $line"
    }
    $after = Get-Snapshot
    foreach ($k in $before.Hashes.Keys) {
      Expect ($after.Hashes.ContainsKey($k) -and $after.Hashes[$k] -eq $before.Hashes[$k]) "unchanged: $($k.Substring($Cfg.Length + 1))"
    }
    Expect ($after.Hashes.Count -eq $before.Hashes.Count) 'no new files'
    Expect (($after.Backups -join '|') -eq ($before.Backups -join '|')) 'no new backup copies'
    Expect ((Get-Password) -ceq $pw) 'the WebSocket password is the same'
    Test-Installed $out
    Note 'live-counter-config.js is rewritten on every run (its revision is the install time); its port and password are checked above.'
  }

  'RunObs' {
    if ((Get-State 'obs-runs.txt') -ne 'yes') {
      Write-Host '::warning::OBS could not open on this machine in the first-run step, so the log check waits for the church PC (T7).'
      return
    }
    $before = Get-NewestLog
    # Remote debugging lets read-dock.mjs read the dock's own Diagnostics rows.
    $p = Start-Obs @('--remote-debugging-port=9222')
    # On this fresh machine the dock has no saved password, so a WebSocket
    # client that connects and stays is the dock using live-counter-config.js.
    $want = @('Loaded lua script: counter-hotkeys.lua', 'Live Counter: default keys applied to 5 of 5', '[WebSocketServer::onOpen] New WebSocket client has connected')
    $seen = @{}
    $logPath = ''
    $deadline = (Get-Date).AddSeconds(150)
    while ((Get-Date) -lt $deadline -and $seen.Count -lt $want.Count) {
      if ($p.HasExited) { break }
      $log = Get-NewestLog
      if ($null -ne $log -and ($null -eq $before -or $log.FullName -ne $before.FullName)) {
        $logPath = $log.FullName
        $text = Show-LogLines $logPath ''
        foreach ($w in $want) { if ($text.Contains($w)) { $seen[$w] = $true } }
      }
      Start-Sleep -Seconds 3
    }
    $dockOk = $false
    $dockRows = ''
    if (-not $p.HasExited) {
      Note 'Reading the dock through remote debugging (up to 90 s, for the hotkey bridge hello)...'
      $dockRows = (& node scripts/ci/read-dock.mjs 90 | Out-String)
      $dockOk = ($LASTEXITCODE -eq 0)
      Write-Host $dockRows.TrimEnd()
    }
    $wsUp = Wait-Port 4455 5
    Show-ObsWindows $p
    Save-Screenshot 'obs-with-live-counter'
    $how = Stop-Obs $p
    Expect ($logPath -ne '') 'OBS wrote a new log'
    Copy-Item -LiteralPath $logPath -Destination (Join-Path $Artifacts ("obs-with-live-counter-" + (Split-Path $logPath -Leaf)))
    $null = Show-LogLines $logPath '(?i)lua|live counter|obs-websocket|browser|error|failed'
    foreach ($w in $want) { Expect ($seen.ContainsKey($w)) "the OBS log says: $w" }
    $logText = Show-LogLines $logPath ''
    Expect (-not $logText.Contains('code `4009`')) 'no WebSocket client was refused for a wrong password (close code 4009)'
    Expect $dockOk 'the dock says Connected to OBS and Hotkey bridge connected'
    Expect $wsUp 'the OBS WebSocket server was listening on port 4455'
    Note "OBS closed: $how"

    # On a polite close OBS saves the current collection, and the script its keys.
    if ($how -eq 'polite') {
      $iniText = Read-Text (Join-Path $Cfg 'user.ini')
      $m = [regex]::Match($iniText, '(?m)^SceneCollectionFile=(.+?)\r?$')
      Expect $m.Success 'user.ini names the current scene collection'
      # OBS 33 on Windows writes the file name with .json here.
      $name = $m.Groups[1].Value.Trim()
      if (-not $name.EndsWith('.json')) { $name += '.json' }
      $cur = Join-Path $Cfg ("basic\scenes\" + $name)
      $ours = @(Get-OurScripts $cur)
      Expect ($ours.Count -eq 1) 'the current collection still has the hotkey script once'
      $settings = Get-Value $ours[0] 'settings'
      $keys = @{ lc_inc_hotkey = 'OBS_KEY_EQUAL'; lc_dec_hotkey = 'OBS_KEY_MINUS'; lc_undo_hotkey = 'OBS_KEY_Z'; lc_pause_resume_hotkey = 'OBS_KEY_P'; lc_show_hide_hotkey = 'OBS_KEY_H' }
      foreach ($k in $keys.Keys) {
        $arr = @(Get-Value $settings $k)
        $ok = ($arr.Count -eq 1 -and (Get-Value $arr[0] 'key') -eq $keys[$k] -and (Get-Value $arr[0] 'control') -eq $true -and (Get-Value $arr[0] 'alt') -eq $true)
        Expect $ok "OBS saved $k as Ctrl+Alt+$($keys[$k] -replace '^OBS_KEY_', '')"
      }
    }
  }

  'Uninstall' {
    Expect (@(Get-Process -Name obs64 -ErrorAction SilentlyContinue).Count -eq 0) 'OBS is closed before the uninstall'
    $out = Invoke-Operator 'uninstall.ps1'
    Show-Output $out
    Expect ($out.Contains('Done. Open OBS.')) 'uninstall.ps1 finished with Done. Open OBS.'
    Expect (-not (Test-Path -LiteralPath $InstallDir)) 'the live-counter folder is gone'
    $mine = @(Get-Docks | Where-Object { (Get-Value $_ 'title') -ceq 'Live Counter' })
    Expect ($mine.Count -eq 0) 'user.ini has no Live Counter dock'
    foreach ($c in (Get-Collections)) {
      Expect (@(Get-OurScripts $c.FullName).Count -eq 0) "$($c.Name) has no hotkey script"
    }
    $ws = ConvertFrom-Json -InputObject (Read-Text $WsPath)
    Expect ((Get-Value $ws 'server_enabled') -eq $true -and (Get-Value $ws 'auth_required') -eq $true) 'the WebSocket server stays on, with authentication'
  }
}
