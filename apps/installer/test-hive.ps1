$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public class Hive {
    [DllImport("advapi32.dll", CharSet=CharSet.Unicode)]
    public static extern int RegLoadAppKey(string file, out SafeRegistryHandle key, int access, int options, int reserved);
}
'@
$handle = $null
$result = [Hive]::RegLoadAppKey((Join-Path $PWD 'user.hiv'), [ref]$handle, 0xf003f, 0, 0)
if ($result) { throw "RegLoadAppKey failed $result" }
$user = [Microsoft.Win32.RegistryKey]::FromHandle($handle)
$envKey = $user.CreateSubKey('Environment')
if ($args[0] -eq 'seed') {
    $envKey.SetValue('Path', '%SystemRoot%\tools', 'ExpandString')
    $user.CreateSubKey('Software\Other').SetValue('sample', 'keep')
} elseif ($args[0] -eq 'append') {
    $path = $envKey.GetValue('Path', '', 'DoNotExpandEnvironmentNames')
    $envKey.SetValue('Path', "$path;%SystemRoot%\other", 'ExpandString')
}
$entries = @{}
$arp = $user.CreateSubKey('Software\Microsoft\Windows\CurrentVersion\Uninstall')
foreach ($name in $arp.GetSubKeyNames()) {
    $key = $arp.OpenSubKey($name)
    $fields = @{}
    foreach ($field in $key.GetValueNames()) {
        $fields[$field] = $key.GetValue($field)
        if ($field -in 'NoModify','NoRepair','EstimatedSize' -and $key.GetValueKind($field) -ne 'DWord') {
            throw "Invalid type for $field"
        }
    }
    $entries[$name] = $fields
    $key.Dispose()
}
[Console]::OutputEncoding = [Text.Encoding]::UTF8
@{
    entries = $entries
    path = $envKey.GetValue('Path', '', 'DoNotExpandEnvironmentNames')
    kind = $envKey.GetValueKind('Path').ToString()
    sample = $user.OpenSubKey('Software\Other').GetValue('sample')
} | ConvertTo-Json -Depth 4 -Compress
