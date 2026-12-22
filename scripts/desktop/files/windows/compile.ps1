# Compiles the window (Loge.exe) and loge-helper.exe with the C# compiler of .NET Framework 4.8, which every Windows 10
# and 11 has. Runs in a folder with the files of this folder and WebView2's three DLLs: over ssh from
# scripts/desktop/build.ts (--windows), or from scripts/desktop/windows-programs.ps1 (CI). One statement per line: over
# ssh this is read by "powershell -Command -", which runs line by line.
$csc = "C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
$refs = @("Microsoft.Web.WebView2.Core.dll", "Microsoft.Web.WebView2.WinForms.dll", "System.Windows.Forms.dll", "System.Drawing.dll", "System.Web.Extensions.dll") | ForEach-Object { "/r:$_" }
& $csc /nologo /warnaserror /target:exe /optimize+ /out:loge-helper.exe helper.cs; if ($LASTEXITCODE) { exit 1 }
& $csc /nologo /warnaserror /target:winexe /platform:x64 /optimize+ /out:Loge.exe /win32icon:loge.ico /win32manifest:Loge.exe.manifest @refs Loge.cs; if ($LASTEXITCODE) { exit 1 }
"compiled"
