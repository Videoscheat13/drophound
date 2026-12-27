// A real Chromium that plays the stream. Twitch only credits watch time from a real
// player, so this does the watching; everything else stays in the lightweight API client.
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';

const CANDIDATES = [
  process.env.CHROME_PATH,
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
];

// Overlays that stop playback until clicked (mature-content warnings and similar).
const GATE_BUTTONS = [
  '[data-a-target="content-classification-gate-overlay-start-watching-button"]',
  '[data-a-target="player-overlay-mature-accept"]',
  '[data-a-target="player-overlay-click-handler"][aria-label*="Play" i]',
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Rejects if `p` hasn't settled in `ms`: a crashed or hung tab must never block the miner. */
export const within = (p, ms, what) => {
  let tm;
  return Promise.race([p, new Promise((_, rej) => { tm = setTimeout(() => rej(new Error(`${what} timed out`)), ms); })])
    .finally(() => clearTimeout(tm));
};
const RELOAD_MS = 3 * 3600_000; // a long-open Twitch tab keeps growing: reopen it this often

export class Browser {
  constructor({ dataDir, log }) {
    this.profile = process.env.BROWSER_PROFILE || path.join(dataDir, 'browser');
    this.log = log;
    this.ctx = null;
    this.page = null;
    this.channel = null;
    this.loadedAt = 0;
    this.lastTime = -1;
    this.screenshot = null;
    this.starting = null;
    this.onEvent = null;          // (event) => void, for predictions / moments / points seen by the page
    this.wsInfo = { sockets: 0, frames: 0, events: 0 };
  }

  /**
   * The Twitch page itself subscribes to live events (predictions, moments, points) for the
   * channel it shows. We only read those frames; nothing is sent.
   */
  /** Diagnostics: which kinds of frames arrive (host, message type, topic name), never their content. */
  noteKind(url, raw) {
    let k;
    try {
      const m = JSON.parse(raw);
      const topic = m.data?.topic || m.notification?.subscription?.id || '';
      let inner = '';
      const text = m.data?.message || m.notification?.pubsub;
      if (typeof text === 'string') { try { inner = JSON.parse(text).type || ''; } catch {} }
      k = `${new URL(url).host} ${m.type || '?'} ${String(topic).replace(/[.\d]+$/, '')} ${inner}`.trim();
    } catch { k = `${(() => { try { return new URL(url).host; } catch { return '?'; } })()} non-json`; }
    const kinds = (this.wsInfo.kinds ||= {});
    if (Object.keys(kinds).length < 40 || kinds[k]) kinds[k] = (kinds[k] || 0) + 1;
  }

  hookSockets(page) {
    page.on('websocket', (ws) => {
      this.wsInfo.sockets++;
      ws.on('framereceived', (f) => {
        this.wsInfo.frames++;
        if (typeof f.payload !== 'string' || f.payload.length > 200_000) return;
        this.noteKind(ws.url(), f.payload);
        if (!/event-|moment|points-earned|claim-available|drop-progress|drop-claim/.test(f.payload)) return;
        for (const ev of parseFrame(f.payload)) {
          this.wsInfo.events++;
          try { this.onEvent?.(ev); } catch {}
        }
      });
    });
  }

  /** Live events, plus a flag when the tab crashes (usually out of memory on a busy stream). */
  hookPage(page) {
    this.hookSockets(page);
    this.crashed = false;
    page.on('crash', () => {
      if (page !== this.page) return;
      this.crashed = true;
      this.log('The server browser tab crashed (probably out of memory); opening a fresh tab');
    });
  }

  /** Replaces the watching tab with a new one (after a crash or a hang). */
  async freshPage() {
    if (!this.ctx) return;
    const old = this.page;
    this.page = null;
    this.channel = null;
    if (old) within(old.close(), 10_000, 'closing the old tab').catch(() => {});
    this.page = await within(this.ctx.newPage(), 20_000, 'opening a tab');
    this.hookPage(this.page);
  }

  get running() { return !!this.ctx; }

  executable() {
    const found = CANDIDATES.find((p) => p && fs.existsSync(p));
    if (!found) throw new Error('No Chromium/Chrome found. Set CHROME_PATH to its executable.');
    return found;
  }

  async start() {
    if (this.ctx) return;
    if (this.starting) return this.starting;
    this.starting = (async () => {
      fs.mkdirSync(this.profile, { recursive: true });
      // A restarted container has a new hostname, so Chromium would treat the old lock as
      // "profile in use on another computer" and refuse to start. Only we use this profile.
      for (const f of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
        try { fs.rmSync(path.join(this.profile, f), { force: true }); } catch {}
      }
      const ctx = await chromium.launchPersistentContext(this.profile, {
        executablePath: this.executable(),
        headless: process.env.HEADLESS === 'true',
        viewport: { width: 1280, height: 720 },
        args: [
          '--mute-audio',
          '--autoplay-policy=no-user-gesture-required',
          '--no-first-run',
          '--no-default-browser-check',
          '--disable-dev-shm-usage',
          '--disable-background-timer-throttling',
          '--disable-renderer-backgrounding',
          '--disable-backgrounding-occluded-windows',
          // Extra flags from the environment, e.g. the Windows app opens the window off screen.
          ...(process.env.BROWSER_ARGS || '').split(' ').filter(Boolean),
        ],
      });
      // Lowest quality to save bandwidth and CPU; skip the mature-content prompt.
      await ctx.addInitScript(() => {
        try {
          localStorage.setItem('video-quality', JSON.stringify({ default: '160p30' }));
          localStorage.setItem('mature', 'true');
        } catch {}
      });
      ctx.on('close', () => { this.ctx = null; this.page = null; this.channel = null; });
      this.ctx = ctx;
      this.page = ctx.pages()[0] || (await ctx.newPage());
      this.hookPage(this.page);
      this.log('Server browser started');
    })();
    try { await this.starting; } finally { this.starting = null; }
  }

  async stop() {
    const ctx = this.ctx;
    this.ctx = null;
    this.page = null;
    this.channel = null;
    if (ctx) {
      await within(ctx.close(), 30_000, 'closing the browser').catch(() => {});
      this.log('Server browser stopped');
    }
  }

  /** Signs the browser in by setting Twitch's auth-token cookie (pasted by the user). */
  async setAuthToken(token) {
    await this.start();
    await this.ctx.clearCookies();
    await this.ctx.addCookies([{
      name: 'auth-token',
      value: token,
      domain: '.twitch.tv',
      path: '/',
      secure: true,
      sameSite: 'Lax',
      expires: Math.floor(Date.now() / 1000) + 365 * 86400,
    }]);
    this.channel = null;
  }

  async signOut() {
    await this.start();
    await this.ctx.clearCookies();
    await this.page.goto('about:blank').catch(() => {});
    this.channel = null;
  }

  /**
   * Windows app: opens Twitch's device activation page in its own tab with the code filled
   * in, so the user (already signed in here) only presses Activate and Authorize.
   */
  async openActivateTab(code) {
    await this.start();
    await this.closeActivateTab();
    const page = await within(this.ctx.newPage(), 20_000, 'opening a tab');
    this.activatePage = page;
    await page.goto(`https://www.twitch.tv/activate?device-code=${encodeURIComponent(code)}`, { waitUntil: 'domcontentloaded', timeout: 60_000 }).catch(() => {});
    await page.bringToFront().catch(() => {});
    const input = page.locator('input[type="text"]').first();
    if (await input.waitFor({ timeout: 15_000 }).then(() => true, () => false) && !(await input.inputValue().catch(() => ''))) {
      await input.fill(code).catch(() => {});
    }
  }

  async closeActivateTab() {
    const p = this.activatePage;
    this.activatePage = null;
    if (p && !p.isClosed()) await within(p.close(), 10_000, 'closing the tab').catch(() => {});
  }

  async hasAuthCookie() {
    await this.start();
    return (await this.ctx.cookies('https://www.twitch.tv')).some((c) => c.name === 'auth-token' && c.value);
  }

  /**
   * Keeps the channel open and playing. Returns { playing, loading, signedIn, note }.
   * Call it every ~20 s.
   */
  async watch(login, { chests = true } = {}) {
    await this.start();
    if (this.crashed || !this.page || this.page.isClosed()) await this.freshPage();
    if (this.channel === login && Date.now() - this.loadedAt > RELOAD_MS) this.channel = null; // reopen to free memory
    const page = this.page;
    if (this.channel !== login || !page.url().toLowerCase().includes(`twitch.tv/${login.toLowerCase()}`)) {
      try {
        await page.goto(`https://www.twitch.tv/${encodeURIComponent(login)}`, { waitUntil: 'domcontentloaded', timeout: 60_000 });
      } catch (e) {
        if (/crash|closed/i.test(e.message)) this.crashed = true; // our tab broke, not the channel
        throw e;
      }
      this.channel = login;
      this.loadedAt = Date.now();
      this.showMore = 0;
      this.lastTime = -1;
    }
    await page.bringToFront().catch(() => {}); // keep the stream the visible tab
    for (const sel of GATE_BUTTONS) {
      const btn = page.locator(sel).first();
      if (await btn.isVisible().catch(() => false)) await btn.click({ timeout: 3000 }).catch(() => {});
    }
    await this.rejectCookies(page);

    // Followed channels in the sidebar: press "Show more" (a few times per page load) so every
    // live followed channel is listed, with its "Watch Streak" line.
    if (Date.now() - this.loadedAt > 20_000 && (this.showMore || 0) < 8) {
      const more = page.locator('[data-a-target="side-nav-show-more-button"]').first();
      if (await more.isVisible().catch(() => false)) {
        await more.click({ timeout: 3000 }).catch(() => {});
        this.showMore = (this.showMore || 0) + 1;
      } else this.showMore = 8; // all shown (or no sidebar)
    }

    // Channel points: the bonus chest appears every ~15 min of watching.
    let chestClaimed = false;
    if (chests) {
      const chest = page.locator('.community-points-summary button[aria-label*="Claim Bonus" i], button[aria-label="Claim Bonus"]').first();
      if (await chest.isVisible().catch(() => false)) {
        chestClaimed = await chest.click({ timeout: 3000 }).then(() => true).catch(() => false);
      }
    }

    const v = await within(page.evaluate(() => {
      const video = document.querySelector('video');
      const signedOut = !!document.querySelector('[data-a-target="login-button"]');
      const points = document.querySelector('[data-test-selector="copo-balance-string"]')?.textContent?.trim() || null;
      // Twitch's sidebar shows "Watch Streak N" under followed channels: read them per channel.
      const streaks = {};
      document.querySelectorAll('a[href^="/"]').forEach((a) => {
        const m = /watch\s*streak\D{0,4}(\d{1,4})/i.exec(a.textContent || '');
        if (!m) return;
        const l = (a.getAttribute('href') || '').slice(1).split(/[/?#]/)[0].toLowerCase();
        if (/^[a-z0-9_]{2,25}$/.test(l)) streaks[l] = +m[1];
      });
      if (!video) return { found: false, signedOut, points, streaks };
      if (video.paused) video.play().catch(() => {});
      return { found: true, signedOut, points, streaks, t: video.currentTime, paused: video.paused };
    }), 15_000, 'reading the player').catch((e) => {
      if (/timed out|crash|closed/i.test(e.message)) this.crashed = true; // a hung tab: replace it next time
      return { found: false, signedOut: false, points: null, broken: e.message };
    });

    await this.capture();
    const loading = Date.now() - this.loadedAt < 45_000;
    const base = { loading, signedIn: !v.signedOut, points: v.points, streaks: v.streaks || {}, chestClaimed };
    if (v.broken) return { ...base, playing: false, broken: true, note: `server browser tab: ${v.broken}` };
    if (!v.found) return { ...base, playing: false, note: 'no video player on the page' };
    const playing = v.t > this.lastTime && !v.paused;
    this.lastTime = v.t;
    return { ...base, playing, note: playing ? '' : 'video is not playing' };
  }

  /**
   * Reads the full drop campaign list the way twitch.tv/drops/campaigns loads it.
   * Twitch hides this list from app clients, but the real site gets it.
   */
  async fetchCampaignList() {
    await this.start();
    const page = await this.ctx.newPage();
    // The page sends many batched GQL calls; take the campaign list from whichever answer carries it.
    const ops = new Set();
    let found = null;
    let blocked = null;
    let done;
    const ready = new Promise((r) => { done = r; });
    page.on('response', async (r) => {
      if (found || !r.url().startsWith('https://gql.twitch.tv/gql')) return;
      try {
        const reqs = [].concat(JSON.parse(r.request().postData() || '[]'));
        for (const q of reqs) if (q?.operationName) ops.add(q.operationName);
        const parts = [].concat(await r.json());
        const i = reqs.findIndex((q) => q?.operationName === 'ViewerDropsDashboard');
        if (i >= 0 && !Array.isArray(parts[i]?.data?.currentUser?.dropCampaigns)) {
          const code = parts[i]?.errors?.[0]?.extensions?.code || parts[i]?.errors?.[0]?.message || 'no list';
          blocked = String(code); done();
        }
        for (const part of parts) {
          const list = part?.data?.currentUser?.dropCampaigns;
          if (Array.isArray(list)) { found = list; done(); return; }
        }
      } catch {}
    });
    try {
      await page.goto('https://www.twitch.tv/drops/campaigns', { waitUntil: 'domcontentloaded', timeout: 60_000 });
      await this.rejectCookies(page).catch(() => {});
      await Promise.race([ready, new Promise((r) => setTimeout(r, 40_000))]);
      if (!found) this.log(blocked
        ? `Twitch won't show the full campaign list to the server browser (${blocked}); using the campaigns found through your games instead`
        : `Campaign list not found on twitch.tv (calls seen: ${[...ops].join(', ').slice(0, 300)})`);
      return found;
    } finally {
      await page.close().catch(() => {});
    }
  }

  /** Answers Twitch's EU cookie banner with "Reject" (non-essential cookies off), as the owner chose. */
  async rejectCookies(page) {
    const banner = page.getByText('Cookies and Advertising Choices', { exact: false }).first();
    if (!(await banner.isVisible().catch(() => false))) return;
    const reject = page.getByRole('button', { name: /^reject$/i }).first();
    if (await reject.isVisible().catch(() => false)) {
      await reject.click({ timeout: 3000 }).then(() => this.log('Rejected non-essential cookies on Twitch\'s cookie banner')).catch(() => {});
    }
  }

  async capture() {
    if (!this.page) return;
    try { this.screenshot = await this.page.screenshot({ type: 'jpeg', quality: 55, timeout: 10_000 }); } catch {}
  }

  async idle() {
    if (this.page && this.channel) {
      await within(this.page.goto('about:blank'), 20_000, 'clearing the tab').catch(() => { this.crashed = true; });
      this.channel = null;
      await this.capture();
    }
  }

  /**
   * Opens the drops inventory in a second tab and presses the "Claim Now" buttons.
   * Returns { clicked, rejected }; stops once Twitch has refused a few (more clicking doesn't help).
   */
  async claimAll(names = [], keepOthers = false) {
    await this.start();
    const page = await this.ctx.newPage();
    let clicked = 0;
    let rejected = 0;
    page.on('response', async (res) => {
      if (!res.url().startsWith('https://gql.twitch.tv/')) return;
      try { if (claimRefused(await res.json())) rejected++; } catch {}
    });
    try {
      await page.goto('https://www.twitch.tv/drops/inventory', { waitUntil: 'domcontentloaded', timeout: 60_000 });
      await page.getByRole('button', { name: /claim now/i }).first().waitFor({ timeout: 20_000 }).catch(() => {});
      // Mark the "Claim Now" buttons whose own card names one of the wanted rewards.
      const marked = await page.evaluate((want) => {
        const isClaim = (b) => /claim now/i.test(b.textContent || '');
        let n = 0;
        for (const b of document.querySelectorAll('button')) {
          if (!isClaim(b)) continue;
          for (let el = b.parentElement; el; el = el.parentElement) {
            if ([...el.querySelectorAll('button')].filter(isClaim).length > 1) break; // left this card
            const txt = (el.textContent || '').toLowerCase();
            if (want.some((w) => w && txt.includes(w))) { b.setAttribute('data-dh-claim', '1'); n++; break; }
          }
        }
        return n;
      }, names.map((x) => String(x).toLowerCase())).catch(() => 0);
      // No card matched (Twitch shows another name): claim everything, unless some must stay unclaimed.
      if (!marked && keepOthers) return { clicked, rejected };
      const buttons = marked ? page.locator('button[data-dh-claim]') : page.getByRole('button', { name: /claim now/i });
      for (let i = 0; i < 20 && rejected < MAX_REFUSED; i++) {
        const btn = buttons.first();
        if (!(await btn.isVisible().catch(() => false))) break;
        await btn.click({ timeout: 5000 });
        if (marked) await btn.evaluate((b) => b.removeAttribute('data-dh-claim')).catch(() => {}); // next marked one
        clicked++;
        await sleep(3000);
      }
    } finally {
      await page.close().catch(() => {});
      await this.page?.bringToFront().catch(() => {}); // a background tab stops counting on Twitch
    }
    return { clicked, rejected };
  }
}

const MAX_REFUSED = 2;
/** True when Twitch's own page got a "failed integrity check" back for a claim. */
export function claimRefused(json) {
  return [].concat(json).some((x) => /ClaimDropRewards/i.test(x?.extensions?.operationName || '') &&
    (x.errors || []).some((e) => e?.extensions?.code === 'IntegrityCheckFailed' || /integrity/i.test(e?.message || '')));
}

/** Turns a PubSub or Hermes websocket frame into [{ topic, type, data }]. */
export function parseFrame(raw) {
  const out = [];
  let msg;
  try { msg = JSON.parse(raw); } catch { return out; }
  const inner = [];
  if (msg?.type === 'MESSAGE' && typeof msg.data?.message === 'string') inner.push([msg.data.topic || '', msg.data.message]);
  if (msg?.type === 'notification' && typeof msg.notification?.pubsub === 'string') inner.push([msg.notification.subscription?.id || '', msg.notification.pubsub]);
  for (const [topic, text] of inner) {
    let m;
    try { m = JSON.parse(text); } catch { continue; }
    if (!m || typeof m.type !== 'string') continue;
    const data = m.data || {};
    let kind = null;
    if (data.event && Array.isArray(data.event.outcomes)) kind = 'prediction';
    else if (/moment/i.test(topic) || data.moment_id || data.momentID) kind = 'moment';
    else if (m.type === 'points-earned' || m.type === 'claim-available') kind = 'points';
    else if (m.type === 'drop-progress' || m.type === 'drop-claim') kind = 'drop';
    if (kind) out.push({ kind, topic, type: m.type, data });
  }
  return out;
}
