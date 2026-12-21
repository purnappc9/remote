# AeroSync input helper for Windows. Reads one JSON command per line on stdin and injects it with SendInput.
# Started and kept alive by aerosync-host.js. No native Node modules needed.
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public static class AeroInput {
    [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr extra; }
    [StructLayout(LayoutKind.Sequential)] struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr extra; }
    [StructLayout(LayoutKind.Explicit)] struct UNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
    [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public UNION u; }

    [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint n, INPUT[] inputs, int size);
    [DllImport("user32.dll")] static extern short VkKeyScanW(char ch);
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();

    const uint MOVE = 0x0001, LDOWN = 0x0002, LUP = 0x0004, RDOWN = 0x0008, RUP = 0x0010, MDOWN = 0x0020, MUP = 0x0040, WHEEL = 0x0800, ABS = 0x8000;
    const uint KEYUP = 0x0002, UNICODE = 0x0004, EXTENDED = 0x0001;

    static Dictionary<string, ushort> named = new Dictionary<string, ushort>(StringComparer.OrdinalIgnoreCase) {
        {"Enter",0x0D},{"Backspace",0x08},{"Tab",0x09},{"Escape",0x1B},{"Esc",0x1B},{"Shift",0x10},{"Control",0x11},{"Alt",0x12},
        {"Meta",0x5B},{"OS",0x5B},{"CapsLock",0x14},{"Pause",0x13},{"ContextMenu",0x5D},{"PrintScreen",0x2C},{"NumLock",0x90},{"ScrollLock",0x91},
        {"ArrowLeft",0x25},{"ArrowUp",0x26},{"ArrowRight",0x27},{"ArrowDown",0x28},{"Left",0x25},{"Up",0x26},{"Right",0x27},{"Down",0x28},
        {"Insert",0x2D},{"Delete",0x2E},{"Home",0x24},{"End",0x23},{"PageUp",0x21},{"PageDown",0x22},
        {"F1",0x70},{"F2",0x71},{"F3",0x72},{"F4",0x73},{"F5",0x74},{"F6",0x75},{"F7",0x76},{"F8",0x77},{"F9",0x78},{"F10",0x79},{"F11",0x7A},{"F12",0x7B}
    };
    static HashSet<ushort> extended = new HashSet<ushort> { 0x25,0x26,0x27,0x28,0x2D,0x2E,0x24,0x23,0x21,0x22,0x5B,0x5D,0x90 };
    static bool shiftHeld = false;

    public static void Init() { try { SetProcessDPIAware(); } catch { } }

    static void Send(INPUT i) { SendInput(1, new INPUT[] { i }, Marshal.SizeOf(typeof(INPUT))); }
    static void Mouse(uint flags, int dx, int dy, uint data) {
        INPUT i = new INPUT(); i.type = 0; i.u.mi.dx = dx; i.u.mi.dy = dy; i.u.mi.mouseData = data; i.u.mi.dwFlags = flags; Send(i);
    }
    static void Key(ushort vk, ushort scan, uint flags) {
        INPUT i = new INPUT(); i.type = 1; i.u.ki.wVk = vk; i.u.ki.wScan = scan; i.u.ki.dwFlags = flags; Send(i);
    }

    // x, y are 0..1 of the captured (primary) screen.
    public static void MoveAbs(double x, double y) {
        x = Math.Max(0, Math.Min(1, x)); y = Math.Max(0, Math.Min(1, y));
        Mouse(MOVE | ABS, (int)(x * 65535), (int)(y * 65535), 0);
    }
    public static void MoveRel(int dx, int dy) { Mouse(MOVE, dx, dy, 0); }
    public static void Button(string button, bool down) {
        uint f;
        if (button == "right") f = down ? RDOWN : RUP;
        else if (button == "middle") f = down ? MDOWN : MUP;
        else f = down ? LDOWN : LUP;
        Mouse(f, 0, 0, 0);
    }
    public static void Wheel(int delta) { Mouse(WHEEL, 0, 0, (uint)delta); }

    public static void KeyEvent(string key, bool down) {
        if (string.IsNullOrEmpty(key)) return;
        ushort vk;
        if (named.TryGetValue(key, out vk)) {
            if (vk == 0x10) shiftHeld = down;
            Key(vk, 0, (down ? 0 : KEYUP) | (extended.Contains(vk) ? EXTENDED : 0));
            return;
        }
        if (key == "Spacebar") key = " ";
        if (key.Length == 1) {
            char c = key[0];
            short scan = VkKeyScanW(c);
            if (scan != -1) {
                ushort v = (ushort)(scan & 0xFF);
                bool needShift = (scan & 0x100) != 0;
                bool needCtrl = (scan & 0x200) != 0, needAlt = (scan & 0x400) != 0;
                if (needCtrl || needAlt) { UnicodeKey(c, down); return; } // AltGr characters: type them directly
                if (down && needShift && !shiftHeld) { Key(0x10, 0, 0); Key(v, 0, 0); Key(0x10, 0, KEYUP); return; }
                if (down && !needShift && shiftHeld && char.IsLetter(c)) { UnicodeKey(c, true); return; }
                if (!down && needShift && !shiftHeld) { Key(v, 0, KEYUP); return; }
                Key(v, 0, down ? 0 : KEYUP);
                return;
            }
            UnicodeKey(c, down);
        }
    }
    static void UnicodeKey(char c, bool down) { Key(0, c, UNICODE | (down ? 0 : KEYUP)); }
}
'@
[AeroInput]::Init()
[Console]::Out.WriteLine('ready')
while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break }
    try {
        $m = $line | ConvertFrom-Json
        $a = $m.action
        if ($m.type -eq 'mouse') {
            switch ($a.type) {
                'move'          { [AeroInput]::MoveAbs([double]$a.x, [double]$a.y) }
                'move-relative' { [AeroInput]::MoveRel([int]$a.dx, [int]$a.dy) }
                'down'          { if ($null -ne $a.x) { [AeroInput]::MoveAbs([double]$a.x, [double]$a.y) }; [AeroInput]::Button([string]$a.button, $true) }
                'up'            { if ($null -ne $a.x) { [AeroInput]::MoveAbs([double]$a.x, [double]$a.y) }; [AeroInput]::Button([string]$a.button, $false) }
                'click'         { [AeroInput]::Button([string]$a.button, $true); [AeroInput]::Button([string]$a.button, $false) }
                'wheel'         { [AeroInput]::Wheel(-[int]$a.dy) }
            }
        } elseif ($m.type -eq 'keyboard') {
            [AeroInput]::KeyEvent([string]$a.key, ($a.type -eq 'down'))
        }
    } catch {
        [Console]::Error.WriteLine("input error: $($_.Exception.Message)")
    }
}
