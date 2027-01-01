# AeroSync annotation overlay (Windows).
# A transparent, click-through, always-on-top window over the primary screen. The host CLI pipes one
# JSON command per line to this script's stdin; each paints/updates an annotation so the person AT the
# host sees the operator's laser pointer, pen strokes, arrows and shapes on their real screen.
# Commands: {"op":"laser","pt":{x,y},"color":"#rrggbb"}  {"op":"draw","shape":"pen|arrow|rect|ellipse","pts":[{x,y}..],"color","ttl"}
#           {"op":"clear"}  {"op":"hide"}  {"op":"quit"}     Coordinates are normalized 0..1 of the shared screen.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing

# Best-effort DPI awareness so normalized coords line up with the captured screen.
try { Add-Type -Name D -Namespace W -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();' ; [W.D]::SetProcessDPIAware() | Out-Null } catch {}

# Click-through / no-activate window styles, applied once the handle exists.
Add-Type -Name WinStyle -Namespace AS -MemberDefinition @'
[DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h, int i);
[DllImport("user32.dll")] public static extern int SetWindowLong(IntPtr h, int i, int v);
'@

# Background stdin reader: a .NET thread enqueues lines so the UI thread never blocks on a read.
Add-Type -Name StdinPump -Namespace AS -MemberDefinition @'
public static System.Collections.Concurrent.ConcurrentQueue<string> Lines = new System.Collections.Concurrent.ConcurrentQueue<string>();
public static volatile bool Done = false;
public static void Start() {
    var t = new System.Threading.Thread(delegate() {
        try { string s; while ((s = System.Console.In.ReadLine()) != null) { Lines.Enqueue(s); } } catch {}
        Done = true;
    });
    t.IsBackground = true; t.Start();
}
'@
[AS.StdinPump]::Start()

$bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$form = New-Object System.Windows.Forms.Form
$form.FormBorderStyle = 'None'
$form.StartPosition = 'Manual'
$form.Bounds = $bounds
$form.TopMost = $true
$form.ShowInTaskbar = $false
# Off-magenta transparency key: a colour a user would never pick in the annotation palette, so real
# pen colours (including pure magenta #ff00ff) always render instead of turning see-through.
$keyColor = [System.Drawing.Color]::FromArgb(253, 1, 254)
$form.BackColor = $keyColor
$form.TransparencyKey = $keyColor   # fully see-through where nothing is drawn

# Shared UI-thread state (only the timer tick below mutates these, so no locking needed).
$state = @{ shapes = New-Object System.Collections.ArrayList; laser = $null; laserAt = 0 }
$GWL_EXSTYLE = -20
$WS_EX_LAYERED = 0x80000; $WS_EX_TRANSPARENT = 0x20; $WS_EX_NOACTIVATE = 0x8000000; $WS_EX_TOOLWINDOW = 0x80

function To-Px($p) { New-Object System.Drawing.PointF ([single]($p.x * $bounds.Width)), ([single]($p.y * $bounds.Height)) }

$form.Add_Shown({
    $h = $form.Handle
    $ex = [AS.WinStyle]::GetWindowLong($h, $GWL_EXSTYLE)
    [AS.WinStyle]::SetWindowLong($h, $GWL_EXSTYLE, $ex -bor $WS_EX_LAYERED -bor $WS_EX_TRANSPARENT -bor $WS_EX_NOACTIVATE -bor $WS_EX_TOOLWINDOW) | Out-Null
})

$form.Add_Paint({
    param($sender, $e)
    $g = $e.Graphics
    $g.SmoothingMode = 'AntiAlias'
    $now = [Environment]::TickCount
    for ($i = $state.shapes.Count - 1; $i -ge 0; $i--) {
        $s = $state.shapes[$i]
        $age = $now - $s.born
        $alpha = 255
        if ($s.ttl -gt 0) {
            if ($age -gt ($s.ttl + 600)) { $state.shapes.RemoveAt($i); continue }
            if ($age -gt $s.ttl) { $alpha = [int](255 * (1 - ($age - $s.ttl) / 600.0)) }
        }
        if ($alpha -le 0) { continue }
        $col = [System.Drawing.Color]::FromArgb($alpha, $s.color)
        $pen = New-Object System.Drawing.Pen $col, 4
        $pen.LineJoin = 'Round'; $pen.StartCap = 'Round'; $pen.EndCap = 'Round'
        $pts = @($s.pts | ForEach-Object { To-Px $_ })
        switch ($s.shape) {
            'pen'     { if ($pts.Count -ge 2) { $g.DrawLines($pen, [System.Drawing.PointF[]]$pts) } }
            'arrow'   { if ($pts.Count -ge 2) { $pen.CustomEndCap = New-Object System.Drawing.Drawing2D.AdjustableArrowCap 5, 5; $g.DrawLine($pen, $pts[0], $pts[1]) } }
            'rect'    { if ($pts.Count -ge 2) { $g.DrawRectangle($pen, [Math]::Min($pts[0].X, $pts[1].X), [Math]::Min($pts[0].Y, $pts[1].Y), [Math]::Abs($pts[1].X - $pts[0].X), [Math]::Abs($pts[1].Y - $pts[0].Y)) } }
            'ellipse' { if ($pts.Count -ge 2) { $g.DrawEllipse($pen, [Math]::Min($pts[0].X, $pts[1].X), [Math]::Min($pts[0].Y, $pts[1].Y), [Math]::Abs($pts[1].X - $pts[0].X), [Math]::Abs($pts[1].Y - $pts[0].Y)) } }
        }
        $pen.Dispose()
    }
    if ($state.laser -and ($now - $state.laserAt) -lt 1400) {
        $a = [int](220 * [Math]::Max(0, 1 - ($now - $state.laserAt) / 1400.0))
        $lp = To-Px $state.laser
        $br = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb($a, $state.laser.color))
        $g.FillEllipse($br, $lp.X - 10, $lp.Y - 10, 20, 20); $br.Dispose()
    }
})

