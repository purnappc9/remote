# Launch a process DE-ELEVATED (at the logged-in user's normal integrity) from the elevated host.
# Chromium refuses to screen-capture while elevated, so the admin host uses this to start the
# capture browser as the normal user: it borrows the desktop shell's (explorer) token and calls
# CreateProcessWithTokenW. Input injection stays in the elevated host, so admin windows are still
# controllable. Prints "PID=<n>" on success or "ERR=<reason>".
param([Parameter(Mandatory = $true)][string]$B64)
$ErrorActionPreference = 'Stop'
try {
    $dec = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($B64))
    $sep = $dec.IndexOf('||'); $exe = $dec.Substring(0, $sep); $cmd = $dec.Substring($sep + 2)
    Add-Type -Namespace AeroDe -Name N -MemberDefinition @'
[DllImport("user32.dll")] public static extern IntPtr GetShellWindow();
[DllImport("user32.dll", SetLastError=true)] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
[DllImport("kernel32.dll", SetLastError=true)] public static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
[DllImport("advapi32.dll", SetLastError=true)] public static extern bool OpenProcessToken(IntPtr proc, uint access, out IntPtr token);
[DllImport("advapi32.dll", SetLastError=true)] public static extern bool DuplicateTokenEx(IntPtr token, uint access, IntPtr attr, int imp, int type, out IntPtr dup);
[DllImport("kernel32.dll", SetLastError=true)] public static extern bool CloseHandle(IntPtr h);
[StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] public struct STARTUPINFO { public int cb; public string reserved; public string desktop; public string title; public int x,y,xSize,ySize,xCount,yCount,fill,flags; public short show, r2; public IntPtr r3, stdIn, stdOut, stdErr; }
[StructLayout(LayoutKind.Sequential)] public struct PROCINFO { public IntPtr proc, thread; public uint pid, tid; }
[DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)] public static extern bool CreateProcessWithTokenW(IntPtr token, uint logonFlags, string appName, System.Text.StringBuilder cmdLine, uint creationFlags, IntPtr env, string curDir, ref STARTUPINFO si, out PROCINFO pi);
'@
    $shell = [AeroDe.N]::GetShellWindow()
    if ($shell -eq [IntPtr]::Zero) { 'ERR=no-shell'; exit 1 }   # no interactive desktop (e.g. nobody signed in)
    [uint32]$spid = 0; [void][AeroDe.N]::GetWindowThreadProcessId($shell, [ref]$spid)
    $ph = [AeroDe.N]::OpenProcess(0x0400, $false, $spid)        # PROCESS_QUERY_INFORMATION
    if ($ph -eq [IntPtr]::Zero) { "ERR=open-$([Runtime.InteropServices.Marshal]::GetLastWin32Error())"; exit 1 }
    $tok = [IntPtr]::Zero
    if (-not [AeroDe.N]::OpenProcessToken($ph, 0x00000002, [ref]$tok)) { "ERR=opentoken-$([Runtime.InteropServices.Marshal]::GetLastWin32Error())"; exit 1 }  # TOKEN_DUPLICATE
    $dup = [IntPtr]::Zero
    if (-not [AeroDe.N]::DuplicateTokenEx($tok, 0x02000000, [IntPtr]::Zero, 2, 1, [ref]$dup)) { "ERR=dup-$([Runtime.InteropServices.Marshal]::GetLastWin32Error())"; exit 1 }  # MAXIMUM_ALLOWED, SecurityImpersonation, TokenPrimary
    $si = New-Object AeroDe.N+STARTUPINFO; $si.cb = [Runtime.InteropServices.Marshal]::SizeOf($si); $si.desktop = 'winsta0\default'
    $si.flags = 0x00000001   # STARTF_USESHOWWINDOW
    $si.show = 0             # SW_HIDE - keep the capture window hidden (no taskbar button), same as normal mode
    $pi = New-Object AeroDe.N+PROCINFO
    $sb = New-Object System.Text.StringBuilder($cmd, [Math]::Max($cmd.Length + 1, 512))
    # Current directory must be a real path - a null/empty one makes CreateProcessWithTokenW fail with 123.
    $ok = [AeroDe.N]::CreateProcessWithTokenW($dup, 0, $exe, $sb, 0, [IntPtr]::Zero, $env:SystemRoot, [ref]$si, [ref]$pi)
    if ($ok) { [void][AeroDe.N]::CloseHandle($pi.proc); [void][AeroDe.N]::CloseHandle($pi.thread); "PID=$($pi.pid)" }
    else { "ERR=create-$([Runtime.InteropServices.Marshal]::GetLastWin32Error())" }
} catch { "ERR=ex-$($_.Exception.Message -replace '\s+', ' ')" }
