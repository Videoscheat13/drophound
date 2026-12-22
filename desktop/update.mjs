// Tells the user when a newer DropHound.exe is out: asks GitHub for the latest release once a day.
// It only tells; nothing is downloaded or replaced. The request carries nothing about the user.
import fs from 'node:fs';

const REPO = 'Videoscheat13/drophound';
const DAY = 24 * 3600_000;

/** "v1.2.3" or "1.2.3" -> [1, 2, 3]; null for anything else. */
const parts = (v) => { const m = /^v?(\d{1,5})\.(\d{1,5})\.(\d{1,5})$/.exec(String(v || '')); return m && m.slice(1).map(Number); };

/** Is version a newer than version b? */
export function newer(a, b) {
  const x = parts(a), y = parts(b);
  if (!x || !y) return false;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
}

/** The latest released version that has a finished DropHound.exe, or null. */
export async function latestRelease(fetcher = fetch) {
  const res = await fetcher(`https://api.github.com/repos/${REPO}/releases/latest`, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'DropHound' },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
  const r = await res.json();
  const v = parts(r.tag_name);
  const exe = (r.assets || []).some((a) => a.name === 'DropHound.exe' && a.state === 'uploaded');
  return v && exe ? v.join('.') : null;
}

export class Updates {
  /** file: remembers the last check and which version the user was told about. onNew(update): tell them. */
  constructor({ current, file, onNew = () => {}, log = () => {}, fetcher }) {
    Object.assign(this, { current, file, onNew, log, fetcher });
    this.state = {};
    try { this.state = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch {}
  }

  /** { version, current, url } when there is a newer version, otherwise null. */
  get available() {
    const version = this.state.latest;
    // The link is built here, not taken from the answer, so it can only lead to our own releases.
    return newer(version, this.current) ? { version, current: this.current, url: `https://github.com/${REPO}/releases/tag/v${parts(version).join('.')}` } : null;
  }

  async check(now = Date.now()) {
    const age = now - (this.state.checkedAt || 0);
    if (age < 0 || age >= DAY) {
      try {
        const latest = await latestRelease(this.fetcher);
        this.state.checkedAt = now;
        if (latest) this.state.latest = latest;
      } catch (e) { this.log(`Couldn't check for a new version: ${e.message}`); } // offline: the next hour tries again
    }
    const up = this.available;
    if (up && this.state.told !== up.version) { // tell once per version; the menu and dashboard keep showing it
      this.state.told = up.version;
      this.log(`DropHound ${up.version} is out (this is ${up.current})`);
      this.onNew(up);
    }
    try { fs.writeFileSync(this.file, JSON.stringify(this.state)); } catch {}
    return up;
  }

  /** Looks every hour whether a day has passed, so a PC that sleeps or was offline still gets its check. */
  start() {
    setTimeout(() => this.check(), 20_000).unref();
    setInterval(() => this.check(), 3600_000).unref();
  }
}
