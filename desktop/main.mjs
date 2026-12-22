// DropHound for Windows: runs the same miner as the Docker image, on this PC.
// - data in %LOCALAPPDATA%\DropHound (settings, history, the browser profile, a log)
// - the dashboard only on 127.0.0.1, opened in its own window without a password
// - streams play in the PC's own Edge (or Chrome), in a window kept off screen
// - an icon by the clock (DropHoundTray.exe) with Open, Pause, Start with Windows, Quit
// Built into DropHound.exe by build.mjs; `node desktop/main.mjs` runs it unbundled.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { Updates } from './update.mjs';

// Wrapped in a function: the exe runs this as CommonJS, which has no top-level await.
async function main() {
  const DATA = process.env.DROPHOUND_DATA || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'DropHound');
  const BIN = path.join(DATA, 'app');
  const background = process.argv.includes('--background');
  fs.mkdirSync(BIN, { recursive: true });

  // ---- log to a file: the exe has no console window ----
  const LOG = path.join(DATA, 'drophound.log');
  try { if (fs.statSync(LOG).size > 5e6) fs.renameSync(LOG, LOG + '.old'); } catch {}
  const logStream = fs.createWriteStream(LOG, { flags: 'a' });
  const toLog = (...a) => logStream.write(`${new Date().toISOString()} ${a.map((x) => (typeof x === 'string' ? x : x instanceof Error ? x.stack : JSON.stringify(x))).join(' ')}\n`);
  for (const k of ['log', 'info', 'warn', 'error']) console[k] = toLog;
  process.on('uncaughtException', (e) => toLog('uncaught', e));
  process.on('unhandledRejection', (e) => toLog('unhandled', e));

  // ---- files that travel inside the exe ----
  let sea = null;
  try { sea = (await import('node:sea')).default; if (!sea.isSea()) sea = null; } catch {}
  const devRoot = path.dirname(path.dirname(path.resolve(process.argv[1] || '.')));
  const asset = (name, devPath) => (sea ? Buffer.from(sea.getAsset(name)) : fs.readFileSync(path.join(devRoot, devPath)));
  function unpack(name, devPath) {
    const target = path.join(BIN, name), data = asset(name, devPath);
    let same = false;
    try { same = fs.readFileSync(target).equals(data); } catch {}
    if (!same) fs.writeFileSync(target, data);
    return target;
  }
  const publicDir = path.join(BIN, 'public');
  fs.mkdirSync(publicDir, { recursive: true });
  fs.writeFileSync(path.join(publicDir, 'index.html'), asset('index.html', 'public/index.html'));
  const trayExe = unpack('DropHoundTray.exe', 'desktop/out/DropHoundTray.exe');
  const iconFile = unpack('drophound.ico', 'desktop/assets/drophound.ico');

  const EDGE = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe'];
  const CHROME = [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Google/Chrome/Application/chrome.exe'),
  ];
  // Chrome if it's installed (most people's own browser), otherwise Edge, which every Windows has.
  const browserExe = [...CHROME, ...EDGE].find((p) => fs.existsSync(p));
  const browserName = browserExe && /chrome\.exe$/i.test(browserExe) ? 'chrome' : 'edge';

  // ---- one DropHound at a time: a second start just opens the dashboard ----
  const INSTANCE = path.join(DATA, 'instance.json');
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const healthy = (port) => new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/healthz', timeout: 2000 }, (res) => { res.resume(); resolve(res.statusCode === 200); });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
  try {
    const prev = JSON.parse(fs.readFileSync(INSTANCE, 'utf8'));
    if (prev.pid !== process.pid && alive(prev.pid) && (await healthy(prev.port))) {
      openDashboard(prev.port, prev.token);
      setTimeout(() => process.exit(0), 500);
      await new Promise(() => {});
    }
  } catch {}

  const freePort = (port) => new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
  });


  const token = crypto.randomBytes(24).toString('base64url');
  Object.assign(process.env, {
    DATA_DIR: DATA,
    PUBLIC_DIR: publicDir,
    HOST: '127.0.0.1',
    PORT: String((await freePort(18580)) ? 18580 : 0),
    DASHBOARD_AUTH: 'local',
    DASHBOARD_TOKEN: token,
    DH_DESKTOP: '1',
    ...(browserExe ? { CHROME_PATH: browserExe } : {}),
    // One profile per browser: Chrome and Edge can't share one.
    BROWSER_PROFILE: path.join(DATA, browserName === 'chrome' ? 'browser-chrome' : 'browser'),
    // Off every screen, so it never gets in the way; the tray takes it off the taskbar too.
    BROWSER_ARGS: '--window-position=-30000,-30000 --window-size=1280,720',
  });

  const { miner, server, shutdown } = await import('../src/server.js');
  if (!server.listening) await new Promise((r) => server.once('listening', r));
  const port = server.address().port;
  fs.writeFileSync(INSTANCE, JSON.stringify({ pid: process.pid, port, token }));
  toLog(`DropHound started on 127.0.0.1:${port}${browserExe ? ` with ${path.basename(browserExe)}` : ' (no Edge or Chrome found)'}`);

  function openDashboard(p = port, k = token) {
    const url = `http://127.0.0.1:${p}/open?k=${encodeURIComponent(k)}`;
    const app = [...CHROME, ...EDGE].find((e) => fs.existsSync(e));
    if (app) {
      // An app window with its own profile, so it looks like a program and keeps its size.
      // Started through cmd, so the tray never mistakes it for the miner's (hidden) browser.
      const args = [app, `--app=${url}`, `--user-data-dir=${path.join(DATA, /chrome\.exe$/i.test(app) ? 'window-chrome' : 'window')}`, '--window-size=1320,880', '--no-first-run', '--no-default-browser-check'];
      spawn('cmd.exe', ['/d /c start ""', ...args.map((x) => `"${x}"`)], { detached: true, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: true }).unref();
    } else {
      spawn('rundll32.exe', ['url.dll,FileProtocolHandler', url], { detached: true, stdio: 'ignore' }).unref();
    }
  }

  // ---- a newer version on GitHub: told by the tray and the dashboard ----
  const version = typeof DH_VERSION === 'string' ? DH_VERSION : JSON.parse(fs.readFileSync(path.join(devRoot, 'package.json'), 'utf8')).version;
  const updates = new Updates({
    current: version, file: path.join(DATA, 'update.json'), log: toLog,
    onNew: (up) => {
      const da = miner.settings.lang !== 'en';
      toTray(`update ${up.version}`);
      toTray(da ? `updateballoon DropHound ${up.version} er klar|Du har ${up.current}. Klik her for at hente den nye.` : `updateballoon DropHound ${up.version} is out|You have ${up.current}. Click here to get the new one.`);
    },
  });
  Object.defineProperty(miner, 'update', { get: () => updates.available }); // for the dashboard
  function openUpdate() {
    const url = updates.available?.url;
    if (url) spawn('rundll32.exe', ['url.dll,FileProtocolHandler', url], { detached: true, stdio: 'ignore' }).unref();
  }

  // ---- the tray icon ----
  let tray = null, quitting = false;
  const toTray = (line) => { try { tray?.stdin.write(line.replace(/[\r\n]/g, ' ') + '\n'); } catch {} };
  function startTray() {
    tray = spawn(trayExe, [iconFile, process.execPath], { stdio: ['pipe', 'pipe', 'ignore'] });
    readline.createInterface({ input: tray.stdout }).on('line', (cmd) => {
      if (cmd === 'open') openDashboard();
      else if (cmd === 'pause') miner.updateSettings({ running: false });
      else if (cmd === 'resume') miner.updateSettings({ running: true });
      else if (cmd === 'update') openUpdate();
      else if (cmd === 'quit') quit();
    });
    tray.on('exit', () => { tray = null; if (!quitting) setTimeout(startTray, 3000); });
    tray.stdin.on('error', () => {});
    last = {};
    pushState();
  }
  let last = {};
  function pushState() {
    let st;
    try { st = miner.snapshot(); } catch { return; }
    const w = st.watching, s = st.settings;
    const game = w?.game?.name || '';
    const tip = w?.channel ? `DropHound · ${w.channel.displayName}${game ? ` · ${game}` : ''}` : `DropHound · ${st.status || ''}`;
    const next = { tip, paused: s.running ? '0' : '1', awake: s.running && w?.channel ? '1' : '0', lang: s.lang === 'en' ? 'en' : 'da', update: updates.available?.version || '' };
    for (const [k, v] of Object.entries(next)) if (last[k] !== v) toTray(`${k} ${v}`);
    last = next;
  }
  setInterval(pushState, 5000).unref();
  // Login on the PC: the miner shows its browser while Twitch's activation page is open there.
  miner.desktop = (what) => toTray(what === 'showBrowser' ? 'browser 1' : what === 'hideBrowser' ? 'browser 0' : what);
  startTray();
  updates.start();

  async function quit() {
    if (quitting) return;
    quitting = true;
    toLog('Quitting');
    toTray('quit');
    setTimeout(() => process.exit(0), 20_000).unref(); // never hang on the way out
    try { await shutdown(); } catch (e) { toLog(e); }
    try { fs.rmSync(INSTANCE, { force: true }); } catch {}
    process.exit(0);
  }
  process.on('SIGINT', quit);

  // First start, or not signed in yet: show the dashboard. From "Start with Windows": stay in the tray.
  if (!background || !miner.store.token) openDashboard();
}
main().catch((e) => { try { console.error(e); } catch {} process.exit(1); });
