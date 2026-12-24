// Entry point for running ClmRecorder.Program.SelfTest with Mono (development machine only).
//   selftest.exe <dir>  the self test (prints SELFTEST OK)
//   selftest.exe keys   the classification of every key, compared with keys.js by the Node test
//   selftest.exe clean <dir> <name> <file>   deletes the saved results that will not be used again
//   selftest.exe plan   reads "t1 tk hasBase lag gaveUp te now" lines, prints "kind at" (InputTiming.Plan)
using System;

public static class SelfTestMain
{
    public static int Main(string[] args)
    {
        if (args[0] == "keys")
        {
            bool[] no = { false, true };
            for (uint scan = 0; scan < 0x80; scan++)
                foreach (bool ext in no)
                    for (int m = 0; m < 4; m++)
                    {
                        uint vk = scan == 0 ? 0u : 0xffu;
                        Console.WriteLine(scan + " " + (ext ? 1 : 0) + " " + vk + " " + m + " " +
                            ClmRecorder.Keys.Classify(ClmRecorder.Keys.FromScan(scan, ext, vk), m == 1, m == 2, m == 3));
                    }
            for (uint vk = 0; vk < 0x100; vk++)
                Console.WriteLine("0 0 " + vk + " 0 " + ClmRecorder.Keys.Classify(ClmRecorder.Keys.FromScan(0, false, vk), false, false, false));
            return 0;
        }
        if (args[0] == "plan")
        {
            string line;
            while ((line = Console.ReadLine()) != null)
            {
                string[] p = line.Split(' ');
                if (p.Length < 7) continue;
                ClmRecorder.Burst b = ClmRecorder.InputTiming.NewBurst(unchecked((int)uint.Parse(p[0])));
                b.Tk = unchecked((int)uint.Parse(p[1]));
                b.HasBase = p[2] == "1";
                b.Lag = int.Parse(p[3]);
                b.GaveUp = p[4] == "1";
                int at;
                int kind = ClmRecorder.InputTiming.Plan(b, unchecked((int)uint.Parse(p[5])), unchecked((int)uint.Parse(p[6])), out at);
                Console.WriteLine(kind + " " + unchecked((uint)at));
            }
            return 0;
        }
        if (args[0] == "clean")
        {
            ClmRecorder.Program.CleanSaved(args[1], args[2], args[3]);
            return 0;
        }
        return ClmRecorder.Program.SelfTest(args[0]);
    }
}
