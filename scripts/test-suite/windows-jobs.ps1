# One helper per suite, one unnamed job per test file. EOF also closes all jobs.
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

public static class FileJob {
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern SafeFileHandle CreateJobObject(IntPtr attributes, IntPtr name);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool SetInformationJobObject(SafeFileHandle job, int kind, byte[] info, int size);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool AssignProcessToJobObject(SafeFileHandle job, SafeFileHandle process);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern SafeFileHandle OpenProcess(int access, bool inherit, int pid);

    public static SafeFileHandle Pin(int pid) {
        // PROCESS_SET_QUOTA | PROCESS_TERMINATE, required for job assignment.
        var process = OpenProcess(0x101, false, pid);
        if (process.IsInvalid) throw new Win32Exception();
        return process;
    }

    public static SafeFileHandle Attach(SafeFileHandle process) {
        var job = CreateJobObject(IntPtr.Zero, IntPtr.Zero);
        if (job.IsInvalid) throw new Win32Exception();
        // JOBOBJECT_EXTENDED_LIMIT_INFORMATION.BasicLimitInformation.LimitFlags
        var info = new byte[IntPtr.Size == 8 ? 144 : 112];
        BitConverter.GetBytes(0x2000).CopyTo(info, 16); // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        if (!SetInformationJobObject(job, 9, info, info.Length) ||
            !AssignProcessToJobObject(job, process)) throw new Win32Exception();
        return job;
    }
}
'@
$handles = @{}
[Console]::WriteLine('ready')
while ($null -ne ($line = [Console]::ReadLine())) {
    $action, $key, $number = $line.Split(' ')
    switch ($action) {
        'pin' { $handles[$key] = [FileJob]::Pin([int]$number) }
        'attach' {
            $handle = $handles[$key]
            $handles[$key] = [FileJob]::Attach($handle)
            $handle.Dispose()
        }
        'close' {
            $handles[$key].Dispose()
            $handles.Remove($key)
        }
        default { throw 'Unknown job request' }
    }
    [Console]::WriteLine('ok')
}
