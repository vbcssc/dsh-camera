Add-Type -TypeDefinition @'

using System;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;

public static class CamCtl
{
    [DllImport("ole32.dll")]
    static extern int CoCreateInstance(ref Guid clsid, IntPtr outer, int clsctx, ref Guid iid, out IntPtr ppv);

    static Guid CLSID_SystemDeviceEnum = new Guid("62BE5D10-60EB-11d0-BD3B-00A0C911CE86");
    static Guid CLSID_VideoInputDeviceCategory = new Guid("860BB310-5D01-11d0-BD3B-00A0C911CE86");
    static Guid IID_IBaseFilter = new Guid("56a86895-0ad4-11ce-b03a-0020af0ba770");
    static Guid IID_IAMCameraControl = new Guid("C6E13370-30AC-11d0-A18C-00A0C9118956");
    static Guid IID_IAMVideoProcAmp = new Guid("C6E13360-30AC-11d0-A18C-00A0C9118956");
    static Guid IID_IPropertyBag = new Guid("55272A00-42CB-11CE-8135-00AA004BB851");

    [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("29840822-5B84-11D0-BD3B-00A0C911CE86")]
    interface ICreateDevEnum { void CreateClassEnumerator(ref Guid clsid, out IEnumMoniker ppEnumMoniker, int flags); }

    [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("55272A00-42CB-11CE-8135-00AA004BB851")]
    interface IPropertyBag
    {
        void Read([MarshalAs(UnmanagedType.LPWStr)] string propName, [MarshalAs(UnmanagedType.Struct)] out object value, IntPtr errorLog);
        void Write([MarshalAs(UnmanagedType.LPWStr)] string propName, ref object value);
    }

    [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("C6E13370-30AC-11d0-A18C-00A0C9118956")]
    interface IAMCameraControl
    {
        int GetRange(int prop, out int min, out int max, out int step, out int def, out int caps);
        int Get(int prop, out int value, out int flags);
        int Set(int prop, int value, int flags);
    }

    [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("C6E13360-30AC-11d0-A18C-00A0C9118956")]
    interface IAMVideoProcAmp
    {
        int GetRange(int prop, out int min, out int max, out int step, out int def, out int caps);
        int Get(int prop, out int value, out int flags);
        int Set(int prop, int value, int flags);
    }

    static IEnumMoniker Fresh()
    {
        Guid clsid = CLSID_SystemDeviceEnum;
        Guid iid = typeof(ICreateDevEnum).GUID;
        IntPtr p;
        int hr = CoCreateInstance(ref clsid, IntPtr.Zero, 1, ref iid, out p);
        if (hr != 0) throw new Exception("CoCreateInstance failed 0x" + hr.ToString("X"));
        var devEnum = (ICreateDevEnum)Marshal.GetObjectForIUnknown(p);
        IEnumMoniker monikers;
        Guid cat = CLSID_VideoInputDeviceCategory;
        devEnum.CreateClassEnumerator(ref cat, out monikers, 0);
        return monikers;
    }

    static string NameOf(IMoniker moniker)
    {
        object bagObj;
        Guid iid = IID_IPropertyBag;
        try { moniker.BindToStorage(null, null, ref iid, out bagObj); } catch { return null; }
        var bag = (IPropertyBag)bagObj;
        object value;
        try { bag.Read("FriendlyName", out value, IntPtr.Zero); } catch { return null; }
        return value as string;
    }

    public static string[] Devices()
    {
        var list = new System.Collections.Generic.List<string>();
        var monikers = Fresh();
        if (monikers == null) return list.ToArray();
        while (true)
        {
            IMoniker[] one = new IMoniker[1];
            if (monikers.Next(1, one, IntPtr.Zero) != 0) break;
            string n = NameOf(one[0]);
            if (n != null) list.Add(n);
        }
        return list.ToArray();
    }

    static object Bind(string friendlyName, Guid iid)
    {
        var monikers = Fresh();
        if (monikers == null) return null;
        while (true)
        {
            IMoniker[] one = new IMoniker[1];
            if (monikers.Next(1, one, IntPtr.Zero) != 0) break;
            string n = NameOf(one[0]);
            if (n == null || !string.Equals(n, friendlyName, StringComparison.OrdinalIgnoreCase)) continue;
            object filterObj;
            Guid iidBase = IID_IBaseFilter;
            try { one[0].BindToObject(null, null, ref iidBase, out filterObj); }
            catch (Exception e) { throw new Exception("BindToObject: " + e.Message); }
            IntPtr unk;
            try { unk = Marshal.GetIUnknownForObject(filterObj); }
            catch (Exception e) { throw new Exception("GetIUnknown: " + e.Message); }
            Guid want = iid;
            IntPtr target;
            int qhr = Marshal.QueryInterface(unk, ref want, out target);
            if (qhr != 0) throw new Exception("QueryInterface 0x" + qhr.ToString("X"));
            return Marshal.GetObjectForIUnknown(target);
        }
        return null;
    }

    static readonly string[] CamNames = { "", "Pan", "Tilt", "Roll", "Zoom", "Exposure", "Iris", "Focus" };
    static readonly string[] AmpNames = { "", "Brightness", "Contrast", "Hue", "Saturation", "Sharpness", "Gamma", "ColorEnable", "WhiteBalance", "BacklightCompensation", "Gain" };

    public static string Probe(string name)
    {
        var lines = new System.Collections.Generic.List<string>();
        object cc = Bind(name, IID_IAMCameraControl);
        if (cc == null) lines.Add("CameraControl: iface unavailable");
        else
        {
            var c = (IAMCameraControl)cc;
            for (int prop = 1; prop <= 7; prop++)
            {
                int min, max, step, def, caps, value, flags;
                if (c.GetRange(prop, out min, out max, out step, out def, out caps) != 0) continue;
                c.Get(prop, out value, out flags);
                lines.Add(string.Format("CameraControl.{0}: min={1} max={2} step={3} def={4} caps=0x{5:X} cur={6} flags={7}", CamNames[prop], min, max, step, def, caps, value, flags));
            }
        }
        object vp = Bind(name, IID_IAMVideoProcAmp);
        if (vp == null) lines.Add("VideoProcAmp: iface unavailable");
        else
        {
            var v = (IAMVideoProcAmp)vp;
            for (int prop = 1; prop <= 10; prop++)
            {
                int min, max, step, def, caps, value, flags;
                if (v.GetRange(prop, out min, out max, out step, out def, out caps) != 0) continue;
                v.Get(prop, out value, out flags);
                lines.Add(string.Format("VideoProcAmp.{0}: min={1} max={2} step={3} def={4} caps=0x{5:X} cur={6} flags={7}", AmpNames[prop], min, max, step, def, caps, value, flags));
            }
        }
        return string.Join(Environment.NewLine, lines);
    }
}

'@
foreach ($d in [CamCtl]::Devices()) {
  Write-Output ('=== ' + $d)
  try { Write-Output ([CamCtl]::Probe($d)) } catch { Write-Output ('probe failed: ' + $_.Exception.Message) }
}
