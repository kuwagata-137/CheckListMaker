// UiaStub.cs - the part of UIAutomationClient / UIAutomationTypes that Recorder.cs uses.
// Only for compiling Recorder.cs with Mono on the development machine (Mono has no UI Automation).
// The member names and types follow the .NET Framework assemblies.
namespace System.Windows.Automation
{
    public class ControlType
    {
        public int Id { get { return 0; } }
        public string ProgrammaticName { get { return ""; } }
    }

    public sealed class AutomationElement
    {
        public struct AutomationElementInformation
        {
            public string Name { get { return ""; } }
            public ControlType ControlType { get { return null; } }
            public string LocalizedControlType { get { return ""; } }
            public string ClassName { get { return ""; } }
            public string FrameworkId { get { return ""; } }
            public System.Windows.Rect BoundingRectangle { get { return System.Windows.Rect.Empty; } }
        }
        public AutomationElementInformation Current { get { return new AutomationElementInformation(); } }
        public static AutomationElement FromPoint(System.Windows.Point pt) { throw new NotSupportedException(); }
        public static AutomationElement FocusedElement { get { throw new NotSupportedException(); } }
    }
}
