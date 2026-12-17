// GadgetShot.cs - draws the recording gadget of Recorder.cs into a PNG with Mono (development machine only).
// Used to look at the layout and for the manual (docs/spec-claude-edition-mcp.md 11.3).
//   mono gadgetshot.exe <out.png> <mode: ready|recording|paused> <count> [warn]
using System;
using System.Drawing;
using System.Drawing.Imaging;

public static class GadgetShotMain
{
    public static int Main(string[] args)
    {
        ClmRecorder.Out.Silent = true;
        ClmRecorder.Gadget g = new ClmRecorder.Gadget(args.Length > 4 ? double.Parse(args[4]) : 1.0);
        string[] kv = {
            "mode_ready", "\u9332\u753b\u6e96\u5099", "mode_recording", "\u9332\u753b\u4e2d", "mode_paused", "\u9332\u753b\u505c\u6b62\u4e2d",
            "toggle_ready", "\u25cf \u9332\u753b\u958b\u59cb", "toggle_recording", "\u25a0 \u9332\u753b\u505c\u6b62", "toggle_paused", "\u25cf \u9332\u753b\u518d\u958b",
            "countUnit", "\u679a", "marker", "\u30af\u30ea\u30c3\u30af\u4f4d\u7f6e\u3092\u8d64\u3067\u5f37\u8abf\u3059\u308b",
            "drag", "\u30c9\u30e9\u30c3\u30b0\u3092\u8a18\u9332\u3059\u308b", "snap", "1\u679a\u64ae\u5f71", "snapKey", "F9",
            "finish", "\u53d6\u308a\u8fbc\u307f\u3078\u9032\u3080 \u2192" };
        for (int i = 0; i < kv.Length; i += 2) g.L[kv[i]] = kv[i + 1];
        g.SessionName = "\u7d4c\u8cbb\u7cbe\u7b97\u306e\u624b\u9806";
        g.Mode = args[1];
        g.Count = int.Parse(args[2]);
        g.ElapsedMs = 83000;
        for (int i = 0; i < Math.Min(g.Count, 6); i++)
        {
            Bitmap b = new Bitmap(g.CellSize.Width, g.CellSize.Height);
            using (Graphics gr = Graphics.FromImage(b))
            {
                gr.Clear(Color.FromArgb(240, 242, 245));
                gr.FillRectangle(new SolidBrush(Color.FromArgb(37, 99, 235)), 0, 0, b.Width, b.Height / 6);
                gr.DrawRectangle(new Pen(Color.FromArgb(239, 68, 68), 2), b.Width / 3, b.Height / 2, b.Width / 3, b.Height / 5);
            }
            g.AddPreview(b);
        }
        if (args.Length > 3 && args[3].Length > 0) g.SetWarn(args[3]);
        g.CreateControl();
        Bitmap shot = new Bitmap(g.Width, g.Height);
        g.DrawToBitmap(shot, new Rectangle(0, 0, g.Width, g.Height));
        shot.Save(args[0], ImageFormat.Png);
        return 0;
    }
}
