// Entry point for running ClmRecorder.Program.SelfTest with Mono (development machine only).
public static class SelfTestMain
{
    public static int Main(string[] args) { return ClmRecorder.Program.SelfTest(args[0]); }
}
