// Builds dist/DropHound.exe: Node's own runtime with DropHound bundled inside (a Node
// "single executable application"), plus the tray helper, the icon and the dashboard.
// Run on Windows from this folder:  npm install  &&  npm run build
// Needs: Node 22+ (the exe uses this Node), the parent folder's npm install (playwright-core),
// and the .NET Framework 4 C# compiler that ships with Windows (for the tray helper).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';
import * as ResEdit from 'resedit';
import { inject } from 'postject';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.dirname(here);
const out = path.join(here, 'out'), dist = path.join(here, 'dist');
fs.mkdirSync(out, { recursive: true });
fs.mkdirSync(dist, { recursive: true });
const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version || '1.0.0';
const step = (s) => console.log(`\n> ${s}`);

step('Compiling the tray helper');
const csc = path.join(process.env.WINDIR || 'C:/Windows', 'Microsoft.NET/Framework64/v4.0.30319/csc.exe');
execFileSync(csc, ['-nologo', '-target:winexe', '-optimize+', `-out:${path.join(out, 'DropHoundTray.exe')}`,
  `-win32icon:${path.join(here, 'assets', 'drophound.ico')}`, '-r:System.Windows.Forms.dll', '-r:System.Drawing.dll',
  path.join(here, 'tray', 'DropHoundTray.cs')], { stdio: 'inherit' });

step('Bundling DropHound into one file');
await esbuild.build({
  entryPoints: [path.join(here, 'main.mjs')],
  outfile: path.join(out, 'drophound.cjs'),
  bundle: true, platform: 'node', format: 'cjs', target: 'node22',
  // Parts of Playwright that a Chromium launch never loads.
  external: ['chromium-bidi/*', 'electron'],
  nodePaths: [path.join(root, 'node_modules')],
  define: { DH_VERSION: JSON.stringify(version) },
  logLevel: 'error',
});

step('Packing the app blob');
const seaConfig = path.join(out, 'sea-config.json');
fs.writeFileSync(seaConfig, JSON.stringify({
  main: path.join(out, 'drophound.cjs'),
  output: path.join(out, 'drophound.blob'),
  disableExperimentalSEAWarning: true,
  useCodeCache: false,
  assets: {
    'index.html': path.join(root, 'public', 'index.html'),
    'DropHoundTray.exe': path.join(out, 'DropHoundTray.exe'),
    'drophound.ico': path.join(here, 'assets', 'drophound.ico'),
  },
}, null, 2));
execFileSync(process.execPath, ['--experimental-sea-config', seaConfig], { stdio: 'inherit' });

step('Making DropHound.exe');
const exe = path.join(dist, process.env.EXE_NAME || 'DropHound.exe');
fs.copyFileSync(process.execPath, exe);
await inject(exe, 'NODE_SEA_BLOB', fs.readFileSync(path.join(out, 'drophound.blob')), {
  sentinelFuse: 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
});

// Icon and file details. Node's signature no longer fits once the exe is changed, so it goes.
const pe = ResEdit.NtExecutable.from(fs.readFileSync(exe), { ignoreCert: true });
const res = ResEdit.NtExecutableResource.from(pe);
const ico = ResEdit.Data.IconFile.from(fs.readFileSync(path.join(here, 'assets', 'drophound.ico')));
ResEdit.Resource.IconGroupEntry.replaceIconsForResource(res.entries, 1, 1033, ico.icons.map((i) => i.data));
const [vi] = ResEdit.Resource.VersionInfo.fromEntries(res.entries);
const [a, b, c] = version.split('.').map((n) => Number(n) || 0);
vi.setFileVersion(a, b, c, 0, 1033);
vi.setProductVersion(a, b, c, 0, 1033);
vi.setStringValues({ lang: 1033, codepage: 1200 }, {
  FileDescription: 'DropHound', ProductName: 'DropHound', CompanyName: '', InternalName: 'DropHound',
  OriginalFilename: 'DropHound.exe', LegalCopyright: 'MIT License', FileVersion: version, ProductVersion: version,
});
vi.outputToResourceEntries(res.entries);
res.outputResource(pe);
fs.writeFileSync(exe, Buffer.from(pe.generate()));

// A Windows (GUI) program, not a console one: no black window next to the tray icon.
const buf = fs.readFileSync(exe);
const peAt = buf.readUInt32LE(0x3c);
buf.writeUInt16LE(2, peAt + 0x5c); // IMAGE_SUBSYSTEM_WINDOWS_GUI
fs.writeFileSync(exe, buf);

console.log(`\nDone: ${exe} (${(fs.statSync(exe).size / 1048576).toFixed(1)} MB)`);
