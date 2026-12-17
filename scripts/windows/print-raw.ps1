<#
.SYNOPSIS
  Sends a file of receipt bytes to a Windows printer RAW, through the print
  spooler, without the printer driver changing them.

.DESCRIPTION
  The till server calls this for a receipt printer installed in Windows (USB,
  or shared from another PC). ESC/POS bytes must reach the printer unchanged:
  Out-Printer and "print" go through the driver and would print the codes as
  text, so this uses the spooler's RAW data type (winspool.drv WritePrinter).

  Exit codes: 0 printed (handed to the spooler), 2 printer not found or
  refused, 3 file missing.

.EXAMPLE
  powershell -NoProfile -File print-raw.ps1 -Printer "EPSON TM-T20III Receipt" -Path C:\Temp\receipt.bin
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$Printer,
  [Parameter(Mandatory = $true)][string]$Path
)

$ErrorActionPreference = 'Stop'

if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
  [Console]::Error.WriteLine("receipt file not found: $Path")
  exit 3
}

$source = @'
using System;
using System.Runtime.InteropServices;

public static class TillRawPrinter
{
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public class DOCINFO
    {
        [MarshalAs(UnmanagedType.LPWStr)] public string pDocName;
        [MarshalAs(UnmanagedType.LPWStr)] public string pOutputFile;
        [MarshalAs(UnmanagedType.LPWStr)] public string pDataType;
    }

    [DllImport("winspool.drv", EntryPoint = "OpenPrinterW", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool OpenPrinter(string name, out IntPtr handle, IntPtr defaults);

    [DllImport("winspool.drv", SetLastError = true)]
    static extern bool ClosePrinter(IntPtr handle);

    [DllImport("winspool.drv", EntryPoint = "StartDocPrinterW", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern int StartDocPrinter(IntPtr handle, int level, [In] DOCINFO info);

    [DllImport("winspool.drv", SetLastError = true)]
    static extern bool EndDocPrinter(IntPtr handle);

    [DllImport("winspool.drv", SetLastError = true)]
    static extern bool StartPagePrinter(IntPtr handle);

    [DllImport("winspool.drv", SetLastError = true)]
    static extern bool EndPagePrinter(IntPtr handle);

    [DllImport("winspool.drv", SetLastError = true)]
    static extern bool WritePrinter(IntPtr handle, byte[] bytes, int count, out int written);

    public static string Send(string printer, byte[] bytes)
    {
        IntPtr handle;
        if (!OpenPrinter(printer, out handle, IntPtr.Zero))
            return "printer not found or not shared with this PC (error " + Marshal.GetLastWin32Error() + ")";
        try
        {
            DOCINFO info = new DOCINFO();
            info.pDocName = "Till receipt";
            info.pDataType = "RAW";
            if (StartDocPrinter(handle, 1, info) == 0)
                return "the print spooler refused the receipt (error " + Marshal.GetLastWin32Error() + ")";
            try
            {
                if (!StartPagePrinter(handle))
                    return "the print spooler refused the receipt (error " + Marshal.GetLastWin32Error() + ")";
                int written;
                bool ok = WritePrinter(handle, bytes, bytes.Length, out written);
                EndPagePrinter(handle);
                if (!ok || written != bytes.Length)
                    return "only " + written + " of " + bytes.Length + " bytes reached the printer (error " + Marshal.GetLastWin32Error() + ")";
                return null;
            }
            finally
            {
                EndDocPrinter(handle);
            }
        }
        finally
        {
            ClosePrinter(handle);
        }
    }
}
'@

if (-not ('TillRawPrinter' -as [type])) {
  Add-Type -TypeDefinition $source -Language CSharp
}

$bytes = [System.IO.File]::ReadAllBytes($Path)
$problem = [TillRawPrinter]::Send($Printer, $bytes)
if ($problem) {
  [Console]::Error.WriteLine($problem)
  exit 2
}
exit 0
