import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
if (process.platform !== 'win32') throw new Error('Build this helper on Windows.');
const win = process.env.WINDIR || 'C:\\Windows';
const framework = path.join(win, 'Microsoft.NET', 'Framework64', 'v4.0.30319');
const speechDir = path.join(win, 'Microsoft.NET', 'assembly', 'GAC_MSIL', 'System.Speech');
const speech = fs.readdirSync(speechDir).map(d => path.join(speechDir, d, 'System.Speech.dll')).find(f => fs.existsSync(f));
if (!speech) throw new Error('System.Speech from .NET Framework 4.x is required.');
const refs = ['System.Web.Extensions.dll', 'System.Windows.Forms.dll', 'System.Drawing.dll', speech,
  ...['UIAutomationClient.dll', 'UIAutomationTypes.dll', 'WindowsBase.dll'].map(f => path.join(framework, 'WPF', f))];
const source = path.resolve('native/ArisHands.cs');
const result = spawnSync(path.join(framework, 'csc.exe'), ['/nologo', '/target:exe',
  '/out:' + path.resolve('native/ArisHands.exe'), ...refs.map(r => '/reference:' + r), source], { stdio: 'inherit', windowsHide: true });
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status || 1);
