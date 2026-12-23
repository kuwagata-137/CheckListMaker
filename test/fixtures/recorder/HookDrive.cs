// Runs the hook thread of Recorder.cs against HookFake.c and says who holds the keyboard at each moment.
using System;
using System.Reflection;
using System.Threading;
using System.Runtime.InteropServices;

public static class HookDrive
{
    [DllImport("fake")] static extern long press(int vk);
    [DllImport("fake")] static extern int PostThreadMessage(uint t, int m, IntPtr a, IntPtr b);
    static readonly Type P = typeof(ClmRecorder.Program);
    const BindingFlags F = BindingFlags.NonPublic | BindingFlags.Static;
    static void Call(string n, params object[] a) { P.GetMethod(n, F).Invoke(null, a); Thread.Sleep(200); }
    static void Say(string s) { Console.WriteLine("# " + s + " A=" + press(0x41) + " F9=" + press(0x78)); Console.Out.Flush(); Thread.Sleep(100); }
    static void HotKey() { PostThreadMessage(7, 0x312, IntPtr.Zero, IntPtr.Zero); Thread.Sleep(200); }

    public static void Main()
    {
        P.GetField("ownPids", F).SetValue(null, new System.Collections.Generic.HashSet<uint>());
        foreach (string n in new[] { "HookLoop", "InputLoop" })
        {
            string m = n;
            Thread t = new Thread(delegate() { P.GetMethod(m, F).Invoke(null, null); });
            t.IsBackground = true;
            t.Start();
        }
        Thread.Sleep(300);
        Say("open"); HotKey();
        Call("SetRecording", true); Say("recording"); HotKey();
        Call("CheckSilence", Environment.TickCount + 170000); Say("quiet170");
        Call("CheckSilence", Environment.TickCount + 190000); Say("quiet190");
        Call("Heard"); Say("heard");
        Call("SetRecording", false); Say("paused");
        Call("SetRecording", true); Call("StopInput"); Say("gone");
    }
}