# UI timer: drain incoming commands, update state, repaint. Single-threaded, so state is safe.
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 33
$timer.Add_Tick({
    $line = $null
    $got = $false
    while ([AS.StdinPump]::Lines.TryDequeue([ref]$line)) {
        $got = $true
        $cmd = $null
        try { $cmd = $line | ConvertFrom-Json } catch { continue }
        switch ($cmd.op) {
            'quit'  { $form.Close(); return }
            'clear' { $state.shapes.Clear(); $state.laser = $null }
            'hide'  { $state.laser = $null }
            'laser' {
                $c = try { [System.Drawing.ColorTranslator]::FromHtml($cmd.color) } catch { [System.Drawing.Color]::Red }
                $state.laser = @{ x = [double]$cmd.pt.x; y = [double]$cmd.pt.y; color = $c }; $state.laserAt = [Environment]::TickCount
            }
            'draw' {
                $c = try { [System.Drawing.ColorTranslator]::FromHtml($cmd.color) } catch { [System.Drawing.Color]::Red }
                $pts = @($cmd.pts | ForEach-Object { @{ x = [double]$_.x; y = [double]$_.y } })
                [void]$state.shapes.Add(@{ shape = "$($cmd.shape)"; color = $c; pts = $pts; born = [Environment]::TickCount; ttl = [int]$cmd.ttl })
            }
        }
    }
    if ([AS.StdinPump]::Done -and [AS.StdinPump]::Lines.IsEmpty) { $form.Close(); return }
    # Repaint while there's anything live (shapes present, or the laser still fading).
    if ($got -or $state.shapes.Count -gt 0 -or ($state.laser -and ([Environment]::TickCount - $state.laserAt) -lt 1400)) { $form.Invalidate() }
})
$timer.Start()

[System.Windows.Forms.Application]::EnableVisualStyles()
[System.Windows.Forms.Application]::Run($form)
