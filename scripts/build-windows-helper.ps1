$ErrorActionPreference = 'Stop'
$framework = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319'
$compiler = Join-Path $framework 'csc.exe'
$speech = Get-ChildItem (Join-Path $env:WINDIR 'Microsoft.NET\assembly\GAC_MSIL\System.Speech') -Recurse -Filter System.Speech.dll | Select-Object -First 1
if (!$speech -or !(Test-Path $compiler)) { throw '.NET Framework 4.x and System.Speech are required to build the Windows helper.' }
$source = (Resolve-Path (Join-Path $PSScriptRoot '..\native\ArisHands.cs')).Path
$output = [IO.Path]::ChangeExtension($source, '.exe')
& $compiler /nologo /target:exe "/out:$output" /reference:System.Web.Extensions.dll /reference:System.Windows.Forms.dll /reference:System.Drawing.dll "/reference:$($speech.FullName)" "/reference:$framework\WPF\UIAutomationClient.dll" "/reference:$framework\WPF\UIAutomationTypes.dll" "/reference:$framework\WPF\WindowsBase.dll" $source
if ($LASTEXITCODE -ne 0) { throw "C# compiler failed with exit code $LASTEXITCODE" }
