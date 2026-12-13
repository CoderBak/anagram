# Fixed Windows maintenance worker. Launched from the installed trusted helper, or from a
# terminal (Command Prompt, which expands %LOCALAPPDATA%) to uninstall without the browser, or
# to finish an uninstall that stopped partway (a file in use, the window closed):
#   powershell -NoProfile -ExecutionPolicy Bypass -File "%LOCALAPPDATA%\Anagram\app\maintenance.ps1" -Operation uninstall -ComponentHome "%LOCALAPPDATA%\Anagram"
param(
  [Parameter(Mandatory=$true)][ValidateSet('update','uninstall')][string]$Operation,
  [Parameter(Mandatory=$true)][string]$ComponentHome,
  # A browser-initiated operation waits for the requesting component to release its lock.
  [int]$HostPid = 0,
  [ValidateSet('en','zh_CN')][string]$Language = 'en',
  # An update requested by the extension installs the extension's own release.
  [ValidatePattern('^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$')][string]$Release
)
$ErrorActionPreference = 'Stop'
$homeLock = $null
$exitCode = 1
# An uninstall that already removed the registrations and retired the ownership marker.
$resuming = $false
$retired = $false
# An unnamed, non-inheritable job owns this fixed worker and its descendants.
# Windows 8+ supports nested jobs; failure to establish one aborts before writes.
# https://learn.microsoft.com/windows/win32/procthread/job-objects
function Start-MaintenanceJob {
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class AnagramMaintenanceJob {
  [StructLayout(LayoutKind.Sequential)] struct BasicLimits {
    public long ProcessTime, JobTime; public uint Flags;
    public UIntPtr MinWorkingSet, MaxWorkingSet; public uint ActiveLimit;
    public UIntPtr Affinity; public uint Priority, Scheduling;
  }
  [StructLayout(LayoutKind.Sequential)] struct IoCounters {
    public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
  }
  [StructLayout(LayoutKind.Sequential)] struct ExtendedLimits {
    public BasicLimits Basic; public IoCounters Io;
    public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
  }
  [StructLayout(LayoutKind.Sequential)] struct Accounting {
    public long User, Kernel, PeriodUser, PeriodKernel;
    public uint PageFaults, TotalProcesses, ActiveProcesses, TerminatedProcesses;
  }
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  static extern IntPtr CreateJobObject(IntPtr attributes, string name);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool SetInformationJobObject(IntPtr job, int kind, ref ExtendedLimits limits, uint size);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool QueryInformationJobObject(IntPtr job, int kind, out Accounting info, uint size, IntPtr returned);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  static IntPtr job;
  public static void Start() {
    job = CreateJobObject(IntPtr.Zero, null);
    if (job == IntPtr.Zero) throw new Win32Exception();
    var limits = new ExtendedLimits(); limits.Basic.Flags = 0x2000; // KILL_ON_JOB_CLOSE
    if (!SetInformationJobObject(job, 9, ref limits, (uint)Marshal.SizeOf(limits)) ||
        !AssignProcessToJobObject(job, GetCurrentProcess())) {
      int error = Marshal.GetLastWin32Error(); CloseHandle(job); job = IntPtr.Zero;
      throw new Win32Exception(error);
    }
    // Keep the only job handle until this process exits. Its closure terminates
    // any remaining descendant, including one whose immediate parent crashed.
  }
  public static bool ChildrenExited() {
    Accounting info;
    if (!QueryInformationJobObject(job, 1, out info, (uint)Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero))
      throw new Win32Exception();
    return info.ActiveProcesses <= 1;
  }
}
'@
  [AnagramMaintenanceJob]::Start()
}
function Say([string]$En,[string]$Zh) { if ($Language -eq 'zh_CN') { Write-Host $Zh } else { Write-Host $En } }
# Never traverse a junction or symlink while resolving a receipt entry.
function Test-PlainPath([string]$Path) {
  for ($p = [IO.Path]::GetFullPath($Path); $p; $p = [IO.Path]::GetDirectoryName($p)) {
    $item = Get-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue
    if ($item -and ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return $false }
  }
  return $true
}
function Remove-EmptyDirectory([string]$Path) {
  if ((Test-PlainPath $Path) -and [IO.Directory]::Exists($Path) -and
      -not @(Get-ChildItem -LiteralPath $Path -Force).Count) {
    [IO.Directory]::Delete($Path, $false)
  }
}
function Remove-RecordedFiles {
  $plan = Join-Path $ComponentHome '.anagram-removal.json'
  if (-not (Test-PlainPath $plan)) { throw 'Unsafe file receipt' }
  if (-not [IO.File]::Exists($plan)) {
    Say "Unverified files were kept in $ComponentHome" "未能验证归属的文件已保留在 $ComponentHome"
    return
  }
  $receiptData = Get-Content -LiteralPath $plan -Encoding UTF8 -Raw | ConvertFrom-Json
  if ($receiptData.schema_version -ne 1 -or $receiptData.home -ne $ComponentHome) { throw 'Invalid file receipt' }
  $items = @($receiptData.files.PSObject.Properties)
  foreach ($item in $items) {
    $name = $item.Name
    if ($name -match '[. ](/|$)|(^|/)(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])([./]|$)' -or $name -match '(^|/)(|\.|\.\.)(/|$)|[\\:\x00]' -or
        $name -notmatch '^(?:(app|bin|venv|extension|python|models|cache|hf|native|run)(/|$)|(?:VERSION|component-state\.json|active-detector\.json|pending-detector\.json|download-error\.json|runtime\.json|runtime-crashes\.json)$)' -or
        ($item.Value -cne 'dir' -and $item.Value -cnotmatch '^(?:[0-9a-f]{64}|link:.*)$')) { throw 'Invalid file entry in the uninstall receipt' }
  }
  # Leave the worker until every ordinary file has been processed so a locked
  # file can be retried from the same terminal command.
  $ordered = @($items | Sort-Object @{Expression={ $_.Name -eq 'app/maintenance.ps1' }},@{Expression={ $_.Name.Length };Descending=$true})
  foreach ($item in $ordered) {
    $path = Join-Path $ComponentHome $item.Name
    if (-not (Test-PlainPath $path)) { continue }
    if ($item.Value -eq 'dir') { Remove-EmptyDirectory $path }
    elseif ([IO.File]::Exists($path) -and (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -eq $item.Value) {
      [IO.File]::Delete($path)
    }
  }
  if ($homeLock -and $homeLock.Length -le 1) {
    $homeLock.Position = 0
    if ($homeLock.ReadByte() -le 0) { [IO.File]::Delete((Join-Path $ComponentHome '.native-host.lock')) }
  }
  foreach ($name in @('app/.anagram-installed-files.json','native-registration.json','.anagram-removal.json','.native-uninstall.json')) {
    $path = Join-Path $ComponentHome $name
    if ((Test-PlainPath $path) -and [IO.File]::Exists($path)) { [IO.File]::Delete($path) }
  }
  $marker = Join-Path $ComponentHome '.anagram-home'
  if ((Test-PlainPath $marker) -and [IO.File]::Exists($marker) -and ([IO.FileInfo]::new($marker)).Length -le ([Text.Encoding]::UTF8.GetByteCount($ComponentHome) + 128)) {
    $expected = @("Anagram installation: $ComponentHome",'Anagram installation folder.')
    if ($expected -ccontains [IO.File]::ReadAllText($marker).TrimEnd([char[]]"`r`n")) { [IO.File]::Delete($marker) }
  }
  foreach ($name in @('app','bin','native','models','hf','cache','run')) { Remove-EmptyDirectory (Join-Path $ComponentHome $name) }
  Remove-EmptyDirectory $ComponentHome
  if ([IO.Directory]::Exists($ComponentHome)) { Say "Unverified files were kept in $ComponentHome" "未能验证归属的文件已保留在 $ComponentHome" }
}
function Check-Home {
  $canonical = [IO.Path]::GetFullPath($ComponentHome).TrimEnd('\')
  if ($canonical -eq [IO.Path]::GetPathRoot($canonical).TrimEnd('\') -or $canonical -eq $env:USERPROFILE) { throw 'Unsafe component home' }
  if (-not (Test-PlainPath $canonical)) { throw 'Component home has a linked ancestor' }
  $item = Get-Item -LiteralPath $canonical -Force
  if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Component home is a reparse point' }
  $journal = Join-Path $canonical '.anagram-install.json'
  if (-not (Test-PlainPath $journal) -or [IO.File]::Exists($journal)) {
    throw "Windows setup is unfinished. Run the verified install.ps1 with -CleanupOnly -ComponentHome `"$canonical`" before using the uninstaller."
  }
  $markerPath = Join-Path $canonical '.native-component.json'
  $retiredPath = Join-Path $canonical '.native-uninstall.json'
  if ((Test-Path -LiteralPath $markerPath) -and (Test-Path -LiteralPath $retiredPath)) { throw 'Existing uninstall record conflicts with the active component' }
  if ($Operation -eq 'uninstall' -and -not (Test-Path -LiteralPath $markerPath) -and (Test-Path -LiteralPath $retiredPath -PathType Leaf)) {
    # Only files remain of an uninstall that stopped partway, and the marker it renamed
    # says whose they are, as `anagram uninstall` finishes one on macOS and Linux.
    $markerPath = $retiredPath
    $script:resuming = $true
  }
  if (-not (Test-PlainPath $markerPath) -or -not (Test-PlainPath (Join-Path $canonical '.anagram-home'))) { throw 'Unsafe component marker' }
  $marker = Get-Content -LiteralPath $markerPath -Encoding UTF8 -Raw | ConvertFrom-Json
  if ($marker.schema_version -ne 1 -or $marker.host -ne 'dev.coderbak.anagram' -or $marker.home -ne $canonical) { throw 'Component ownership marker mismatch' }
  if (-not (Test-Path -LiteralPath (Join-Path $canonical '.anagram-home') -PathType Leaf)) { throw 'Component ownership marker missing' }
  return $canonical
}
try {
  Start-MaintenanceJob
  if ($HostPid -gt 0) {
    Say 'Waiting for the browser component to stop…' '正在等待浏览器本地组件退出…'
    $process = Get-Process -Id $HostPid -ErrorAction SilentlyContinue
    if ($process -and -not $process.WaitForExit(60000)) { throw 'Browser component did not stop. Close Anagram setup and retry.' }
    # The launcher may exit milliseconds after Python; bounded wait avoids an EXE lock race.
    Start-Sleep -Milliseconds 500
  }
  $ComponentHome = Check-Home
  $lockPath = Join-Path $ComponentHome '.native-host.lock'
  if (Test-Path -LiteralPath $lockPath) {
    if ((Get-Item -LiteralPath $lockPath -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Native lock is a reparse point' }
  }
  # Same first-byte exclusive lock used by Python/filelock on Windows. Delete
  # sharing lets uninstall remove the retired tree while this handle remains held.
  $homeLock = [IO.FileStream]::new($lockPath,[IO.FileMode]::OpenOrCreate,[IO.FileAccess]::ReadWrite,([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete))
  try { $homeLock.Lock(0,1) } catch [IO.IOException] { throw 'The local component is in use. Close the browser (or its Anagram connection) and retry.' }
  $null = Check-Home
  $python = Join-Path $ComponentHome 'venv\Scripts\python.exe'
  $helper = Join-Path $ComponentHome 'app\native_registration.py'
  if ($Operation -eq 'update') {
    Say 'Updating the local component…' '正在更新本地组件…'
    $planText = & $python -I $helper update --home $ComponentHome --worker
    if ($LASTEXITCODE -ne 0) { throw 'Component update preparation failed' }
    $plan = $planText | ConvertFrom-Json
    $installer = Join-Path $ComponentHome 'app\install.ps1'
    if ($plan.status -ne 'prepared' -or $plan.installer -ne $installer -or $plan.browser -notin @('chrome','firefox') -or $plan.language -notin @('en','zh_CN')) { throw 'Invalid fixed update plan' }
    if (($plan.browser -eq 'chrome' -and $plan.extension_id -cnotmatch '^[a-p]{32}$') -or ($plan.browser -eq 'firefox' -and $plan.extension_id -ne 'anagram@coderbak.dev')) { throw 'Invalid update extension ID' }
    if ((Get-Item -LiteralPath $installer -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Installer is a reparse point' }
    # Stay in this process so the installer can validate and borrow the actual
    # locked FileStream. A flag/environment variable never bypasses its lock.
    $pinned = @{}
    if ($Release) { $pinned.ReleaseUrl = "https://github.com/CoderBak/anagram-plugin/releases/download/v$Release" }
    & $installer -ComponentHome $ComponentHome -Browser $plan.browser -ExtensionId $plan.extension_id -Language $plan.language -MaintenanceLock $homeLock @pinned
  } else {
    if ($resuming) {
      Say 'Finishing an interrupted removal: only component files remain…' '正在完成上次中断的卸载：只剩组件文件…'
    } else {
      Say 'Removing owned browser registrations and component files…' '正在移除属于 Anagram 的浏览器注册和组件文件…'
      & $python -I $helper prepare-removal --home $ComponentHome
      if ($LASTEXITCODE -ne 0) { throw 'Could not verify the installed file receipt' }
      & $python -I $helper unregister --home $ComponentHome
      if ($LASTEXITCODE -ne 0) { throw 'Native registration cleanup failed; component files were kept' }
      $null = Check-Home
    }
    # Revoke startup authority before the lock pathname can disappear. Both markers and
    # this worker go last, so an interrupted removal is still an Anagram folder a reinstall
    # accepts, and running this worker again from it finishes the job.
    if (-not $resuming) {
      Move-Item -LiteralPath (Join-Path $ComponentHome '.native-component.json') -Destination (Join-Path $ComponentHome '.native-uninstall.json')
    }
    $retired = $true
    Remove-RecordedFiles
  }
  $deadline = [DateTime]::UtcNow.AddSeconds(5)
  while (-not [AnagramMaintenanceJob]::ChildrenExited()) {
    if ([DateTime]::UtcNow -ge $deadline) { throw 'A maintenance child process has not stopped; close this window before retrying.' }
    Start-Sleep -Milliseconds 50
  }
  if ($Operation -eq 'update') {
    Say 'Update complete. Return to Anagram and reconnect.' '更新完成。请返回 Anagram 并重新连接。'
  } else {
    Say 'Local component removed. You can now remove the Anagram browser extension.' '本地组件已移除。现在可以移除 Anagram 浏览器扩展。'
  }
  $exitCode = 0
} catch {
  Write-Host $_.Exception.Message -ForegroundColor Red
  $worker = Join-Path $ComponentHome 'app\maintenance.ps1'
  if ($retired -and (Test-Path -LiteralPath $worker)) {
    $finish = "powershell -NoProfile -ExecutionPolicy Bypass -File `"$worker`" -Operation uninstall -ComponentHome `"$ComponentHome`""
    Say "The browser registrations are removed; only files remain. Close whatever is using them, then finish with:`n  $finish" "浏览器注册已移除，只剩文件。关闭正在使用这些文件的程序后，运行下面的命令完成卸载：`n  $finish"
  } else {
    Say 'Maintenance failed. Files may remain; see the message above.' '操作失败，可能仍有文件保留。请查看上方提示。'
  }
} finally {
  # Never release ownership while a failed/abandoned descendant could still write.
  # On success every descendant has exited. On failure keep the lock through exit;
  # the job closes with this process and terminates its remaining process tree.
  if ($exitCode -eq 0 -and $homeLock) { $homeLock.Dispose(); $homeLock = $null }
  # The helper's run has a window of its own, which would close with the message unread.
  if ($HostPid -gt 0) {
    Say 'Press Enter to close this window.' '按 Enter 关闭此窗口。'
    $null = Read-Host
  }
  [Environment]::Exit($exitCode)
}
