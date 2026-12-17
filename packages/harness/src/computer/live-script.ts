/**
 * 内联 live.ps1：常驻的 Windows 实时桌面工作进程。
 *
 * 由宿主持久化启动一次（PowerShell 只负责编译并运行内联 C#），之后在同一进程内：
 * - 后台线程优先用 DXGI Desktop Duplication（GPU 帧，毫秒级）抓取主显示器桌面；
 *   不可用时回退 GDI 截屏。图像缩放/色彩转换用 Parallel.For 并行完成；
 *   H.264 由 Media Foundation 编码器（每帧 DRAIN，低缓冲延迟）输出，失败回退 JPEG；
 * - 主线程从 stdin 逐行读取输入指令（move/down/up/wheel/keydown/keyup/text/config），
 *   直接用 SendInput 注入，不再为每个鼠标/键盘事件启动一次 PowerShell。
 *
 * stdout 二进制帧格式（与 Node 侧 parser、远端 Python helper 保持一致）：
 *   "HLFR" | uint32LE(headerLen) | header JSON(UTF-8) | uint32LE(dataLen) | data bytes
 * header：{ seq, width, height, virtualOffset:[x,y], scale, cursor:[x,y], capturedAt,
 *          mime?, codec?, keyframe?, description? }
 */
export const LIVE_PS1 = String.raw`# HL Agents / live.ps1 — persistent real-time desktop capture + input worker.
param([string]$Config = "")
$ErrorActionPreference = "Stop"
try {
  Add-Type -AssemblyName System.Windows.Forms, System.Drawing -ErrorAction Stop
} catch {
  [Console]::Error.WriteLine("live: cannot load System.Windows.Forms/System.Drawing: " + $_.Exception.Message)
  exit 2
}

$source = @'
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

// ---------------------------------------------------------------------------
// DXGI Desktop Duplication + D3D11 最小互操作
// ---------------------------------------------------------------------------
[StructLayout(LayoutKind.Sequential)] public struct HLRect { public int Left; public int Top; public int Right; public int Bottom; }

[StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
public struct HlOutputDesc {
  [MarshalAs(UnmanagedType.ByValTStr, SizeConst=32)] public string DeviceName;
  public HLRect DesktopCoordinates;
  public int AttachedToDesktop;
  public int Rotation;
  public IntPtr Monitor;
}

[StructLayout(LayoutKind.Sequential)]
public struct HlDuplFrameInfo {
  public long LastPresentTime;
  public long LastMouseUpdateTime;
  public uint AccumulatedFrames;
  public int RectsCoalesced;
  public int ProtectedContentMaskedOut;
  public int PointerX;
  public int PointerY;
  public uint TotalMetadataBufferSize;
  public uint PointerShapeBufferSize;
}

[ComImport, Guid("770aae78-f26f-4dba-a829-253c83d1b387"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface HlIDXGIFactory1 {
  [PreserveSig] int SetPrivateData(ref Guid name, uint dataSize, IntPtr data);
  [PreserveSig] int SetPrivateDataInterface(ref Guid name, IntPtr pUnknown);
  [PreserveSig] int GetPrivateData(ref Guid name, IntPtr pDataSize, IntPtr pData);
  [PreserveSig] int GetParent(ref Guid riid, out IntPtr ppParent);
  [PreserveSig] int EnumAdapters(uint adapter, out IntPtr ppAdapter);
  [PreserveSig] int MakeWindowAssociation(IntPtr hwnd, uint flags);
  [PreserveSig] int GetWindowAssociation(out IntPtr hwnd);
  [PreserveSig] int CreateSwapChain(IntPtr pDevice, IntPtr pDesc, out IntPtr ppSwapChain);
  [PreserveSig] int CreateSoftwareAdapter(IntPtr hModule, out IntPtr ppAdapter);
  [PreserveSig] int EnumAdapters1(uint adapter, out HlIDXGIAdapter1 ppAdapter);
  [PreserveSig] int IsCurrent();
}

[ComImport, Guid("29038f61-3839-4626-91fd-086879011a05"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface HlIDXGIAdapter1 {
  [PreserveSig] int SetPrivateData(ref Guid name, uint dataSize, IntPtr data);
  [PreserveSig] int SetPrivateDataInterface(ref Guid name, IntPtr pUnknown);
  [PreserveSig] int GetPrivateData(ref Guid name, IntPtr pDataSize, IntPtr pData);
  [PreserveSig] int GetParent(ref Guid riid, out IntPtr ppParent);
  [PreserveSig] int EnumOutputs(uint output, out HlIDXGIOutput ppOutput);
  [PreserveSig] int GetDesc(IntPtr pDesc);
  [PreserveSig] int CheckInterfaceSupport(ref Guid interfaceName, out long umdVersion);
  [PreserveSig] int GetDesc1(IntPtr pDesc);
}

[ComImport, Guid("ae02eedb-c735-4690-8d52-5a8dc20213aa"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface HlIDXGIOutput {
  [PreserveSig] int SetPrivateData(ref Guid name, uint dataSize, IntPtr data);
  [PreserveSig] int SetPrivateDataInterface(ref Guid name, IntPtr pUnknown);
  [PreserveSig] int GetPrivateData(ref Guid name, IntPtr pDataSize, IntPtr pData);
  [PreserveSig] int GetParent(ref Guid riid, out IntPtr ppParent);
  [PreserveSig] int GetDesc(out HlOutputDesc pDesc);
  [PreserveSig] int GetDisplayModeList(uint fmt, uint flags, ref uint num, IntPtr desc);
  [PreserveSig] int FindClosestMatchingMode(IntPtr modeToMatch, IntPtr closestMatch, IntPtr device);
  [PreserveSig] int WaitForVBlank();
  [PreserveSig] int TakeOwnership(IntPtr device, int exclusive);
  [PreserveSig] int ReleaseOwnership();
  [PreserveSig] int GetGammaControlCapabilities(IntPtr caps);
  [PreserveSig] int SetGammaControl(IntPtr control);
  [PreserveSig] int GetGammaControl(IntPtr control);
  [PreserveSig] int SetDisplaySurface(IntPtr surface);
  [PreserveSig] int GetDisplaySurfaceData(IntPtr surface);
  [PreserveSig] int GetFrameStatistics(IntPtr stats);
}

[ComImport, Guid("00cddea8-939b-4b83-a340-a685226666cc"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface HlIDXGIOutput1 {
  [PreserveSig] int SetPrivateData(ref Guid name, uint dataSize, IntPtr data);
  [PreserveSig] int SetPrivateDataInterface(ref Guid name, IntPtr pUnknown);
  [PreserveSig] int GetPrivateData(ref Guid name, IntPtr pDataSize, IntPtr pData);
  [PreserveSig] int GetParent(ref Guid riid, out IntPtr ppParent);
  [PreserveSig] int GetDesc(out HlOutputDesc pDesc);
  [PreserveSig] int GetDisplayModeList(uint fmt, uint flags, ref uint num, IntPtr desc);
  [PreserveSig] int FindClosestMatchingMode(IntPtr modeToMatch, IntPtr closestMatch, IntPtr device);
  [PreserveSig] int WaitForVBlank();
  [PreserveSig] int TakeOwnership(IntPtr device, int exclusive);
  [PreserveSig] int ReleaseOwnership();
  [PreserveSig] int GetGammaControlCapabilities(IntPtr caps);
  [PreserveSig] int SetGammaControl(IntPtr control);
  [PreserveSig] int GetGammaControl(IntPtr control);
  [PreserveSig] int SetDisplaySurface(IntPtr surface);
  [PreserveSig] int GetDisplaySurfaceData(IntPtr surface);
  [PreserveSig] int GetFrameStatistics(IntPtr stats);
  [PreserveSig] int GetDisplayModeList1(uint fmt, uint flags, ref uint num, IntPtr desc);
  [PreserveSig] int FindClosestMatchingMode1(IntPtr modeToMatch, IntPtr closestMatch, IntPtr device);
  [PreserveSig] int GetDisplaySurfaceData1(IntPtr resource);
  [PreserveSig] int DuplicateOutput(IntPtr pDevice, out HlIDXGIOutputDuplication ppOutputDuplication);
}

[ComImport, Guid("191cfac3-a341-470d-b26e-a864f428319c"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface HlIDXGIOutputDuplication {
  [PreserveSig] int SetPrivateData(ref Guid name, uint dataSize, IntPtr data);
  [PreserveSig] int SetPrivateDataInterface(ref Guid name, IntPtr pUnknown);
  [PreserveSig] int GetPrivateData(ref Guid name, IntPtr pDataSize, IntPtr pData);
  [PreserveSig] int GetParent(ref Guid riid, out IntPtr ppParent);
  [PreserveSig] void GetDesc(IntPtr pDesc);
  [PreserveSig] int AcquireNextFrame(uint timeoutMs, out HlDuplFrameInfo frameInfo, out IntPtr ppDesktopResource);
  [PreserveSig] int GetFrameDirtyRects(uint dirtyRectsBufferSize, IntPtr dirtyRectsBuffer, IntPtr pDirtyRectsBufferSizeRequired);
  [PreserveSig] int GetFrameMoveRects(uint moveRectsBufferSize, IntPtr moveRectsBuffer, IntPtr pMoveRectsBufferSizeRequired);
  [PreserveSig] int GetFramePointerShape(uint shapeBufferSize, IntPtr shapeBuffer, IntPtr shapeBufferSizeRequired, IntPtr pPointerInfo);
  [PreserveSig] int MapDesktopSurface(IntPtr pLockedRect);
  [PreserveSig] int UnMapDesktopSurface();
  [PreserveSig] int ReleaseFrame();
}

[StructLayout(LayoutKind.Sequential)]
public struct HlD3d11Tex2dDesc {
  public uint Width; public uint Height; public uint MipLevels; public uint ArraySize;
  public uint Format; public uint SampleCount; public uint SampleQuality;
  public uint Usage; public uint BindFlags; public uint CPUAccessFlags; public uint MiscFlags;
}

[StructLayout(LayoutKind.Sequential)]
public struct HlD3d11Mapped { public IntPtr pData; public uint RowPitch; public uint DepthPitch; }

[ComImport, Guid("db6f6ddb-ac77-4e88-8253-819df9bbf140"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface HlID3D11Device {
  [PreserveSig] int CreateBuffer(IntPtr pDesc, IntPtr pInitialData, out IntPtr ppBuffer);
  [PreserveSig] int CreateTexture1D(IntPtr pDesc, IntPtr pInitialData, out IntPtr ppTexture1D);
  [PreserveSig] int CreateTexture2D(ref HlD3d11Tex2dDesc pDesc, IntPtr pInitialData, out IntPtr ppTexture2D);
}

public static class HlDxgiNative {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("dxgi.dll")] public static extern int CreateDXGIFactory1(ref Guid riid, out IntPtr ppFactory);
  [DllImport("d3d11.dll")] public static extern int D3D11CreateDevice(IntPtr pAdapter, int DriverType, IntPtr Software, uint Flags, IntPtr pFeatureLevels, uint FeatureLevels, uint SDKVersion, out HlID3D11Device ppDevice, out int pFeatureLevel, out IntPtr ppImmediateContext);

  public delegate int MapDel(IntPtr self, IntPtr resource, uint subresource, int mapType, uint mapFlags, out HlD3d11Mapped mapped);
  public delegate void UnmapDel(IntPtr self, IntPtr resource, uint subresource);
  public delegate void CopyResourceDel(IntPtr self, IntPtr dst, IntPtr src);

  public static Guid G(string s) { return new Guid(s); }
}

public sealed class HlDxgiCapture : IDisposable {
  public int Width;
  public int Height;
  public int Left;
  public int Top;
  public byte[] Buffer;

  private IntPtr adapterUnk = IntPtr.Zero;
  private HlID3D11Device device = null;
  private IntPtr contextRaw = IntPtr.Zero;
  private HlIDXGIOutputDuplication dup = null;
  private IntPtr stagingRaw = IntPtr.Zero;
  private HlDxgiNative.MapDel mapFn;
  private HlDxgiNative.UnmapDel unmapFn;
  private HlDxgiNative.CopyResourceDel copyFn;

  public bool Init() {
    Guid iidFactory = HlDxgiNative.G("770aae78-f26f-4dba-a829-253c83d1b387");
    IntPtr factoryRaw;
    int hr = HlDxgiNative.CreateDXGIFactory1(ref iidFactory, out factoryRaw);
    if (hr != 0) return false;
    HlIDXGIFactory1 factory = (HlIDXGIFactory1)Marshal.GetObjectForIUnknown(factoryRaw);
    Marshal.Release(factoryRaw);
    try {
      HlIDXGIAdapter1 chosenAdapter = null;
      HlIDXGIOutput1 chosenOutput = null;
      HlOutputDesc chosenDesc = new HlOutputDesc();
      for (uint ai = 0; ai < 8; ai++) {
        HlIDXGIAdapter1 adapter;
        if (factory.EnumAdapters1(ai, out adapter) != 0) break;
        for (uint oi = 0; oi < 8; oi++) {
          HlIDXGIOutput outputRaw;
          if (adapter.EnumOutputs(oi, out outputRaw) != 0) break;
          HlOutputDesc d;
          if (outputRaw.GetDesc(out d) != 0) continue;
          if (d.AttachedToDesktop != 0 && d.Rotation == 1 && chosenOutput == null) {
            chosenAdapter = adapter;
            chosenOutput = outputRaw as HlIDXGIOutput1;
            chosenDesc = d;
          }
        }
      }
      if (chosenOutput == null || chosenAdapter == null) return false;
      Width = chosenDesc.DesktopCoordinates.Right - chosenDesc.DesktopCoordinates.Left;
      Height = chosenDesc.DesktopCoordinates.Bottom - chosenDesc.DesktopCoordinates.Top;
      Left = chosenDesc.DesktopCoordinates.Left;
      Top = chosenDesc.DesktopCoordinates.Top;
      if (Width <= 0 || Height <= 0) return false;
      // 多显示器/虚拟屏与主输出不一致时回退 GDI，避免坐标/覆盖范围不对
      Rectangle vs = System.Windows.Forms.SystemInformation.VirtualScreen;
      if (vs.Left != Left || vs.Top != Top || vs.Width != Width || vs.Height != Height) return false;
      adapterUnk = Marshal.GetIUnknownForObject(chosenAdapter);
      int level;
      hr = HlDxgiNative.D3D11CreateDevice(adapterUnk, 0, IntPtr.Zero, 0, IntPtr.Zero, 0, 7, out device, out level, out contextRaw);
      if (hr != 0 || device == null || contextRaw == IntPtr.Zero) return false;
      IntPtr deviceUnk = Marshal.GetIUnknownForObject(device);
      hr = chosenOutput.DuplicateOutput(deviceUnk, out dup);
      Marshal.Release(deviceUnk);
      if (hr != 0 || dup == null) return false;
      HlD3d11Tex2dDesc td = new HlD3d11Tex2dDesc();
      td.Width = (uint)Width; td.Height = (uint)Height; td.MipLevels = 1; td.ArraySize = 1;
      td.Format = 87; // DXGI_FORMAT_B8G8R8A8_UNORM
      td.SampleCount = 1; td.SampleQuality = 0;
      td.Usage = 3; // STAGING
      td.BindFlags = 0; td.CPUAccessFlags = 0x20000; td.MiscFlags = 0;
      hr = device.CreateTexture2D(ref td, IntPtr.Zero, out stagingRaw);
      if (hr != 0 || stagingRaw == IntPtr.Zero) return false;
      IntPtr ctxVtbl = Marshal.ReadIntPtr(contextRaw);
      mapFn = (HlDxgiNative.MapDel)Marshal.GetDelegateForFunctionPointer(Marshal.ReadIntPtr(ctxVtbl, 14 * IntPtr.Size), typeof(HlDxgiNative.MapDel));
      unmapFn = (HlDxgiNative.UnmapDel)Marshal.GetDelegateForFunctionPointer(Marshal.ReadIntPtr(ctxVtbl, 15 * IntPtr.Size), typeof(HlDxgiNative.UnmapDel));
      copyFn = (HlDxgiNative.CopyResourceDel)Marshal.GetDelegateForFunctionPointer(Marshal.ReadIntPtr(ctxVtbl, 47 * IntPtr.Size), typeof(HlDxgiNative.CopyResourceDel));
      Buffer = new byte[Width * Height * 4];
      return true;
    } catch {
      return false;
    }
  }

  public bool Acquire(int timeoutMs) {
    HlDuplFrameInfo fi;
    IntPtr res;
    int hr = dup.AcquireNextFrame((uint)Math.Max(1, timeoutMs), out fi, out res);
    if (hr == unchecked((int)0x887A0027)) return false; // WAIT_TIMEOUT
    if (hr != 0) throw new Exception("AcquireNextFrame hr=0x" + hr.ToString("X8"));
    IntPtr tex = IntPtr.Zero;
    try {
      Guid iidTex = HlDxgiNative.G("6f15aaf2-d208-4e89-9ab4-489535d34f9c");
      hr = Marshal.QueryInterface(res, ref iidTex, out tex);
      if (hr != 0 || tex == IntPtr.Zero) throw new Exception("QI texture hr=0x" + hr.ToString("X8"));
      copyFn(contextRaw, stagingRaw, tex);
      HlD3d11Mapped mapped;
      int mhr = mapFn(contextRaw, stagingRaw, 0, 1, 0, out mapped);
      if (mhr != 0) throw new Exception("Map hr=0x" + mhr.ToString("X8"));
      try {
        int rowBytes = Width * 4;
        for (int y = 0; y < Height; y++) {
          Marshal.Copy(IntPtr.Add(mapped.pData, (int)(y * mapped.RowPitch)), Buffer, y * rowBytes, rowBytes);
        }
      } finally {
        unmapFn(contextRaw, stagingRaw, 0);
      }
    } finally {
      if (tex != IntPtr.Zero) Marshal.Release(tex);
      if (res != IntPtr.Zero) Marshal.Release(res);
      try { dup.ReleaseFrame(); } catch { }
    }
    return true;
  }

  public void Dispose() {
    if (stagingRaw != IntPtr.Zero) { try { Marshal.Release(stagingRaw); } catch { } stagingRaw = IntPtr.Zero; }
    if (dup != null) { try { Marshal.ReleaseComObject(dup); } catch { } dup = null; }
    if (contextRaw != IntPtr.Zero) { try { Marshal.Release(contextRaw); } catch { } contextRaw = IntPtr.Zero; }
    if (device != null) { try { Marshal.ReleaseComObject(device); } catch { } device = null; }
    if (adapterUnk != IntPtr.Zero) { try { Marshal.Release(adapterUnk); } catch { } adapterUnk = IntPtr.Zero; }
  }
}

// ---------------------------------------------------------------------------
// Media Foundation H.264 编码器最小互操作
// ---------------------------------------------------------------------------
[ComImport, Guid("2CD2D921-C447-44A7-A13C-4ADABFC247E3"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface HlIMFAttributes {
  [PreserveSig] int GetItem(ref Guid guidKey, IntPtr pValue);
  [PreserveSig] int GetItemType(ref Guid guidKey, out uint pType);
  [PreserveSig] int CompareItem(ref Guid guidKey, IntPtr value, out int pbResult);
  [PreserveSig] int Compare([MarshalAs(UnmanagedType.Interface)] HlIMFAttributes pTheirs, uint matchType, out int pbResult);
  [PreserveSig] int GetUINT32(ref Guid guidKey, out uint punValue);
  [PreserveSig] int GetUINT64(ref Guid guidKey, out ulong punValue);
  [PreserveSig] int GetDouble(ref Guid guidKey, out double pfValue);
  [PreserveSig] int GetGUID(ref Guid guidKey, out Guid pguidValue);
  [PreserveSig] int GetStringLength(ref Guid guidKey, out uint pcchLength);
  [PreserveSig] int GetString(ref Guid guidKey, IntPtr pwszValue, uint cchBufSize, out uint pcchLength);
  [PreserveSig] int GetAllocatedString(ref Guid guidKey, out IntPtr ppwszValue, out uint pcchLength);
  [PreserveSig] int GetBlobSize(ref Guid guidKey, out uint pcbBlobSize);
  [PreserveSig] int GetBlob(ref Guid guidKey, IntPtr pBuf, uint cbBufSize, out uint pcbBlobSize);
  [PreserveSig] int GetAllocatedBlob(ref Guid guidKey, out IntPtr ppBuf, out uint pcbSize);
  [PreserveSig] int GetUnknown(ref Guid guidKey, ref Guid riid, out IntPtr ppv);
  [PreserveSig] int SetItem(ref Guid guidKey, IntPtr value);
  [PreserveSig] int DeleteItem(ref Guid guidKey);
  [PreserveSig] int DeleteAllItems();
  [PreserveSig] int SetUINT32(ref Guid guidKey, uint unValue);
  [PreserveSig] int SetUINT64(ref Guid guidKey, ulong unValue);
  [PreserveSig] int SetDouble(ref Guid guidKey, double fValue);
  [PreserveSig] int SetGUID(ref Guid guidKey, ref Guid guidValue);
  [PreserveSig] int SetString(ref Guid guidKey, [MarshalAs(UnmanagedType.LPWStr)] string wszValue);
  [PreserveSig] int SetBlob(ref Guid guidKey, byte[] pBuf, uint cbBufSize);
  [PreserveSig] int SetUnknown(ref Guid guidKey, [MarshalAs(UnmanagedType.IUnknown)] object pUnknown);
  [PreserveSig] int LockStore();
  [PreserveSig] int UnlockStore();
  [PreserveSig] int GetCount(out uint pcItems);
  [PreserveSig] int GetItemByIndex(uint unIndex, out Guid pguidKey, IntPtr pValue);
  [PreserveSig] int CopyAllItems([MarshalAs(UnmanagedType.Interface)] HlIMFAttributes pDest);
}

[ComImport, Guid("44AE0FA8-EA31-4109-8D2E-4CAE4997C555"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface HlIMFMediaType {
  [PreserveSig] int GetItem(ref Guid guidKey, IntPtr pValue);
  [PreserveSig] int GetItemType(ref Guid guidKey, out uint pType);
  [PreserveSig] int CompareItem(ref Guid guidKey, IntPtr value, out int pbResult);
  [PreserveSig] int Compare([MarshalAs(UnmanagedType.Interface)] HlIMFAttributes pTheirs, uint matchType, out int pbResult);
  [PreserveSig] int GetUINT32(ref Guid guidKey, out uint punValue);
  [PreserveSig] int GetUINT64(ref Guid guidKey, out ulong punValue);
  [PreserveSig] int GetDouble(ref Guid guidKey, out double pfValue);
  [PreserveSig] int GetGUID(ref Guid guidKey, out Guid pguidValue);
  [PreserveSig] int GetStringLength(ref Guid guidKey, out uint pcchLength);
  [PreserveSig] int GetString(ref Guid guidKey, IntPtr pwszValue, uint cchBufSize, out uint pcchLength);
  [PreserveSig] int GetAllocatedString(ref Guid guidKey, out IntPtr ppwszValue, out uint pcchLength);
  [PreserveSig] int GetBlobSize(ref Guid guidKey, out uint pcbBlobSize);
  [PreserveSig] int GetBlob(ref Guid guidKey, IntPtr pBuf, uint cbBufSize, out uint pcbBlobSize);
  [PreserveSig] int GetAllocatedBlob(ref Guid guidKey, out IntPtr ppBuf, out uint pcbSize);
  [PreserveSig] int GetUnknown(ref Guid guidKey, ref Guid riid, out IntPtr ppv);
  [PreserveSig] int SetItem(ref Guid guidKey, IntPtr value);
  [PreserveSig] int DeleteItem(ref Guid guidKey);
  [PreserveSig] int DeleteAllItems();
  [PreserveSig] int SetUINT32(ref Guid guidKey, uint unValue);
  [PreserveSig] int SetUINT64(ref Guid guidKey, ulong unValue);
  [PreserveSig] int SetDouble(ref Guid guidKey, double fValue);
  [PreserveSig] int SetGUID(ref Guid guidKey, ref Guid guidValue);
  [PreserveSig] int SetString(ref Guid guidKey, [MarshalAs(UnmanagedType.LPWStr)] string wszValue);
  [PreserveSig] int SetBlob(ref Guid guidKey, byte[] pBuf, uint cbBufSize);
  [PreserveSig] int SetUnknown(ref Guid guidKey, [MarshalAs(UnmanagedType.IUnknown)] object pUnknown);
  [PreserveSig] int LockStore();
  [PreserveSig] int UnlockStore();
  [PreserveSig] int GetCount(out uint pcItems);
  [PreserveSig] int GetItemByIndex(uint unIndex, out Guid pguidKey, IntPtr pValue);
  [PreserveSig] int CopyAllItems([MarshalAs(UnmanagedType.Interface)] HlIMFAttributes pDest);
  [PreserveSig] int GetMajorType(out Guid pguidMajorType);
  [PreserveSig] int IsCompressedFormat([MarshalAs(UnmanagedType.Bool)] out bool pfCompressed);
  [PreserveSig] int IsEqual([MarshalAs(UnmanagedType.Interface)] HlIMFMediaType pIMediaType, out uint pdwFlags);
  [PreserveSig] int GetRepresentation(Guid guidRepresentation, out IntPtr ppvRepresentation);
  [PreserveSig] int FreeRepresentation(Guid guidRepresentation, IntPtr pvRepresentation);
}

[ComImport, Guid("045FA593-8799-42B8-BC8D-8968C6453507"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface HlIMFMediaBuffer {
  [PreserveSig] int Lock(out IntPtr ppbBuffer, out uint pcbMaxLength, out uint pcbCurrentLength);
  [PreserveSig] int Unlock();
  [PreserveSig] int GetCurrentLength(out uint pcbCurrentLength);
  [PreserveSig] int SetCurrentLength(uint cbCurrentLength);
  [PreserveSig] int GetMaxLength(out uint pcbMaxLength);
}

[ComImport, Guid("C40A00F2-B93A-4D80-AE8C-5A1C634F58E4"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface HlIMFSample {
  [PreserveSig] int GetItem(ref Guid guidKey, IntPtr pValue);
  [PreserveSig] int GetItemType(ref Guid guidKey, out uint pType);
  [PreserveSig] int CompareItem(ref Guid guidKey, IntPtr value, out int pbResult);
  [PreserveSig] int Compare([MarshalAs(UnmanagedType.Interface)] HlIMFAttributes pTheirs, uint matchType, out int pbResult);
  [PreserveSig] int GetUINT32(ref Guid guidKey, out uint punValue);
  [PreserveSig] int GetUINT64(ref Guid guidKey, out ulong punValue);
  [PreserveSig] int GetDouble(ref Guid guidKey, out double pfValue);
  [PreserveSig] int GetGUID(ref Guid guidKey, out Guid pguidValue);
  [PreserveSig] int GetStringLength(ref Guid guidKey, out uint pcchLength);
  [PreserveSig] int GetString(ref Guid guidKey, IntPtr pwszValue, uint cchBufSize, out uint pcchLength);
  [PreserveSig] int GetAllocatedString(ref Guid guidKey, out IntPtr ppwszValue, out uint pcchLength);
  [PreserveSig] int GetBlobSize(ref Guid guidKey, out uint pcbBlobSize);
  [PreserveSig] int GetBlob(ref Guid guidKey, IntPtr pBuf, uint cbBufSize, out uint pcbBlobSize);
  [PreserveSig] int GetAllocatedBlob(ref Guid guidKey, out IntPtr ppBuf, out uint pcbSize);
  [PreserveSig] int GetUnknown(ref Guid guidKey, ref Guid riid, out IntPtr ppv);
  [PreserveSig] int SetItem(ref Guid guidKey, IntPtr value);
  [PreserveSig] int DeleteItem(ref Guid guidKey);
  [PreserveSig] int DeleteAllItems();
  [PreserveSig] int SetUINT32(ref Guid guidKey, uint unValue);
  [PreserveSig] int SetUINT64(ref Guid guidKey, ulong unValue);
  [PreserveSig] int SetDouble(ref Guid guidKey, double fValue);
  [PreserveSig] int SetGUID(ref Guid guidKey, ref Guid guidValue);
  [PreserveSig] int SetString(ref Guid guidKey, [MarshalAs(UnmanagedType.LPWStr)] string wszValue);
  [PreserveSig] int SetBlob(ref Guid guidKey, byte[] pBuf, uint cbBufSize);
  [PreserveSig] int SetUnknown(ref Guid guidKey, [MarshalAs(UnmanagedType.IUnknown)] object pUnknown);
  [PreserveSig] int LockStore();
  [PreserveSig] int UnlockStore();
  [PreserveSig] int GetCount(out uint pcItems);
  [PreserveSig] int GetItemByIndex(uint unIndex, out Guid pguidKey, IntPtr pValue);
  [PreserveSig] int CopyAllItems([MarshalAs(UnmanagedType.Interface)] HlIMFAttributes pDest);
  [PreserveSig] int GetSampleFlags(out uint pdwSampleFlags);
  [PreserveSig] int SetSampleFlags(uint dwSampleFlags);
  [PreserveSig] int GetSampleTime(out long phnsSampleTime);
  [PreserveSig] int SetSampleTime(long hnsSampleTime);
  [PreserveSig] int GetSampleDuration(out long phnsSampleDuration);
  [PreserveSig] int SetSampleDuration(long hnsSampleDuration);
  [PreserveSig] int GetBufferCount(out uint pdwBufferCount);
  [PreserveSig] int GetBufferByIndex(uint dwIndex, out HlIMFMediaBuffer ppBuffer);
  [PreserveSig] int ConvertToContiguousBuffer(out HlIMFMediaBuffer ppBuffer);
  [PreserveSig] int AddBuffer([MarshalAs(UnmanagedType.Interface)] HlIMFMediaBuffer pBuffer);
  [PreserveSig] int RemoveBufferByIndex(uint dwIndex);
  [PreserveSig] int RemoveAllBuffers();
  [PreserveSig] int GetTotalLength(out uint pcbTotalLength);
  [PreserveSig] int CopyToBuffer([MarshalAs(UnmanagedType.Interface)] HlIMFMediaBuffer pBuffer);
}

[StructLayout(LayoutKind.Sequential)] public struct HlMftOutputDataBuffer {
  public uint dwStreamID;
  [MarshalAs(UnmanagedType.Interface)] public HlIMFSample pSample;
  public uint dwStatus;
  public IntPtr pEvents;
}

[StructLayout(LayoutKind.Sequential)] public struct HlMftOutputStreamInfo {
  public uint dwFlags;
  public uint cbSize;
  public uint cbAlignment;
}

[ComImport, Guid("BF94C121-5B05-4E6F-8000-BA598961414D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface HlIMFTransform {
  [PreserveSig] int GetStreamLimits(out uint pdwInputMinimum, out uint pdwInputMaximum, out uint pdwOutputMinimum, out uint pdwOutputMaximum);
  [PreserveSig] int GetStreamCount(out uint pcInputStreams, out uint pcOutputStreams);
  [PreserveSig] int GetStreamIDs(uint dwInputIDArraySize, [Out] uint[] pdwInputStreamIDs, uint dwOutputIDArraySize, [Out] uint[] pdwOutputStreamIDs);
  [PreserveSig] int GetInputStreamInfo(uint dwInputStreamID, IntPtr pStreamInfo);
  [PreserveSig] int GetOutputStreamInfo(uint dwOutputStreamID, out HlMftOutputStreamInfo pStreamInfo);
  [PreserveSig] int GetAttributes(out HlIMFAttributes pAttributes);
  [PreserveSig] int GetInputStreamAttributes(uint dwInputStreamID, out HlIMFAttributes ppAttributes);
  [PreserveSig] int GetOutputStreamAttributes(uint dwOutputStreamID, out HlIMFAttributes ppAttributes);
  [PreserveSig] int DeleteInputStream(uint dwStreamID);
  [PreserveSig] int AddInputStreams(uint cStreams, ref uint adwStreamIDs);
  [PreserveSig] int GetInputAvailableType(uint dwInputStreamID, uint dwTypeIndex, out HlIMFMediaType ppType);
  [PreserveSig] int GetOutputAvailableType(uint dwOutputStreamID, uint dwTypeIndex, out HlIMFMediaType ppType);
  [PreserveSig] int SetInputType(uint dwInputStreamID, [MarshalAs(UnmanagedType.Interface)] HlIMFMediaType pType, uint dwFlags);
  [PreserveSig] int SetOutputType(uint dwOutputStreamID, [MarshalAs(UnmanagedType.Interface)] HlIMFMediaType pType, uint dwFlags);
  [PreserveSig] int GetInputCurrentType(uint dwInputStreamID, out HlIMFMediaType ppType);
  [PreserveSig] int GetOutputCurrentType(uint dwOutputStreamID, out HlIMFMediaType ppType);
  [PreserveSig] int GetInputStatus(uint dwInputStreamID, out uint pdwFlags);
  [PreserveSig] int GetOutputStatus(out uint pdwFlags);
  [PreserveSig] int SetOutputBounds(long hnsLowerBound, long hnsUpperBound);
  [PreserveSig] int ProcessEvent(uint dwInputStreamID, IntPtr pEvent);
  [PreserveSig] int ProcessMessage(int eMessage, IntPtr ulParam);
  [PreserveSig] int ProcessInput(uint dwInputStreamID, [MarshalAs(UnmanagedType.Interface)] HlIMFSample pSample, uint dwFlags);
  [PreserveSig] int ProcessOutput(uint dwFlags, uint cOutputBufferCount, ref HlMftOutputDataBuffer pOutputSamples, out uint pdwStatus);
}

[ComImport, Guid("901db4c7-31ce-41a2-85dc-8fa0bf41b8da"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface HlICodecAPI {
  [PreserveSig] int IsSupported(ref Guid Api, [MarshalAs(UnmanagedType.Bool)] out bool pSupported);
  [PreserveSig] int IsModifiable(ref Guid Api, [MarshalAs(UnmanagedType.Bool)] out bool pSupported);
  [PreserveSig] int GetParameterRange(ref Guid Api, IntPtr ValueMin, IntPtr ValueMax, IntPtr SteppingDelta);
  [PreserveSig] int GetParameterValues(ref Guid Api, out IntPtr Values, out uint ValuesCount);
  [PreserveSig] int GetDefaultValue(ref Guid Api, [MarshalAs(UnmanagedType.Struct)] out object Value);
  [PreserveSig] int GetValue(ref Guid Api, [MarshalAs(UnmanagedType.Struct)] out object Value);
  [PreserveSig] int SetValue(ref Guid Api, [MarshalAs(UnmanagedType.Struct)] ref object Value);
  [PreserveSig] int RegisterForEvent(ref Guid Api, IntPtr userData);
  [PreserveSig] int UnregisterForEvent(ref Guid Api);
  [PreserveSig] int SetAllDefaults();
  [PreserveSig] int SetValueWithNotify(ref Guid Api, [MarshalAs(UnmanagedType.Struct)] ref object Value, out IntPtr ChangedValues, out uint ChangedValuesCount);
  [PreserveSig] int SetAllDefaultsWithNotify(out IntPtr ChangedValues, out uint ChangedValuesCount);
  [PreserveSig] int GetAllSettings([MarshalAs(UnmanagedType.Interface)] object Stream);
  [PreserveSig] int SetAllSettings([MarshalAs(UnmanagedType.Interface)] object Stream);
  [PreserveSig] int SetAllSettingsWithNotify([MarshalAs(UnmanagedType.Interface)] object Stream, out IntPtr ChangedValues, out uint ChangedValuesCount);
}

public static class HlMfNative {
  [DllImport("mfplat.dll")] public static extern int MFStartup(uint version, uint dwFlags);
  [DllImport("mfplat.dll")] public static extern int MFCreateMediaType(out HlIMFMediaType ppMFType);
  [DllImport("mfplat.dll")] public static extern int MFCreateSample(out HlIMFSample ppIMFSample);
  [DllImport("mfplat.dll")] public static extern int MFCreateMemoryBuffer(uint cbMaxLength, out HlIMFMediaBuffer ppBuffer);
}

public sealed class HlH264Encoder : IDisposable {
  private HlIMFTransform mft;
  private HlIMFMediaBuffer inBuf;
  private HlIMFSample inSample;
  private HlIMFMediaBuffer outBuf;
  private HlIMFSample outSample;
  private int width;
  private int height;
  private int fps;
  private uint outMax;
  private long frameIndex;
  private byte[] sps;
  private byte[] pps;
  private string description;
  private byte[] avccBuf = new byte[64 * 1024];

  public string Description { get { return description; } }

  public HlH264Encoder(int w, int h, int targetFps, int bitrate) {
    width = w; height = h; fps = targetFps;
    HlMfNative.MFStartup(0x00020070, 0);
    object o = Activator.CreateInstance(Type.GetTypeFromCLSID(new Guid("6CA50344-051A-4DED-9779-A43305165E35")));
    mft = (HlIMFTransform)o;
    ulong frameSize = ((ulong)(uint)width << 32) | (uint)height;
    ulong frameRate = ((ulong)(uint)fps << 32) | 1;

    HlIMFMediaType outType;
    Check(HlMfNative.MFCreateMediaType(out outType), "MFCreateMediaType(out)");
    SetGuid(outType, "48EBA18E-F8C9-4687-BF11-0A74C9F96A8F", "73646976-0000-0010-8000-00AA00389B71");
    SetGuid(outType, "F7E34C9A-42E8-4714-B74B-CB29D72C35E5", "34363248-0000-0010-8000-00AA00389B71");
    SetU64(outType, "1652C33D-D6B2-4012-B834-72030849A37D", frameSize);
    SetU64(outType, "C459A2E8-3D2C-4E44-B132-FEE5156C7BB0", frameRate);
    SetU32(outType, "E2724BB8-E676-4806-B4B2-A8D6EFB44CCD", 2);
    SetU64(outType, "C6376A1E-8D0A-4027-BE45-6D9A0AD39BB6", ((ulong)1 << 32) | 1);
    SetU32(outType, "20332624-FB0D-4D9E-BD0D-CBF6786C102E", (uint)Math.Max(500000, bitrate));
    SetU32(outType, "AD76A80B-2D5C-4E0B-B375-64E520137036", 66); // Baseline
    Check(mft.SetOutputType(0, outType, 0), "SetOutputType");

    HlIMFMediaType inType;
    Check(HlMfNative.MFCreateMediaType(out inType), "MFCreateMediaType(in)");
    SetGuid(inType, "48EBA18E-F8C9-4687-BF11-0A74C9F96A8F", "73646976-0000-0010-8000-00AA00389B71");
    SetGuid(inType, "F7E34C9A-42E8-4714-B74B-CB29D72C35E5", "3231564E-0000-0010-8000-00AA00389B71");
    SetU64(inType, "1652C33D-D6B2-4012-B834-72030849A37D", frameSize);
    SetU64(inType, "C459A2E8-3D2C-4E44-B132-FEE5156C7BB0", frameRate);
    SetU32(inType, "E2724BB8-E676-4806-B4B2-A8D6EFB44CCD", 2);
    SetU64(inType, "C6376A1E-8D0A-4027-BE45-6D9A0AD39BB6", ((ulong)1 << 32) | 1);
    Check(mft.SetInputType(0, inType, 0), "SetInputType");
    mft.ProcessMessage(unchecked((int)0x10000000), IntPtr.Zero);
    mft.ProcessMessage(unchecked((int)0x10000001), IntPtr.Zero);

    HlICodecAPI capi = mft as HlICodecAPI;
    if (capi != null) {
      try {
        Guid gop = new Guid("95F31B26-95A4-41AA-9303-246A7FC6EEF1");
        object gv = (uint)Math.Max(30, fps * 2);
        capi.SetValue(ref gop, ref gv);
        Guid gq = new Guid("98332DF8-03CD-476B-89FA-3F9E442DEC9F");
        object qv = (uint)0;
        capi.SetValue(ref gq, ref qv);
      } catch { }
    }

    HlMftOutputStreamInfo osi;
    Check(mft.GetOutputStreamInfo(0, out osi), "GetOutputStreamInfo");
    outMax = (uint)Math.Max((int)osi.cbSize, width * height * 2 + 65536);
    int nv12Size = width * height * 3 / 2;
    Check(HlMfNative.MFCreateMemoryBuffer((uint)nv12Size, out inBuf), "MFCreateMemoryBuffer(in)");
    Check(HlMfNative.MFCreateSample(out inSample), "MFCreateSample(in)");
    Check(inSample.AddBuffer(inBuf), "AddBuffer(in)");
    Check(HlMfNative.MFCreateMemoryBuffer(outMax, out outBuf), "MFCreateMemoryBuffer(out)");
    Check(HlMfNative.MFCreateSample(out outSample), "MFCreateSample(out)");
    Check(outSample.AddBuffer(outBuf), "AddBuffer(out)");
  }

  private void Check(int hr, string label) {
    if (hr != 0) throw new Exception(label + " hr=0x" + hr.ToString("X8"));
  }

  private void SetGuid(HlIMFMediaType t, string key, string val) {
    Guid k = new Guid(key); Guid v = new Guid(val);
    Check(t.SetGUID(ref k, ref v), "SetGUID");
  }
  private void SetU32(HlIMFMediaType t, string key, uint val) {
    Guid k = new Guid(key);
    Check(t.SetUINT32(ref k, val), "SetUINT32");
  }
  private void SetU64(HlIMFMediaType t, string key, ulong val) {
    Guid k = new Guid(key);
    Check(t.SetUINT64(ref k, val), "SetUINT64");
  }

  private static int FindStartCode(byte[] b, int from, int len) {
    for (int i = from; i + 2 < len; i++) {
      if (b[i] == 0 && b[i + 1] == 0) {
        if (b[i + 2] == 1) return i;
        if (i + 3 < len && b[i + 2] == 0 && b[i + 3] == 1) return i;
      }
    }
    return -1;
  }

  private void AppendAvccFromAnnexB(byte[] src, int len, ref int outLen, ref bool keyframe) {
    int pos = 0;
    while (pos < len) {
      int sc = FindStartCode(src, pos, len);
      if (sc < 0) break;
      int scLen = src[sc + 2] == 1 ? 3 : 4;
      int nalStart = sc + scLen;
      int next = FindStartCode(src, nalStart, len);
      int nalEnd = next < 0 ? len : next;
      while (nalEnd > nalStart && src[nalEnd - 1] == 0) nalEnd--;
      int nalLen = nalEnd - nalStart;
      if (nalLen > 0) {
        int nalType = src[nalStart] & 0x1F;
        if (nalType == 7) {
          sps = new byte[nalLen]; Array.Copy(src, nalStart, sps, 0, nalLen);
        } else if (nalType == 8) {
          pps = new byte[nalLen]; Array.Copy(src, nalStart, pps, 0, nalLen);
        } else if (nalType != 9 && nalType != 6) {
          if (nalType == 5) keyframe = true;
          if (outLen + 4 + nalLen > avccBuf.Length) {
            int cap = Math.Max(avccBuf.Length * 2, outLen + 4 + nalLen);
            byte[] grown = new byte[cap];
            Array.Copy(avccBuf, grown, outLen);
            avccBuf = grown;
          }
          avccBuf[outLen++] = (byte)((nalLen >> 24) & 0xFF);
          avccBuf[outLen++] = (byte)((nalLen >> 16) & 0xFF);
          avccBuf[outLen++] = (byte)((nalLen >> 8) & 0xFF);
          avccBuf[outLen++] = (byte)(nalLen & 0xFF);
          Array.Copy(src, nalStart, avccBuf, outLen, nalLen);
          outLen += nalLen;
        }
      }
      if (next < 0) break;
      pos = next;
    }
    if (sps != null && pps != null && description == null) {
      byte[] avcc = new byte[11 + sps.Length + pps.Length];
      int p = 0;
      avcc[p++] = 1;
      avcc[p++] = sps[1]; avcc[p++] = sps[2]; avcc[p++] = sps[3];
      avcc[p++] = 0xFF;
      avcc[p++] = 0xE1;
      avcc[p++] = (byte)((sps.Length >> 8) & 0xFF);
      avcc[p++] = (byte)(sps.Length & 0xFF);
      Array.Copy(sps, 0, avcc, p, sps.Length); p += sps.Length;
      avcc[p++] = 1;
      avcc[p++] = (byte)((pps.Length >> 8) & 0xFF);
      avcc[p++] = (byte)(pps.Length & 0xFF);
      Array.Copy(pps, 0, avcc, p, pps.Length); p += pps.Length;
      description = Convert.ToBase64String(avcc, 0, p);
    }
  }

  public bool Encode(byte[] nv12, out byte[] avcc, out bool keyframe, out string desc) {
    int nv12Size = width * height * 3 / 2;
    IntPtr p; uint mx, cur;
    Check(inBuf.Lock(out p, out mx, out cur), "Lock(in)");
    try { Marshal.Copy(nv12, 0, p, nv12Size); } finally { inBuf.Unlock(); }
    Check(inBuf.SetCurrentLength((uint)nv12Size), "SetCurrentLength(in)");
    long dur = 10000000L / fps;
    Check(inSample.SetSampleTime(frameIndex * dur), "SetSampleTime");
    Check(inSample.SetSampleDuration(dur), "SetSampleDuration");
    int hrIn = mft.ProcessInput(0, inSample, 0);
    if (hrIn != 0) { Check(hrIn, "ProcessInput"); }
    mft.ProcessMessage(1, IntPtr.Zero); // COMMAND_DRAIN：强制每帧立即出输出，避免 16 帧缓冲延迟

    int outLen = 0;
    bool key = false;
    bool produced = false;
    for (int tries = 0; tries < 8; tries++) {
      Check(outBuf.SetCurrentLength(0), "SetCurrentLength(out)");
      HlMftOutputDataBuffer odb = new HlMftOutputDataBuffer();
      odb.dwStreamID = 0; odb.pSample = outSample; odb.dwStatus = 0; odb.pEvents = IntPtr.Zero;
      uint status;
      int hr = mft.ProcessOutput(0, 1, ref odb, out status);
      if (hr == unchecked((int)0xC00D6D72)) break; // NEED_MORE_INPUT
      if (hr == unchecked((int)0xC00D6D74)) { // STREAM_CHANGE
        HlIMFMediaType curType;
        try { mft.GetOutputCurrentType(0, out curType); } catch { }
        continue;
      }
      if (hr != 0) throw new Exception("ProcessOutput hr=0x" + hr.ToString("X8"));
      HlIMFSample sample = odb.pSample != null ? odb.pSample : outSample;
      HlIMFMediaBuffer ob;
      Check(sample.ConvertToContiguousBuffer(out ob), "ConvertToContiguousBuffer");
      uint olen;
      Check(ob.GetCurrentLength(out olen), "GetCurrentLength");
      if (olen > 0) {
        IntPtr op; uint omx, ocur;
        Check(ob.Lock(out op, out omx, out ocur), "Lock(out)");
        try {
          byte[] tmp = new byte[olen];
          Marshal.Copy(op, tmp, 0, (int)olen);
          AppendAvccFromAnnexB(tmp, (int)olen, ref outLen, ref key);
          produced = true;
        } finally { ob.Unlock(); }
      }
      continue; // 继续 ProcessOutput 直到 NEED_MORE_INPUT，否则下一帧 ProcessInput 报 NOTACCEPTING
    }
    frameIndex++;
    avcc = null;
    desc = description;
    keyframe = key;
    if (!produced || outLen == 0) return false;
    avcc = new byte[outLen];
    Array.Copy(avccBuf, avcc, outLen);
    return true;
  }

  public void Dispose() {
    try { if (mft != null) Marshal.ReleaseComObject(mft); } catch { }
    try { if (inSample != null) Marshal.ReleaseComObject(inSample); } catch { }
    try { if (inBuf != null) Marshal.ReleaseComObject(inBuf); } catch { }
    try { if (outSample != null) Marshal.ReleaseComObject(outSample); } catch { }
    try { if (outBuf != null) Marshal.ReleaseComObject(outBuf); } catch { }
    mft = null; inSample = null; inBuf = null; outSample = null; outBuf = null;
  }
}

// ---------------------------------------------------------------------------
// 并行缩放 / 色彩转换
// ---------------------------------------------------------------------------
public static class HlImageConv {
  private static double Clamp(double v, double hi) {
    if (v < 0) return 0;
    if (v > hi) return hi;
    return v;
  }

  public static void BgraToRgb24(byte[] src, int sw, int sh, byte[] dst, int dw, int dh) {
    Parallel.For(0, dh, delegate(int y) {
      double sy = (y + 0.5) * sh / dh - 0.5;
      if (sy < 0) sy = 0;
      if (sy > sh - 1) sy = sh - 1;
      int y0 = (int)sy;
      int y1 = y0 + 1 < sh ? y0 + 1 : y0;
      double fy = sy - y0;
      int row0 = y0 * sw * 4;
      int row1 = y1 * sw * 4;
      int outRow = y * dw * 3;
      for (int x = 0; x < dw; x++) {
        double sx = (x + 0.5) * sw / dw - 0.5;
        if (sx < 0) sx = 0;
        if (sx > sw - 1) sx = sw - 1;
        int x0 = (int)sx;
        int x1 = x0 + 1 < sw ? x0 + 1 : x0;
        double fx = sx - x0;
        int p00 = row0 + x0 * 4;
        int p10 = row0 + x1 * 4;
        int p01 = row1 + x0 * 4;
        int p11 = row1 + x1 * 4;
        double w00 = (1 - fx) * (1 - fy), w10 = fx * (1 - fy), w01 = (1 - fx) * fy, w11 = fx * fy;
        double b = src[p00] * w00 + src[p10] * w10 + src[p01] * w01 + src[p11] * w11;
        double g = src[p00 + 1] * w00 + src[p10 + 1] * w10 + src[p01 + 1] * w01 + src[p11 + 1] * w11;
        double r = src[p00 + 2] * w00 + src[p10 + 2] * w10 + src[p01 + 2] * w01 + src[p11 + 2] * w11;
        int o = outRow + x * 3;
        dst[o] = (byte)(b + 0.5);
        dst[o + 1] = (byte)(g + 0.5);
        dst[o + 2] = (byte)(r + 0.5);
      }
    });
  }

  public static void BgraToNv12(byte[] src, int sw, int sh, byte[] dst, int dw, int dh) {
    int ySize = dw * dh;
    Parallel.For(0, dh, delegate(int y) {
      double sy = (y + 0.5) * sh / dh - 0.5;
      if (sy < 0) sy = 0;
      if (sy > sh - 1) sy = sh - 1;
      int y0 = (int)sy;
      int y1 = y0 + 1 < sh ? y0 + 1 : y0;
      double fy = sy - y0;
      int row0 = y0 * sw * 4;
      int row1 = y1 * sw * 4;
      int outRow = y * dw;
      for (int x = 0; x < dw; x++) {
        double sx = (x + 0.5) * sw / dw - 0.5;
        if (sx < 0) sx = 0;
        if (sx > sw - 1) sx = sw - 1;
        int x0 = (int)sx;
        int x1 = x0 + 1 < sw ? x0 + 1 : x0;
        double fx = sx - x0;
        int p00 = row0 + x0 * 4;
        int p10 = row0 + x1 * 4;
        int p01 = row1 + x0 * 4;
        int p11 = row1 + x1 * 4;
        double w00 = (1 - fx) * (1 - fy), w10 = fx * (1 - fy), w01 = (1 - fx) * fy, w11 = fx * fy;
        double b = src[p00] * w00 + src[p10] * w10 + src[p01] * w01 + src[p11] * w11;
        double g = src[p00 + 1] * w00 + src[p10 + 1] * w10 + src[p01 + 1] * w01 + src[p11 + 1] * w11;
        double r = src[p00 + 2] * w00 + src[p10 + 2] * w10 + src[p01 + 2] * w01 + src[p11 + 2] * w11;
        double yy = 16.0 + 0.257 * r + 0.504 * g + 0.098 * b;
        dst[outRow + x] = (byte)Clamp(yy + 0.5, 255);
      }
    });
    int cw = dw / 2;
    int ch = dh / 2;
    Parallel.For(0, ch, delegate(int yy) {
      double sy = ((yy * 2 + 1) * sh / (double)dh) - 0.5;
      if (sy < 0) sy = 0;
      if (sy > sh - 1) sy = sh - 1;
      int y0 = (int)sy;
      int y1 = y0 + 1 < sh ? y0 + 1 : y0;
      double fy = sy - y0;
      int row0 = y0 * sw * 4;
      int row1 = y1 * sw * 4;
      int uvRow = ySize + yy * dw;
      for (int xx = 0; xx < cw; xx++) {
        double sx = ((xx * 2 + 1) * sw / (double)dw) - 0.5;
        if (sx < 0) sx = 0;
        if (sx > sw - 1) sx = sw - 1;
        int x0 = (int)sx;
        int x1 = x0 + 1 < sw ? x0 + 1 : x0;
        double fx = sx - x0;
        int p00 = row0 + x0 * 4;
        int p10 = row0 + x1 * 4;
        int p01 = row1 + x0 * 4;
        int p11 = row1 + x1 * 4;
        double w00 = (1 - fx) * (1 - fy), w10 = fx * (1 - fy), w01 = (1 - fx) * fy, w11 = fx * fy;
        double b = src[p00] * w00 + src[p10] * w10 + src[p01] * w01 + src[p11] * w11;
        double g = src[p00 + 1] * w00 + src[p10 + 1] * w10 + src[p01 + 1] * w01 + src[p11 + 1] * w11;
        double r = src[p00 + 2] * w00 + src[p10 + 2] * w10 + src[p01 + 2] * w01 + src[p11 + 2] * w11;
        double u = 128.0 - 0.148 * r - 0.291 * g + 0.439 * b;
        double v = 128.0 + 0.439 * r - 0.368 * g - 0.071 * b;
        int o = uvRow + xx * 2;
        dst[o] = (byte)Clamp(u + 0.5, 255);
        dst[o + 1] = (byte)Clamp(v + 0.5, 255);
      }
    });
  }
}

public static class HLLive {
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Explicit)] public struct INPUTUNION {
    [FieldOffset(0)] public MOUSEINPUT mi;
    [FieldOffset(0)] public KEYBDINPUT ki;
  }
  [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public INPUTUNION U; }

  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT pt);
  [DllImport("user32.dll")] static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extra);
  [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint n, INPUT[] p, int cb);

  static readonly byte[] MAGIC = new byte[] { (byte)'H', (byte)'L', (byte)'F', (byte)'R' };
  static readonly object OutLock = new object();
  static Stream Stdout = Console.OpenStandardOutput();
  static long Seq = 0;
  static volatile bool Running = true;
  static volatile int CfgScaleMilli = 500;
  static volatile int CfgFpsX10 = 200;
  static volatile int CfgQuality = 65;
  static volatile int CfgCodec = 0; // 0=jpeg 1=h264
  static readonly Dictionary<string, ushort> VkMap = BuildVkMap();

  static Dictionary<string, ushort> BuildVkMap() {
    var m = new Dictionary<string, ushort>(StringComparer.OrdinalIgnoreCase);
    m["ctrl"] = 0x11; m["control"] = 0x11; m["shift"] = 0x10; m["alt"] = 0x12;
    m["super"] = 0x5B; m["meta"] = 0x5B; m["win"] = 0x5B; m["cmd"] = 0x5B;
    m["enter"] = 0x0D; m["return"] = 0x0D; m["tab"] = 0x09; m["esc"] = 0x1B; m["escape"] = 0x1B;
    m["space"] = 0x20; m["backspace"] = 0x08; m["delete"] = 0x2E; m["del"] = 0x2E;
    m["insert"] = 0x2D; m["home"] = 0x24; m["end"] = 0x23; m["pageup"] = 0x21; m["pagedown"] = 0x22;
    m["up"] = 0x26; m["down"] = 0x28; m["left"] = 0x25; m["right"] = 0x27;
    m["clear"] = 0x0C; m["pause"] = 0x13; m["prtsc"] = 0x2C; m["printscreen"] = 0x2C;
    m["scrolllock"] = 0x91; m["numlock"] = 0x90; m["capslock"] = 0x14; m["contextmenu"] = 0x5D;
    m["minus"] = 0xBD; m["equal"] = 0xBB; m["comma"] = 0xBC; m["period"] = 0xBE;
    m["slash"] = 0xBF; m["backslash"] = 0xDC; m["semicolon"] = 0xBA; m["quote"] = 0xDE;
    m["apostrophe"] = 0xDE; m["backquote"] = 0xC0; m["grave"] = 0xC0;
    m["bracketleft"] = 0xDB; m["bracketright"] = 0xDD;
    m["multiply"] = 0x6A; m["add"] = 0x6B; m["subtract"] = 0x6D; m["decimal"] = 0x6E; m["divide"] = 0x6F;
    for (int i = 1; i <= 24; i++) m["f" + i.ToString(CultureInfo.InvariantCulture)] = (ushort)(0x6F + i);
    for (int i = 0; i <= 9; i++) m["numpad" + i.ToString(CultureInfo.InvariantCulture)] = (ushort)(0x60 + i);
    for (int i = 0; i < 26; i++) m[((char)('a' + i)).ToString()] = (ushort)(0x41 + i);
    for (int i = 0; i < 10; i++) m[i.ToString(CultureInfo.InvariantCulture)] = (ushort)(0x30 + i);
    return m;
  }

  static ushort ResolveVk(string raw) {
    string key = (raw ?? "").Trim().ToLowerInvariant();
    ushort vk;
    if (VkMap.TryGetValue(key, out vk)) return vk;
    if (key.Length == 1) {
      char c = key[0];
      if (c >= 'a' && c <= 'z') return (ushort)(0x41 + (c - 'a'));
      if (c >= '0' && c <= '9') return (ushort)(0x30 + (c - '0'));
    }
    throw new ArgumentException("unknown key: " + raw);
  }

  static INPUT KeyInput(ushort vk, ushort scan, uint flags) {
    INPUT i = new INPUT();
    i.type = 1;
    i.U.ki.wVk = vk;
    i.U.ki.wScan = scan;
    i.U.ki.dwFlags = flags;
    return i;
  }

  static void KeyEvent(ushort vk, bool down) {
    INPUT[] a = new INPUT[1];
    a[0] = KeyInput(vk, 0, down ? 0u : 0x0002u);
    SendInput(1, a, Marshal.SizeOf(typeof(INPUT)));
  }

  static void SendUnicode(string text) {
    if (string.IsNullOrEmpty(text)) return;
    int chunk = 0;
    INPUT[] batch = new INPUT[64];
    for (int idx = 0; idx < text.Length; idx++) {
      char ch = text[idx];
      batch[chunk++] = KeyInput(0, (ushort)ch, 0x0004u);
      batch[chunk++] = KeyInput(0, (ushort)ch, 0x0004u | 0x0002u);
      if (chunk >= batch.Length) {
        SendInput((uint)chunk, batch, Marshal.SizeOf(typeof(INPUT)));
        chunk = 0;
      }
    }
    if (chunk > 0) SendInput((uint)chunk, batch, Marshal.SizeOf(typeof(INPUT)));
  }

  static void MouseButton(string button, bool down) {
    string b = (button ?? "left").ToLowerInvariant();
    uint flag;
    if (b == "right") flag = down ? 0x0008u : 0x0010u;
    else if (b == "middle") flag = down ? 0x0020u : 0x0040u;
    else flag = down ? 0x0002u : 0x0004u;
    mouse_event(flag, 0, 0, 0, UIntPtr.Zero);
  }

  static int ParseInt(string value) {
    return int.Parse(value, CultureInfo.InvariantCulture);
  }

  static void HandleCommand(string line) {
    string[] p = line.Split(new char[] { ' ' }, StringSplitOptions.RemoveEmptyEntries);
    if (p.Length == 0) return;
    string cmd = p[0];
    if (cmd == "config") {
      if (p.Length >= 4) {
        double scale = double.Parse(p[1], CultureInfo.InvariantCulture);
        double fps = double.Parse(p[2], CultureInfo.InvariantCulture);
        int quality = ParseInt(p[3]);
        CfgScaleMilli = (int)Math.Round(Math.Max(0.1, Math.Min(1.0, scale)) * 1000.0);
        CfgFpsX10 = (int)Math.Round(Math.Max(1.0, Math.Min(60.0, fps)) * 10.0);
        CfgQuality = Math.Max(30, Math.Min(95, quality));
        if (p.Length >= 5) {
          string c = p[4].ToLowerInvariant();
          CfgCodec = c == "h264" ? 1 : 0;
        }
      }
      return;
    }
    if (cmd == "move") {
      if (p.Length >= 3) SetCursorPos(ParseInt(p[1]), ParseInt(p[2]));
      return;
    }
    if (cmd == "down" || cmd == "up") {
      if (p.Length >= 4) {
        SetCursorPos(ParseInt(p[2]), ParseInt(p[3]));
        MouseButton(p[1], cmd == "down");
      }
      return;
    }
    if (cmd == "wheel") {
      if (p.Length >= 5) {
        SetCursorPos(ParseInt(p[1]), ParseInt(p[2]));
        int dx = ParseInt(p[3]);
        int dy = ParseInt(p[4]);
        if (dy != 0) mouse_event(0x0800u, 0, 0, unchecked((uint)(-120 * dy)), UIntPtr.Zero);
        if (dx != 0) mouse_event(0x01000u, 0, 0, unchecked((uint)(120 * dx)), UIntPtr.Zero);
      }
      return;
    }
    if (cmd == "keydown" || cmd == "keyup") {
      if (p.Length >= 2) {
        ushort vk = ResolveVk(p[1]);
        KeyEvent(vk, cmd == "keydown");
      }
      return;
    }
    if (cmd == "text") {
      if (p.Length >= 2) {
        byte[] bytes = Convert.FromBase64String(p[1]);
        SendUnicode(Encoding.UTF8.GetString(bytes));
      }
      return;
    }
  }

  static void WriteInt32(Stream s, int value) {
    byte[] b = new byte[4];
    b[0] = (byte)(value & 0xFF);
    b[1] = (byte)((value >> 8) & 0xFF);
    b[2] = (byte)((value >> 16) & 0xFF);
    b[3] = (byte)((value >> 24) & 0xFF);
    s.Write(b, 0, 4);
  }

  static void EmitFrame(int width, int height, int vx, int vy, double scale, int cursorX, int cursorY, byte[] data, int dataLen, string extraJson) {
    Seq++;
    string capturedAt = DateTime.UtcNow.ToString("yyyy-MM-ddTHH:mm:ss.fffZ", CultureInfo.InvariantCulture);
    string header =
      "{\"seq\":" + Seq.ToString(CultureInfo.InvariantCulture) +
      ",\"width\":" + width.ToString(CultureInfo.InvariantCulture) +
      ",\"height\":" + height.ToString(CultureInfo.InvariantCulture) +
      ",\"virtualOffset\":[" + vx.ToString(CultureInfo.InvariantCulture) + "," + vy.ToString(CultureInfo.InvariantCulture) + "]" +
      ",\"scale\":" + scale.ToString("0.###", CultureInfo.InvariantCulture) +
      ",\"cursor\":[" + cursorX.ToString(CultureInfo.InvariantCulture) + "," + cursorY.ToString(CultureInfo.InvariantCulture) + "]" +
      ",\"capturedAt\":\"" + capturedAt + "\"" +
      (string.IsNullOrEmpty(extraJson) ? "" : "," + extraJson) + "}";
    byte[] hb = Encoding.UTF8.GetBytes(header);
    lock (OutLock) {
      Stdout.Write(MAGIC, 0, 4);
      WriteInt32(Stdout, hb.Length);
      Stdout.Write(hb, 0, hb.Length);
      WriteInt32(Stdout, dataLen);
      if (dataLen > 0) Stdout.Write(data, 0, dataLen);
      Stdout.Flush();
    }
  }

  static ImageCodecInfo FindJpeg() {
    foreach (ImageCodecInfo c in ImageCodecInfo.GetImageEncoders()) {
      if (c.MimeType == "image/jpeg") return c;
    }
    throw new InvalidOperationException("JPEG encoder not found");
  }

  static bool ScreenChanged(Bitmap bmp, ref byte[] buf, ref byte[] prev, ref int prevLen) {
    Rectangle rect = new Rectangle(0, 0, bmp.Width, bmp.Height);
    BitmapData data = bmp.LockBits(rect, ImageLockMode.ReadOnly, PixelFormat.Format24bppRgb);
    try {
      int size = data.Stride * data.Height;
      if (buf == null || buf.Length < size) buf = new byte[size];
      Marshal.Copy(data.Scan0, buf, 0, size);
      if (prev == null || prev.Length < size || prevLen != size) {
        if (prev == null || prev.Length < size) prev = new byte[size];
        Buffer.BlockCopy(buf, 0, prev, 0, size);
        prevLen = size;
        return true;
      }
      bool diff = false;
      int i = 0;
      int longEnd = size - 7;
      while (i <= longEnd) {
        if (BitConverter.ToUInt64(buf, i) != BitConverter.ToUInt64(prev, i)) { diff = true; break; }
        i += 8;
      }
      if (!diff) {
        while (i < size) {
          if (buf[i] != prev[i]) { diff = true; break; }
          i++;
        }
      }
      if (diff) Buffer.BlockCopy(buf, 0, prev, 0, size);
      return diff;
    } finally {
      bmp.UnlockBits(data);
    }
  }

  // ---- GDI 回退采集（多显示器/DXGI 不可用时） ----
  static void CaptureLoopGdi() {
    Rectangle vs = Rectangle.Empty;
    Bitmap full = null;
    Bitmap scaled = null;
    Graphics gFull = null;
    Graphics gScaled = null;
    int targetW = 0;
    int targetH = 0;
    int builtScaleMilli = -1;
    ImageCodecInfo jpegCodec = FindJpeg();
    MemoryStream ms = new MemoryStream(512 * 1024);
    byte[] jpeg = new byte[512 * 1024];
    byte[] hashBuf = null;
    byte[] prevHash = null;
    int prevHashLen = 0;
    long lastFrameTick = 0;
    long lastCursorTick = 0;
    POINT lastCursor = new POINT();
    lastCursor.X = int.MinValue;
    lastCursor.Y = int.MinValue;
    try {
      while (Running) {
        int now = Environment.TickCount;
        int scaleMilli = CfgScaleMilli;
        double scale = scaleMilli / 1000.0;
        double targetFps = Math.Max(1.0, CfgFpsX10 / 10.0);
        int captureInterval = (int)Math.Max(4, Math.Round(1000.0 / targetFps));
        POINT cur;
        GetCursorPos(out cur);
        bool sentFull = false;

        if (lastFrameTick == 0 || unchecked(now - lastFrameTick) >= captureInterval) {
          lastFrameTick = now;
          Rectangle bounds = System.Windows.Forms.SystemInformation.VirtualScreen;
          if (bounds.Width <= 0 || bounds.Height <= 0) { Thread.Sleep(50); continue; }
          if (full == null || bounds != vs || builtScaleMilli != scaleMilli) {
            if (gFull != null) gFull.Dispose();
            if (gScaled != null) gScaled.Dispose();
            if (full != null) full.Dispose();
            if (scaled != null) scaled.Dispose();
            vs = bounds;
            builtScaleMilli = scaleMilli;
            targetW = Math.Max(2, (int)Math.Round(vs.Width * scale));
            targetH = Math.Max(2, (int)Math.Round(vs.Height * scale));
            full = new Bitmap(vs.Width, vs.Height, PixelFormat.Format24bppRgb);
            gFull = Graphics.FromImage(full);
            if (targetW != vs.Width || targetH != vs.Height) {
              scaled = new Bitmap(targetW, targetH, PixelFormat.Format24bppRgb);
              gScaled = Graphics.FromImage(scaled);
              gScaled.InterpolationMode = InterpolationMode.Bilinear;
              gScaled.PixelOffsetMode = PixelOffsetMode.Half;
              gScaled.CompositingMode = CompositingMode.SourceCopy;
            } else {
              scaled = null;
              gScaled = null;
            }
            prevHash = null;
            prevHashLen = 0;
          }
          gFull.CopyFromScreen(vs.Left, vs.Top, 0, 0, new Size(vs.Width, vs.Height), CopyPixelOperation.SourceCopy);
          Bitmap src;
          if (scaled != null) {
            gScaled.DrawImage(full, 0, 0, targetW, targetH);
            src = scaled;
          } else {
            src = full;
          }
          bool changed = ScreenChanged(src, ref hashBuf, ref prevHash, ref prevHashLen);
          if (changed) {
            ms.SetLength(0);
            ms.Position = 0;
            EncoderParameters ep = new EncoderParameters(1);
            ep.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, (long)CfgQuality);
            src.Save(ms, jpegCodec, ep);
            ep.Dispose();
            int len = (int)ms.Length;
            if (len > jpeg.Length) jpeg = new byte[Math.Max(len, jpeg.Length * 2)];
            Buffer.BlockCopy(ms.GetBuffer(), 0, jpeg, 0, len);
            EmitFrame(targetW, targetH, vs.X, vs.Y, scale, cur.X, cur.Y, jpeg, len, "\"mime\":\"image/jpeg\"");
            sentFull = true;
            lastCursor = cur;
            lastCursorTick = now;
          }
        }

        if (!sentFull && targetW > 0 && (cur.X != lastCursor.X || cur.Y != lastCursor.Y) &&
            unchecked(now - lastCursorTick) >= 16) {
          EmitFrame(targetW, targetH, vs.X, vs.Y, scale, cur.X, cur.Y, jpeg, 0, "");
          lastCursor = cur;
          lastCursorTick = now;
        }
        Thread.Sleep(1);
      }
    } catch (Exception ex) {
      Console.Error.WriteLine("live capture error: " + ex.Message);
    } finally {
      try { if (gScaled != null) gScaled.Dispose(); } catch { }
      try { if (gFull != null) gFull.Dispose(); } catch { }
      try { if (scaled != null) scaled.Dispose(); } catch { }
      try { if (full != null) full.Dispose(); } catch { }
      try { ms.Dispose(); } catch { }
    }
  }

  // ---- DXGI 采集 + 并行缩放 + H.264（失败回退 JPEG） ----
  static void CaptureLoopDxgi(HlDxgiCapture cap) {
    int builtScale = -1;
    int builtCodec = -1;
    int builtFps = -1;
    HlH264Encoder enc = null;
    int effCodec = 0;
    int targetW = 0;
    int targetH = 0;
    byte[] nv12 = null;
    byte[] rgb = null;
    byte[] jpeg = new byte[512 * 1024];
    Bitmap rgbBmp = null;
    ImageCodecInfo jpegCodec = FindJpeg();
    MemoryStream ms = new MemoryStream(512 * 1024);
    double lastEncodedMs = -1;
    double lastCursorMs = 0;
    POINT lastCursor = new POINT();
    lastCursor.X = int.MinValue;
    lastCursor.Y = int.MinValue;
    try {
      while (Running) {
        double nowMs = System.Diagnostics.Stopwatch.GetTimestamp() * 1000.0 / System.Diagnostics.Stopwatch.Frequency;
        int scaleMilli = CfgScaleMilli;
        double scale = scaleMilli / 1000.0;
        double targetFps = Math.Max(1.0, Math.Min(60.0, CfgFpsX10 / 10.0));
        bool wantH264 = CfgCodec == 1;
        int fpsInt = Math.Max(1, (int)Math.Round(targetFps));
        if (builtScale != scaleMilli || builtCodec != (wantH264 ? 1 : 0) || builtFps != fpsInt) {
          if (enc != null) { try { enc.Dispose(); } catch { } enc = null; }
          if (rgbBmp != null) { try { rgbBmp.Dispose(); } catch { } rgbBmp = null; }
          builtScale = scaleMilli;
          builtCodec = wantH264 ? 1 : 0;
          builtFps = fpsInt;
          targetW = Math.Max(2, (int)Math.Round(cap.Width * scale));
          targetH = Math.Max(2, (int)Math.Round(cap.Height * scale));
          if (wantH264) {
            targetW = targetW - (targetW % 2);
            targetH = targetH - (targetH % 2);
          }
          effCodec = 0;
          if (wantH264) {
            try {
              int bitrate = (int)Math.Max(2000000, Math.Min(20000000, (long)targetW * targetH * fpsInt * 0.06));
              enc = new HlH264Encoder(targetW, targetH, fpsInt, bitrate);
              effCodec = 1;
            } catch (Exception ex) {
              Console.Error.WriteLine("live h264 init failed: " + ex.Message);
              enc = null;
              effCodec = 0;
            }
          }
          nv12 = new byte[targetW * targetH * 3 / 2];
          rgb = new byte[targetW * targetH * 3];
          if (effCodec == 0) rgbBmp = new Bitmap(targetW, targetH, PixelFormat.Format24bppRgb);
        }
        int interval = Math.Max(1, (int)Math.Round(1000.0 / targetFps));
        int timeout = Math.Max(1, Math.Min(16, interval));
        bool got = false;
        try {
          got = cap.Acquire(timeout);
        } catch (Exception ex) {
          Console.Error.WriteLine("live dxgi acquire error: " + ex.Message);
          Thread.Sleep(50);
          continue;
        }
        POINT cur;
        GetCursorPos(out cur);
        nowMs = System.Diagnostics.Stopwatch.GetTimestamp() * 1000.0 / System.Diagnostics.Stopwatch.Frequency;
        if (got) {
          if (lastEncodedMs >= 0 && interval > 20 && nowMs - lastEncodedMs < interval - 2.0) {
            continue;
          }
          bool sent = false;
          if (effCodec == 1 && enc != null) {
            try {
              HlImageConv.BgraToNv12(cap.Buffer, cap.Width, cap.Height, nv12, targetW, targetH);
              byte[] avcc;
              bool key;
              string desc;
              if (enc.Encode(nv12, out avcc, out key, out desc)) {
                string extra = "\"mime\":\"video/h264\",\"codec\":\"h264\",\"keyframe\":" + (key ? "true" : "false");
                if (!string.IsNullOrEmpty(desc)) extra += ",\"description\":\"" + desc + "\"";
                EmitFrame(targetW, targetH, cap.Left, cap.Top, scale, cur.X, cur.Y, avcc, avcc.Length, extra);
                sent = true;
              }
            } catch (Exception ex) {
              Console.Error.WriteLine("live h264 encode error: " + ex.Message);
              try { if (enc != null) enc.Dispose(); } catch { }
              enc = null;
              effCodec = 0;
              rgbBmp = new Bitmap(targetW, targetH, PixelFormat.Format24bppRgb);
            }
          }
          if (!sent && rgbBmp != null) {
            HlImageConv.BgraToRgb24(cap.Buffer, cap.Width, cap.Height, rgb, targetW, targetH);
            ms.SetLength(0);
            ms.Position = 0;
            BitmapData bd = rgbBmp.LockBits(new Rectangle(0, 0, targetW, targetH), ImageLockMode.WriteOnly, PixelFormat.Format24bppRgb);
            try {
              int stride = bd.Stride;
              int rowBytes = targetW * 3;
              for (int y = 0; y < targetH; y++) {
                Marshal.Copy(rgb, y * rowBytes, IntPtr.Add(bd.Scan0, y * stride), rowBytes);
              }
            } finally {
              rgbBmp.UnlockBits(bd);
            }
            EncoderParameters ep = new EncoderParameters(1);
            ep.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, (long)CfgQuality);
            rgbBmp.Save(ms, jpegCodec, ep);
            ep.Dispose();
            int len = (int)ms.Length;
            if (len > jpeg.Length) jpeg = new byte[Math.Max(len, jpeg.Length * 2)];
            Buffer.BlockCopy(ms.GetBuffer(), 0, jpeg, 0, len);
            EmitFrame(targetW, targetH, cap.Left, cap.Top, scale, cur.X, cur.Y, jpeg, len, "\"mime\":\"image/jpeg\"");
            sent = true;
          }
          if (sent) {
            lastEncodedMs = nowMs;
            lastCursor = cur;
            lastCursorMs = nowMs;
          }
        } else {
          if (targetW > 0 && (cur.X != lastCursor.X || cur.Y != lastCursor.Y) && nowMs - lastCursorMs >= 16) {
            EmitFrame(targetW, targetH, cap.Left, cap.Top, scale, cur.X, cur.Y, jpeg, 0, "");
            lastCursor = cur;
            lastCursorMs = nowMs;
          }
        }
      }
    } catch (Exception ex) {
      Console.Error.WriteLine("live capture error: " + ex.Message);
    } finally {
      try { if (enc != null) enc.Dispose(); } catch { }
      try { if (rgbBmp != null) rgbBmp.Dispose(); } catch { }
      try { ms.Dispose(); } catch { }
    }
  }

  static void CaptureLoop() {
    HlDxgiCapture cap = null;
    try {
      HlDxgiCapture probe = new HlDxgiCapture();
      if (probe.Init()) {
        cap = probe;
      } else {
        try { probe.Dispose(); } catch { }
      }
    } catch (Exception ex) {
      Console.Error.WriteLine("live dxgi init failed: " + ex.Message);
      cap = null;
    }
    if (cap != null) CaptureLoopDxgi(cap);
    else CaptureLoopGdi();
    if (cap != null) { try { cap.Dispose(); } catch { } }
  }

  public static void Run(double scale, double fps, long quality, string codec) {
    SetProcessDPIAware();
    CfgScaleMilli = (int)Math.Round(Math.Max(0.1, Math.Min(1.0, scale)) * 1000.0);
    CfgFpsX10 = (int)Math.Round(Math.Max(1.0, Math.Min(60.0, fps)) * 10.0);
    CfgQuality = (int)Math.Max(30, Math.Min(95, quality));
    CfgCodec = (codec ?? "").Trim().ToLowerInvariant() == "h264" ? 1 : 0;
    Thread capture = new Thread(CaptureLoop);
    capture.IsBackground = true;
    capture.Name = "hl-live-capture";
    capture.Start();
    string line;
    while ((line = Console.In.ReadLine()) != null) {
      line = line.Trim();
      if (line.Length == 0) continue;
      if (line == "stop") break;
      try {
        HandleCommand(line);
      } catch (Exception ex) {
        Console.Error.WriteLine("live input error: " + ex.Message);
      }
    }
    Running = false;
    capture.Join(1500);
  }
}
'@

try {
  Add-Type -TypeDefinition $source -ReferencedAssemblies @('System.Drawing', 'System.Windows.Forms', 'System.Core') -ErrorAction Stop
} catch {
  [Console]::Error.WriteLine("live: compile failed: " + $_.Exception.Message)
  exit 2
}

$scale = 0.5
$fps = 20.0
$quality = 65
$codec = "jpeg"
try {
  if (-not [string]::IsNullOrWhiteSpace($Config)) {
    $raw = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($Config))
    $cfg = $raw | ConvertFrom-Json
    if ($null -ne $cfg.scale) { $scale = [double]$cfg.scale }
    if ($null -ne $cfg.fps) { $fps = [double]$cfg.fps }
    if ($null -ne $cfg.quality) { $quality = [long]$cfg.quality }
    if ($null -ne $cfg.codec) { $codec = [string]$cfg.codec }
  }
} catch { /* 使用默认参数 */ }

[HLLive]::Run($scale, $fps, $quality, $codec)
exit 0
`;
