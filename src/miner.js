import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Twitch, AuthError } from './twitch.js';
import { Browser, within } from './browser.js';
import { Discord } from './discord.js';
import { ChatWatcher } from './chat.js';
import { DiscordBot } from './discordbot.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t = (s) => (s ? Date.parse(s) : NaN);
const endOf = (s) => (Number.isFinite(t(s)) ? t(s) : Infinity);

const WATCH_INTERVAL = 20_000;          // check on the server browser every 20 s
const CLAIM_RETRY_MS = 10 * 60_000;     // wait before retrying a drop that didn't claim
const CLAIM_REFUSED_MS = 3 * 3600_000;  // Twitch refused to let us claim: leave those drops alone this long
const CLAIM_NOW_GAP_MS = 60_000;        // shortest time between two presses of "Claim now"
const CLAIM_MANUAL_AFTER = 3;           // failed attempts before a drop is listed as "claim manually"
const INVENTORY_INTERVAL = 5 * 60_000;  // re-read progress / campaigns
const CAMPAIGN_LIST_INTERVAL = 30 * 60_000; // re-read the full campaign list via the browser
const DISCOVER_INTERVAL = 30 * 60_000;  // look up drops for the games we care about
const WIDE_INTERVAL = 15 * 60_000;      // scan Twitch's categories for other campaigns (when the full list is blocked)
const PROBE_MS = 10 * 60_000;           // how long to try a new campaign before deciding the game isn't linked
const PROBE_FAIL_MS = 24 * 3600_000;    // then leave that game alone this long
const BAD_CHANNEL_MS = 10 * 60_000;     // skip a channel that kept failing
const NO_PROGRESS_MS = 15 * 60_000;     // give up on a campaign that isn't progressing...
const STALL_MS = 60 * 60_000;           // ...for this long
const CHANNEL_STALL_MS = 8 * 60_000;    // minutes stuck on one channel: try another channel first
const SKIP_GAME_MS = 6 * 3600_000;      // "skip this game" lasts this long
const SAVE_EVERY_MS = 60_000;
const CARD_EVERY_TICKS = 15;            // Discord status card every ~5 minutes
const STUCK_MS = 30 * 60_000;           // nothing playing this long while it should → restart the browser
const STEP_LIMIT_MS = 10 * 60_000;      // one loop step taking longer than this means it hangs: restart the miner
const WATCH_CALL_MS = 2 * 60_000;       // the browser gets this long to report on the stream
const BROWSER_FAILS = 3;                // tab crashes in a row before the whole browser is restarted
const SWITCH_LAG_MS = 15 * 60_000;      // Twitch keeps crediting the previous channel for a while after a switch
const PHANTOM_SKIP_H = [6, 24, 72];     // minutes going to a hidden drop: skip the campaign this long, longer each time
const PHANTOM_FORGET_MS = 30 * 86_400_000; // ...and start over when it hasn't happened for this long
const ELSEWHERE_MIN = 2;                // minutes another channel must gain before it counts as another device watching
const ELSEWHERE_FRESH_MS = 3 * 60_000;  // ...and how recent a gain must be to hold off on giving up
const PLAN_SWITCH_MS = 3 * 60_000;      // planner: time lost on each switch to a new campaign
const PLAN_WARN_MS = 12 * 3600_000;     // planner: repeat a "won't make it" warning at most this often
const PLAN_DETOUR_MIN = 60;             // planner: a campaign this short may go ahead of your list when no drop is lost by it
const DROP_TYPES = ['item', 'badge', 'emote', 'other'];
const BET_STRATEGIES = ['SMART', 'MOST_VOTED', 'HIGH_ODDS', 'PERCENTAGE', 'VALUE'];
const typeOf = (distributionType) => ({ DIRECT_ENTITLEMENT: 'item', BADGE: 'badge', EMOTE: 'emote' }[distributionType] || 'other');
const clampInt = (v, lo, hi, def) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : def; };
const hhmm = (v, def) => (/^([01]\d|2[0-3]):[0-5]\d$/.test(String(v)) ? String(v) : def);
const login = (x) => String(x).trim().replace(/^https?:\/\/(www\.)?twitch\.tv\//i, '').replace(/[/?#].*$/, '').toLowerCase();

const DEFAULT_SETTINGS = {
  running: true,
  lang: 'da',
  priority: [],
  priorityOnly: false,
  fallbackAny: true,
  afterListCampaigns: false,     // after the list: every game with a campaign now (linked, then to try, then unlinked)
  tryNew: true,          // try campaigns found on other games' streams to see if Twitch counts them
  excludeGames: [],
  ignoreCampaigns: [],   // [{ id, name, game }]
  dropBlacklist: [],
  autoChests: true,
  idleChannels: [],
  webhookUrl: '',
  notify: { claimed: true, idle: false, problems: true, newCampaign: true, deadline: true },
  statusCard: false,
  statusMessageId: null,
  forceIdle: false,
  // Ported from TwitchDropsMiner (MIT):
  dropTypes: { item: true, badge: true, emote: true, other: true },
  preferSmall: false,
  preferFollowed: false,          // among drop channels, pick ones you follow first
  farmUnlinked: false,            // also watch campaigns whose game account isn't linked (after the linked ones)
  sortMode: 'list',               // list | deadline | reward | closest
  rewardOrder: ['item', 'badge', 'emote', 'other'],
  autoAddLinked: false,
  pruneDead: { on: false, days: 30 }, // remove list games that haven't had a campaign this many days
  refreshMinutes: 5,
  dailyWatch: { games: [], minutes: 60 },
  schedule: { on: false, start: '22:00', stop: '08:00' },
  idleFollowed: false,
  claimMoments: true,
  bets: { on: false, strategy: 'SMART', percent: 5, max: 5000, minBalance: 1000, gap: 20, delay: 30, channels: [] },
  pointsGoals: [],                // [{ channel, goal, hit }]
  discordBot: { token: '', ownerId: '' },
  telegram: { token: '', chatId: '' }, // Telegram bot notifications (same events as Discord)
  autoClaim: true,                // claim finished drops automatically
  planner: { on: true, warn: true },       // deadline planner: reorder so fewer drops miss their deadline
  streak: { on: false, channels: [], minutes: 15 }, // keep watch streaks: watch each channel once per stream
  claimModes: { games: {}, campaigns: {} }, // per game (lowercased name) / campaign id: 'auto' | 'manual'
};
const NESTED = ['notify', 'dropTypes', 'dailyWatch', 'schedule', 'bets', 'discordBot', 'telegram', 'claimModes', 'planner', 'streak', 'pruneDead'];

const plainWords = (s) => String(s).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
/** True when `entry` is the game's name or whole words in it: "NFL" covers "Madden NFL 27", "Rust" doesn't cover "Trust". */
export const gameMatches = (entry, name) => {
  const e = plainWords(entry);
  return e ? ` ${plainWords(name)} `.includes(` ${e} `) : String(entry).toLowerCase() === String(name).toLowerCase();
};
const strList = (v, max = 100) => (Array.isArray(v) ? v : String(v || '').split('\n'))
  .map((s) => String(s).trim()).filter(Boolean).slice(0, max);
const today = () => new Date().toLocaleDateString('sv-SE'); // local YYYY-MM-DD

export class Miner {
  constructor(dataDir) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.file = path.join(dataDir, 'state.json');
    this.backupDir = path.join(dataDir, 'backups');
    this.store = this.load();
    this.store.deviceId ||= crypto.randomBytes(16).toString('hex');
    this.store.settings = { ...DEFAULT_SETTINGS, ...this.store.settings };
    for (const k of NESTED) this.store.settings[k] = { ...DEFAULT_SETTINGS[k], ...this.store.settings[k] };
    this.store.settings.notify = { gameDone: true, mentions: false, bets: false, goals: true, ...this.store.settings.notify };
    this.store.claimed ||= [];
    this.store.linkProbe ||= {};   // gameId -> { ok, at }: did Twitch count minutes for a tried game?
    this.store.phantomSkips ||= {}; // campaignId -> { n, at }: times in a row its minutes went to a hidden drop
    for (const [id, x] of Object.entries(this.store.phantomSkips)) if (Date.now() - x.at > PHANTOM_FORGET_MS) delete this.store.phantomSkips[id];
    this.store.stats ||= { days: {} };
    this.store.stats.totalClaimed ??= this.store.claimed.length;
    this.store.points ||= {};      // login -> { bal, at }
    this.store.pointsHist ||= {};  // login -> [[time, balance], ...]
    this.store.bets ||= [];        // newest first
    this.save();

    this.twitch = new Twitch({ deviceId: this.store.deviceId, token: this.store.token || null });
    this.auth = { status: this.store.token ? 'checking' : 'none' };
    this.user = null;
    this.campaigns = [];
    this.campaignList = null;     // full list read through the browser
    this.lastCampaignList = 0;
    this.lastInventory = 0;
    this.needRefresh = true;
    this.current = null;          // { channel, campaignId, gameId, gameName, idle }
    this.session = null;          // { dropId, cur, req, channel } from CurrentDrop
    this.watchFails = 0;
    this.badChannels = new Map();
    this.discovered = new Map();
    this.lastDiscover = 0;
    this.wide = new Map();
    this.avatars = new Map();      // channel login -> profile picture URL, for the dashboard
    this.avatarsAt = 0;
    this.gameArt = new Map();      // lowercased game name -> box art URL, for games without a campaign picture
    this.lastWide = 0;
    this.slugs = new Map();
    this.stalled = new Map();     // campaignId -> time it was skipped for not progressing
    this.skippedGames = new Map(Object.entries(this.store.skippedGames || {})); // gameId -> skip until (kept across restarts)
    this.noProgressSince = null;
    this.progressMark = null;
    this.elsewhere = null;
    this.elseMark = null;         // { channel, dropId, cur, gained, at }: is the session on another channel moving?
    this.pauseUntil = this.store.pauseUntil || null; // timed pause: resume at this time (kept across restarts)
    this.bans = new Map();        // channelId -> { permanent, until, at }: channels you're banned on
    this.nextTrigger = null;      // next campaign/drop start or end within the hour: refresh then
    this.recentChannels = new Map(); // lowercased login -> last time the miner played it (switch lag, not another device)
    const lw = this.store.lastWatch; // survives restarts: Twitch keeps crediting that channel for a while
    if (lw?.login && Date.now() - lw.at < SWITCH_LAG_MS) this.recentChannels.set(lw.login, lw.at);
    this.browserFails = 0;        // our own tab crashing or hanging, in a row
    this.stepStarted = 0;         // when the running loop step began (watchdog)
    this.stallCount = new Map();  // campaignId -> times it stalled while "counting" (longer skip on repeat)
    this.stallMs = new Map();     // campaignId -> how long the current skip lasts
    for (const [id, [at, ms]] of Object.entries(this.store.stalled || {})) { // skips survive a restart
      if (Date.now() - at < ms) { this.stalled.set(id, at); this.stallMs.set(id, ms); }
    }
    this.hadDrops = false;
    this.lastSave = Date.now();
    this.setStatus('starting', null, 'Starting');
    this.logs = [];
    this.wakeFn = null;

    this.browser = new Browser({ dataDir, log: (m) => this.log(m) });
    this.web = { status: this.store.webLogin ? 'ok' : 'none', login: this.store.webLogin || null };
    this.watchState = null;
    this.claimTried = new Map();  // dropId -> last attempt
    this.claimFails = new Map();  // dropId -> failed attempts
    this.claimForce = false;      // "Claim now" was pressed: also try drops set to manual
    this.claimBusy = false;
    this.claimNowAt = 0;
    this.recorded = new Set();    // dropIds already added to the claim history
    this.doneCamps = new Set();   // campaigns already announced as fully claimed
    this.discord = new Discord({
      getSettings: () => this.settings,
      setSetting: (k, v) => { this.settings[k] = v; this.save(); },
      log: (m) => this.log(m),
    });
    this.startedAt = Date.now();
    this.lastTick = 0;
    this.lastPlaying = Date.now();
    this.predictions = new Map(); // eventId -> { event, channel, timer }
    this.browser.onEvent = (ev) => this.onLiveEvent(ev);
    this.chat = new ChatWatcher({ log: (m) => this.log(m), onMention: (m) => { this.log(`Mentioned by ${m.user} in ${m.channel}'s chat`); this.discord.mention(m); } });
    this.bot = new DiscordBot({ log: (m) => this.log(m), handle: (c) => this.botCommand(c) });
    this.bot.configure(this.settings.discordBot.token, this.settings.discordBot.ownerId);
  }

  // ---------- persistence / logging ----------

  load() {
    try { return JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { return {}; }
  }

  save() {
    // Not while the constructor is still loading: that would wipe the saved skips before they are read.
    if (this.stallMs) this.store.stalled = Object.fromEntries([...this.stalled].map(([id, at]) => [id, [at, this.stallMs?.get(id) || STALL_MS]]));
    const days = this.store.stats?.days || {};
    const keep = Object.keys(days).sort().slice(-60);
    for (const d of Object.keys(days)) if (!keep.includes(d)) delete days[d];
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.store, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    this.lastSave = Date.now();
  }

  log(msg) {
    const line = `${new Date().toLocaleString('sv-SE').slice(0, 19)}  ${msg}`;
    console.log(line);
    this.logs.push(line);
    if (this.logs.length > 300) this.logs.shift();
  }

  /** Status as a code the dashboard translates, plus English text for logs and Discord. */
  setStatus(code, arg, text) {
    this.statusCode = code;
    this.statusArg = arg;
    this.status = text;
  }

  day(d = today()) {
    return (this.store.stats.days[d] ||= { min: {}, idleMin: 0, chests: 0, claimed: 0, points: 0 });
  }

  wake() { this.wakeFn?.(); }

  sleepOrWake(ms) {
    return new Promise((resolve) => {
      const timer = setTimeout(done, ms);
      function done() { clearTimeout(timer); resolve(); }
      this.wakeFn = done;
    });
  }

  // ---------- public controls ----------

  get settings() { return this.store.settings; }

  updateSettings(p) {
    const s = this.settings;
    if ('webhookUrl' in p) {
      const url = String(p.webhookUrl || '').trim();
      if (url && !Discord.valid(url)) throw new Error('That is not a Discord webhook URL (https://discord.com/api/webhooks/…).');
      if (url !== s.webhookUrl) s.statusMessageId = null;
      s.webhookUrl = url;
    }
    if ('priority' in p) { s.priority = strList(p.priority); this.lastDiscover = 0; this.stalled.clear(); }
    if ('excludeGames' in p) { s.excludeGames = strList(p.excludeGames); }
    if ('dropBlacklist' in p) { s.dropBlacklist = strList(p.dropBlacklist); }
    if ('idleChannels' in p) {
      s.idleChannels = strList(p.idleChannels, 40)
        .map((x) => x.replace(/^https?:\/\/(www\.)?twitch\.tv\//i, '').replace(/[/?#].*$/, '').toLowerCase())
        .filter((x) => /^[a-z0-9_]{2,25}$/.test(x));
    }
    if (Array.isArray(p.ignoreCampaigns)) {
      s.ignoreCampaigns = p.ignoreCampaigns.slice(0, 200)
        .filter((c) => c && typeof c.id === 'string')
        .map((c) => ({ id: c.id.slice(0, 64), name: String(c.name || '').slice(0, 120), game: String(c.game || '').slice(0, 80) }));
    }
    if (p.autoClaim === true && s.autoClaim === false) { // switched back on: look at what is waiting right away
      this.claimFails.clear();
      this.claimTried.clear();
      this.needRefresh = true;
      this.wake();
    }
    for (const k of ['priorityOnly', 'fallbackAny', 'tryNew', 'autoChests', 'statusCard', 'forceIdle', 'preferSmall', 'preferFollowed', 'farmUnlinked', 'autoAddLinked', 'idleFollowed', 'claimMoments', 'autoClaim', 'afterListCampaigns']) {
      if (typeof p[k] === 'boolean') s[k] = p[k];
    }
    if (p.notify && typeof p.notify === 'object') {
      for (const k of ['claimed', 'idle', 'problems', 'gameDone', 'mentions', 'bets', 'goals', 'newCampaign', 'deadline']) if (typeof p.notify[k] === 'boolean') s.notify[k] = p.notify[k];
    }
    if (p.dropTypes && typeof p.dropTypes === 'object') {
      for (const k of DROP_TYPES) if (typeof p.dropTypes[k] === 'boolean') s.dropTypes[k] = p.dropTypes[k];
    }
    if (['list', 'deadline', 'reward', 'closest'].includes(p.sortMode)) s.sortMode = p.sortMode;
    if (Array.isArray(p.rewardOrder)) {
      const o = p.rewardOrder.filter((x) => DROP_TYPES.includes(x));
      s.rewardOrder = [...new Set([...o, ...DROP_TYPES])];
    }
    if ('refreshMinutes' in p) s.refreshMinutes = clampInt(p.refreshMinutes, 2, 60, 5);
    if (p.dailyWatch && typeof p.dailyWatch === 'object') {
      if ('games' in p.dailyWatch) s.dailyWatch.games = strList(p.dailyWatch.games, 20);
      if ('minutes' in p.dailyWatch) s.dailyWatch.minutes = clampInt(p.dailyWatch.minutes, 1, 240, 60);
    }
    if (p.schedule && typeof p.schedule === 'object') {
      if (typeof p.schedule.on === 'boolean') s.schedule.on = p.schedule.on;
      if ('start' in p.schedule) s.schedule.start = hhmm(p.schedule.start, s.schedule.start);
      if ('stop' in p.schedule) s.schedule.stop = hhmm(p.schedule.stop, s.schedule.stop);
    }
    if (p.bets && typeof p.bets === 'object') {
      const b = p.bets;
      if (typeof b.on === 'boolean') s.bets.on = b.on;
      if (BET_STRATEGIES.includes(b.strategy)) s.bets.strategy = b.strategy;
      if ('percent' in b) s.bets.percent = clampInt(b.percent, 1, 100, 5);
      if ('max' in b) s.bets.max = clampInt(b.max, 10, 1_000_000, 5000);
      if ('minBalance' in b) s.bets.minBalance = clampInt(b.minBalance, 0, 10_000_000, 1000);
      if ('gap' in b) s.bets.gap = clampInt(b.gap, 0, 100, 20);
      if ('delay' in b) s.bets.delay = clampInt(b.delay, 3, 600, 30);
      if ('channels' in b) s.bets.channels = strList(b.channels, 50).map(login).filter((x) => /^[a-z0-9_]{2,25}$/.test(x));
    }
    if (Array.isArray(p.pointsGoals)) {
      s.pointsGoals = p.pointsGoals.slice(0, 30)
        .map((g) => ({ channel: login(g?.channel || ''), goal: clampInt(g?.goal, 1, 100_000_000, 0) }))
        .filter((g) => /^[a-z0-9_]{2,25}$/.test(g.channel) && g.goal > 0)
        .map((g) => ({ ...g, hit: (this.store.points[g.channel]?.bal || 0) >= g.goal }));
    }
    if (p.discordBot && typeof p.discordBot === 'object') {
      const d = p.discordBot;
      if (typeof d.token === 'string' && d.token.trim()) {
        const tok = d.token.trim();
        if (!/^[\w-]{20,}\.[\w-]{4,}\.[\w-]{20,}$/.test(tok)) throw new Error('That does not look like a Discord bot token.');
        s.discordBot.token = tok;
      }
      if (d.token === null) s.discordBot.token = '';
      if ('ownerId' in d) {
        const id = String(d.ownerId || '').trim();
        if (id && !/^\d{15,22}$/.test(id)) throw new Error('The Discord user id is a long number (Developer Mode → right-click your name → Copy User ID).');
        s.discordBot.ownerId = id;
      }
      this.bot.configure(s.discordBot.token, s.discordBot.ownerId);
    }
    if (p.telegram && typeof p.telegram === 'object') {
      const tg = p.telegram;
      if (typeof tg.token === 'string' && tg.token.trim()) {
        const tok = tg.token.trim();
        if (!/^\d{5,15}:[\w-]{30,}$/.test(tok)) throw new Error('That does not look like a Telegram bot token (123456789:ABC…).');
        s.telegram.token = tok;
      }
      if (tg.token === null) s.telegram.token = '';
      if ('chatId' in tg) {
        const id = String(tg.chatId || '').trim();
        if (id && !/^-?\d{3,20}$/.test(id)) throw new Error('The Telegram chat id is a number (send /start to your bot, then ask @userinfobot).');
        s.telegram.chatId = id;
      }
    }
    if (p.claimModes && typeof p.claimModes === 'object') { // whole map, e.g. from a backup
      const clean = (o, n) => Object.fromEntries(Object.entries(o && typeof o === 'object' ? o : {})
        .filter(([k, v]) => k && (v === 'auto' || v === 'manual')).slice(0, 500).map(([k, v]) => [String(k).slice(0, n), v]));
      s.claimModes = { games: clean(p.claimModes.games, 80), campaigns: clean(p.claimModes.campaigns, 64) };
    }
    if (p.claimMode && typeof p.claimMode === 'object') {
      // { kind: 'game' | 'campaign', key, mode: 'auto' | 'manual' | 'inherit' }
      const { kind, key, mode } = p.claimMode;
      const bag = kind === 'game' ? s.claimModes.games : kind === 'campaign' ? s.claimModes.campaigns : null;
      const k = kind === 'game' ? String(key || '').toLowerCase().slice(0, 80) : String(key || '').slice(0, 64);
      if (bag && k) {
        if (mode === 'auto' || mode === 'manual') bag[k] = mode; else delete bag[k];
        this.claimFails.clear();
        this.claimTried.clear();
        this.needRefresh = true;
        this.wake();
      }
    }
    if (p.pruneDead && typeof p.pruneDead === 'object') {
      if (typeof p.pruneDead.on === 'boolean') s.pruneDead.on = p.pruneDead.on;
      if ('days' in p.pruneDead) s.pruneDead.days = clampInt(p.pruneDead.days, 7, 180, 30);
    }
    if (p.planner && typeof p.planner === 'object') {
      for (const k of ['on', 'warn']) if (typeof p.planner[k] === 'boolean') s.planner[k] = p.planner[k];
    }
    if (p.streak && typeof p.streak === 'object') {
      const st = p.streak;
      if (typeof st.on === 'boolean') s.streak.on = st.on;
      if ('minutes' in st) s.streak.minutes = clampInt(st.minutes, 5, 30, 15);
      if ('channels' in st) s.streak.channels = [...new Set(strList(st.channels, 40).map(login).filter((x) => /^[a-z0-9_]{2,25}$/.test(x)))];
    }
    if (p.lang === 'da' || p.lang === 'en') s.lang = p.lang;
    if (typeof p.running === 'boolean' && p.running !== s.running) {
      s.running = p.running;
      if (p.running) { this.pauseUntil = null; this.store.pauseUntil = null; } // resumed by hand: forget any timed pause
      this.log(p.running ? 'Mining resumed' : 'Mining paused');
    }
    this.save();
    if ('statusCard' in p || 'running' in p || 'lang' in p) this.pushStatusCard();
    if (Object.keys(p).some((k) => !['lang', 'webhookUrl', 'notify', 'statusCard', 'bets', 'pointsGoals', 'discordBot', 'claimMoments', 'telegram', 'autoClaim', 'claimMode'].includes(k))) {
      this.current = null;
      this.needRefresh = true;
      this.wake();
    }
  }

  refreshNow() {
    this.needRefresh = true;
    this.lastDiscover = 0;
    this.lastCampaignList = 0;
    this.stalled.clear();
    this.wake();
  }

  /** Leave the current game alone for a few hours and move on. */
  skipCurrentGame() {
    if (!this.current || this.current.idle) return false;
    this.skippedGames.set(this.current.gameId, Date.now() + SKIP_GAME_MS);
    this.log(`Skipping ${this.current.gameName} for 6 hours`);
    this.store.skippedGames = Object.fromEntries(this.skippedGames);
    this.save();
    this.current = null;
    this.needRefresh = true;
    this.wake();
    return true;
  }

  /** Forget skips and stalls and look for drops right away. */
  checkNow() {
    this.skippedGames.clear();
    this.store.skippedGames = {};
    this.log('Checking for drops now');
    if (this.current?.idle) this.current = null;
    this.refreshNow();
  }

  /** The dashboard's "Claim now": one attempt at everything that is earned, also what is set to manual. */
  claimNow() {
    if (!this.settings.running || !this.inSchedule() || this.web.status !== 'ok') return { ok: false, why: 'paused' };
    if (!this.readyToClaim(true).length) return { ok: false, why: 'none' };
    if (this.claimBusy || this.claimForce || Date.now() - this.claimNowAt < CLAIM_NOW_GAP_MS) return { ok: false, why: 'soon' };
    this.claimNowAt = Date.now();
    this.claimForce = true;
    this.needRefresh = true;
    this.wake();
    return { ok: true };
  }

  async testWebhook() { await this.discord.test(); }
  async testTelegram() { await this.discord.testTelegram(); }

  async startLogin() {
    const d = await this.twitch.startDeviceLogin();
    this.auth = {
      status: 'pending',
      userCode: d.user_code,
      verificationUri: d.verification_uri || 'https://www.twitch.tv/activate',
      expiresAt: Date.now() + d.expires_in * 1000,
      deviceCode: d.device_code,
    };
    this.log(`Login started: enter code ${d.user_code} at ${this.auth.verificationUri}`);
    this.pollLogin(d.device_code, Math.max(d.interval || 5, 2)).finally(() => this.endActivate(d.device_code));
    // Windows app with a signed-in browser: open the activation page there with the code filled in.
    if (this.desktop && this.web.status === 'ok') {
      this.activating = d.device_code;
      this.browser.openActivateTab(d.user_code)
        .then(() => { if (this.activating === d.device_code) this.desktop?.('showBrowser'); })
        .catch((e) => this.log(`Could not open the activation page: ${e.message}`));
    }
  }

  endActivate(deviceCode) {
    if (!this.activating || this.activating !== deviceCode) return;
    this.activating = null;
    this.browser.closeActivateTab().catch(() => {});
    this.desktop?.('hideBrowser');
  }

  async pollLogin(deviceCode, interval) {
    const mine = () => this.auth.status === 'pending' && this.auth.deviceCode === deviceCode;
    while (mine() && Date.now() < this.auth.expiresAt) {
      await sleep(interval * 1000);
      if (!mine()) return;
      try {
        const token = await this.twitch.pollDeviceLogin(deviceCode);
        if (!token) continue;
        this.twitch.token = token;
        const user = await this.twitch.validate();
        if (!user) throw new Error('Twitch returned an unusable token');
        this.store.token = token;
        this.save();
        this.user = user;
        this.auth = { status: 'ok' };
        this.log(`Logged in as ${user.login}`);
        this.needRefresh = true;
        this.wake();
        return;
      } catch (e) {
        this.log(`Login error: ${e.message}`);
        this.auth = { status: 'none', error: e.message };
        return;
      }
    }
    if (mine()) this.auth = { status: 'none', error: 'The login code expired. Try again.' };
  }

  async setBrowserToken(raw) {
    const token = String(raw || '').trim().replace(/^auth-token=/, '').replace(/^"|"$/g, '');
    if (!/^[a-z0-9]{20,64}$/i.test(token)) throw new Error('That doesn\'t look like an auth-token value (letters and digits only).');
    const info = await Twitch.validateWebToken(token);
    if (!info) throw new Error('Twitch says this token is invalid or expired. Copy it again from a browser where you are signed in.');
    if (this.user && String(info.user_id) !== String(this.user.user_id)) {
      throw new Error(`This token belongs to ${info.login}, but the miner is logged in as ${this.user.login}. Use the same account.`);
    }
    await this.browser.setAuthToken(token);
    this.store.webLogin = info.login;
    this.save();
    this.web = { status: 'ok', login: info.login };
    this.log(`Server browser signed in as ${info.login}`);
    this.current = null;
    this.lastCampaignList = 0;
    this.needRefresh = true;
    this.wake();
  }

  async browserSignOut() {
    await this.browser.signOut().catch(() => {});
    this.store.webLogin = null;
    this.save();
    this.web = { status: 'none', login: null };
    this.current = null;
    this.log('Server browser signed out');
    this.wake();
  }

  logout(reason = 'Logged out') {
    this.store.token = null;
    this.save();
    this.twitch.token = null;
    this.user = null;
    this.auth = { status: 'none', error: reason === 'Logged out' ? undefined : reason };
    this.campaigns = [];
    this.current = null;
    this.session = null;
    this.log(reason);
    if (reason !== 'Logged out') this.discord.problem('auth', reason);
    this.wake();
  }

  // ---------- main loop ----------

  async start() {
    if (this.store.token) {
      try {
        const user = await this.twitch.validate();
        if (user) {
          this.user = user;
          this.auth = { status: 'ok' };
          this.log(`Logged in as ${user.login}`);
        } else {
          this.logout('Saved Twitch login expired; log in again');
        }
      } catch (e) {
        this.auth = { status: 'ok' };
        this.log(`Could not check saved login yet: ${e.message}`);
      }
    }
    this.loop();
  }

  /** Restarts the whole miner if a loop step hangs (Docker brings it straight back up). */
  startWatchdog() {
    if (this.watchdog) return;
    this.watchdog = setInterval(() => {
      if (!this.stepStarted || Date.now() - this.stepStarted < STEP_LIMIT_MS) return;
      const msg = `The miner has been stuck for ${Math.round((Date.now() - this.stepStarted) / 60_000)} minutes; restarting it`;
      this.log(msg);
      try { this.save(); } catch {}
      try { this.discord.problem('stuck', msg); } catch {}
      setTimeout(() => process.exit(1), 3000);
      this.stepStarted = 0;
    }, 60_000);
    this.watchdog.unref?.();
  }

  async loop() {
    let tick = 0;
    this.startWatchdog();
    for (;;) {
      const started = Date.now();
      this.stepStarted = started;
      try {
        await this.step(tick);
        this.lastTick = Date.now();
      } catch (e) {
        if (e instanceof AuthError) this.logout('Twitch session expired; log in again');
        else {
          this.log(`Error: ${e.message}`);
          this.setStatus('error', e.message, `Error: ${e.message} (retrying)`);
          this.needRefresh = true;
        }
      }
      this.stepStarted = 0;
      if (tick % CARD_EVERY_TICKS === 1) this.pushStatusCard();
      if (Date.now() - this.lastSave > SAVE_EVERY_MS) { try { this.save(); } catch {} }
      try { this.autoBackup(); } catch (e) { this.log(`Daily backup failed: ${e.message}`); }
      tick++;
      await this.sleepOrWake(Math.max(1000, WATCH_INTERVAL - (Date.now() - started)));
    }
  }

  async step(tick) {
    const idle = async (code, text, arg = null) => {
      this.setStatus(code, arg, text);
      this.current = null;
      this.watchState = null;
      this.lastPlaying = Date.now();
      this.chat.set(null);
      await this.browser.idle();
    };
    if (this.auth.status !== 'ok') return idle('notLoggedIn', 'Not logged in');
    if (!this.user) {
      this.user = await this.twitch.validate();
      if (!this.user) throw new AuthError('invalid token');
    }
    if (!this.settings.running && this.pauseUntil && Date.now() >= this.pauseUntil) {
      this.pauseUntil = null;
      this.store.pauseUntil = null;
      this.updateSettings({ running: true });
      this.log('Timed pause is over; mining again');
    }
    if (!this.settings.running || !this.inSchedule()) {
      const sch = this.settings.running;
      if (sch) this.setStatus('scheduled', this.settings.schedule.start, `Outside the schedule; mining starts at ${this.settings.schedule.start}`);
      else this.setStatus('paused', null, 'Paused');
      if (sch && this.current) this.log(`Outside the schedule (${this.settings.schedule.start}–${this.settings.schedule.stop}); stopping until ${this.settings.schedule.start}`);
      this.current = null;
      this.watchState = null;
      this.lastPlaying = Date.now();
      this.chat.set(null);
      await this.browser.stop(); // free the RAM while paused
      return;
    }
    if (this.web.status !== 'ok') return idle('needBrowser', 'Sign in the server browser to start watching');

    if (this.current?.streak && Date.now() >= this.current.streak.until) {
      this.log(`Watch streak: done with ${this.current.channel.displayName} (no streak bonus seen; it may not have been due)`);
      this.streakDone(this.current.streak, false);
      this.current = null;
      this.needRefresh = true;
    }
    if (this.nextTrigger && Date.now() >= this.nextTrigger) {
      this.nextTrigger = null;
      this.needRefresh = true; // a campaign or drop just started or ended
    }
    if (this.needRefresh || Date.now() - this.lastInventory > (this.settings.refreshMinutes || 5) * 60_000) {
      this.needRefresh = false;
      await this.refresh();
      this.computeTrigger();
      await this.claimReady();
      await this.select();
      this.updateAvatars().catch(() => {});
      this.updateGameArt().catch(() => {});
    }

    if (!this.current) {
      await this.browser.idle();
      this.watchState = null;
      this.lastPlaying = Date.now();
      this.chat.set(null);
      return;
    }
    this.chat.set(this.settings.notify.mentions && (this.settings.webhookUrl || this.settings.telegram.token) ? this.current.channel.login : null, this.user?.login);

    const ch = this.current.channel;
    const w = await within(this.browser.watch(ch.login, { chests: this.settings.autoChests }), WATCH_CALL_MS, 'the server browser')
      .catch((e) => {
        if (/timed out|crash|closed/i.test(e.message)) this.browser.crashed = true;
        return { playing: false, loading: false, signedIn: true, note: e.message, broken: /timed out|crash|closed|Target/i.test(e.message) };
      });
    this.watchState = w;
    // Skip / pause / points-only pressed on the dashboard while the page was being checked.
    if (!this.current || this.current.channel?.login !== ch.login) return;
    if (!w.signedIn) {
      const msg = 'Twitch signed the server browser out (the auth-token expired?). Paste a fresh auth-token in the dashboard.';
      this.log(msg);
      this.discord.problem('web', msg);
      this.store.webLogin = null;
      this.save();
      this.web = { status: 'none', login: null, error: msg };
      return idle('needBrowser', 'Sign in the server browser to start watching');
    }
    if (w.points) this.recordPoints(ch.login, w.points);
    if (w.streaks && Object.keys(w.streaks).length) {
      const ws = (this.store.watchStreaks ||= {});
      for (const [l, n] of Object.entries(w.streaks)) ws[l] = { n, at: Date.now() };
    }
    if (w.chestClaimed) {
      this.day().chests++;
      this.log(`Claimed a channel points bonus on ${ch.displayName}`);
    }
    if (w.playing) {
      this.watchFails = 0;
      this.browserFails = 0;
      this.recentChannels.set(ch.login.toLowerCase(), Date.now());
      this.store.lastWatch = { login: ch.login.toLowerCase(), at: Date.now() };
      this.lastPlaying = Date.now();
      const d = this.day();
      const step = WATCH_INTERVAL / 60_000;
      if (this.current.daily) {
        d.daily ||= {};
        d.daily[this.current.daily] = (d.daily[this.current.daily] || 0) + step;
        d.idleMin += step;
        if (d.daily[this.current.daily] >= this.settings.dailyWatch.minutes) {
          this.log(`Daily watch for ${this.current.daily} done (${this.settings.dailyWatch.minutes} min)`);
          this.needRefresh = true;
        }
        this.setStatus('dailyWatching', `${this.current.daily} · ${ch.displayName}`, `Daily watch: ${this.current.daily} on ${ch.displayName}`);
      } else {
        if (this.current.idle) d.idleMin += step;
        else d.min[this.current.gameName] = (d.min[this.current.gameName] || 0) + step;
        if (this.current.streak) this.setStatus('streakWatching', ch.displayName, `Watch streak: ${ch.displayName}`);
        else this.setStatus(this.current.idle ? 'idleWatching' : 'watching', ch.displayName,
          this.current.idle ? `Watching ${ch.displayName} for channel points` : `Watching ${ch.displayName}`);
      }
    } else if (Date.now() - this.lastPlaying > STUCK_MS) {
      const msg = `Nothing has played for 30 minutes (${w.note || 'unknown reason'}); restarting the server browser`;
      this.log(msg);
      this.discord.problem('stuck', msg);
      this.lastPlaying = Date.now();
      this.current = null;
      this.needRefresh = true;
      await this.browser.stop();
      return;
    } else if (w.broken) {
      // Our own tab crashed or hung: that's not the channel's fault, so keep the channel.
      if (++this.browserFails >= BROWSER_FAILS) {
        this.log(`The server browser keeps failing (${w.note}); restarting it`);
        this.browserFails = 0;
        await this.browser.stop();
      }
      this.setStatus('opening', ch.displayName, `Opening ${ch.displayName}…`);
    } else if (w.loading) {
      this.setStatus('opening', ch.displayName, `Opening ${ch.displayName}…`);
    } else if (++this.watchFails >= 3) {
      this.log(`${ch.displayName} isn't playing (${w.note}); switching channel`);
      this.badChannels.set(ch.id, Date.now());
      this.current = null;
      this.watchFails = 0;
      this.needRefresh = true;
      return;
    }

    if (this.current && !this.current.idle && tick % 3 === 0) await this.checkProgress();
  }

  // ---------- campaigns ----------

  async refresh() {
    const [dash, inv] = await this.twitch.getCampaigns();
    const inventory = inv?.currentUser?.inventory || {};

    // Full campaign list: Twitch hides it from app clients, so read it through the browser.
    let list = dash?.currentUser?.dropCampaigns || null;
    if (!list && this.web.status === 'ok' && Date.now() - this.lastCampaignList > CAMPAIGN_LIST_INTERVAL) {
      this.lastCampaignList = Date.now();
      try {
        const got = await this.browser.fetchCampaignList();
        if (got) {
          if (!this.campaignList) this.log(`Read ${got.length} drop campaigns from twitch.tv`);
          this.campaignList = got;
        } else {
          this.lastCampaignList = Date.now() + 5.5 * 3600_000; // blocked: try again in ~6 h
        }
      } catch (e) {
        this.log(`Couldn't read the campaign list from twitch.tv: ${e.message}`);
      }
    }
    list ||= this.campaignList || [];
    const dashCampaigns = list.filter((c) => c.game && (c.status === 'ACTIVE' || c.status === 'UPCOMING'));
    for (const c of dashCampaigns) {
      const name = c.game.displayName || c.game.name;
      if (c.game.slug && name) this.slugs.set(name, c.game.slug);
    }

    await this.discover(dashCampaigns);
    if (!list.length) { await this.wideScan(); await this.spotScan(); }
    else this.wide.clear();
    if (!inv?.currentUser?.inventory && this.campaigns.length) {
      this.log('Couldn\'t read your drops inventory from Twitch; keeping the last known campaigns');
      return;
    }
    const before = new Map();
    const prev = new Map(); // ready drops, to spot ones that vanish when they get claimed
    for (const c of this.campaigns) {
      if (c.source !== 'inventory') continue; // only the inventory's claim state is reliable
      for (const d of c.drops) {
        before.set(d.id, d.claimed);
        if (!d.claimed && d.req && d.cur >= d.req) prev.set(d.id, { c, d });
      }
    }
    this.campaigns = this.buildCampaigns(dashCampaigns, inventory);
    this.lastInventory = Date.now();
    this.noteNewCampaigns();
    this.pruneDeadGames();
    // Twitch now claims some drops by itself: record any that turned claimed since the last read.
    for (const c of this.campaigns) {
      for (const d of c.drops) if (d.claimed && before.get(d.id) === false) this.recordClaim(c, d);
    }
    // A finished campaign leaves the in-progress list: its last drop is then only an awarded benefit.
    const seen = new Set(this.campaigns.flatMap((c) => c.drops.map((d) => d.id)));
    for (const [id, { c, d }] of prev) {
      if (seen.has(id) || !d.benefitIds?.length) continue;
      const since = t(d.startAt || c.startAt);
      if (d.benefitIds.every((b) => this.awarded.get(b) >= since)) this.recordClaim(c, { ...d, claimed: true });
    }
    if (this.settings.autoAddLinked) this.addLinkedGames();
  }

  /** Puts games with a linked, active campaign at the end of the priority list. */
  addLinkedGames() {
    const s = this.settings;
    const have = new Set(s.priority.map((g) => g.toLowerCase()));
    const add = [];
    for (const c of this.campaigns) {
      if (!c.linked || !this.isActive(c) || !this.remainingDrops(c).length || have.has(c.game.name.toLowerCase())) continue;
      if (this.isExcluded(c)) continue;
      have.add(c.game.name.toLowerCase());
      add.push(c.game.name);
    }
    if (!add.length) return;
    s.priority = [...s.priority, ...add].slice(0, 100);
    this.log(`Added linked games to your list: ${add.join(', ')}`);
    this.save();
  }

  isExcluded(c) {
    return this.settings.excludeGames.some((g) => gameMatches(g, c.game.name)) || this.settings.ignoreCampaigns.some((x) => x.id === c.id);
  }

  /**
   * Looks up the drops of the games we may farm (priority games, plus linked games when
   * the list is empty or fallback is on) via a few of their drops-enabled channels.
   */
  async discover(dashCampaigns) {
    if (Date.now() - this.lastDiscover < DISCOVER_INTERVAL) return;
    this.lastDiscover = Date.now();
    const s = this.settings;
    const names = [...s.priority];
    if (!s.priority.length || s.fallbackAny || !s.priorityOnly) {
      const now = Date.now();
      for (const c of [...dashCampaigns].sort((a, b) => t(a.endAt) - t(b.endAt))) {
        const name = c.game.displayName || c.game.name;
        if (c.status === 'ACTIVE' && c.self?.isAccountConnected && t(c.endAt) > now &&
            !s.excludeGames.some((g) => gameMatches(g, name)) &&
            !names.some((n) => n.toLowerCase() === name.toLowerCase())) names.push(name);
        if (names.length >= s.priority.length + 15) break;
      }
    }
    const found = new Map();
    for (const name of names.slice(0, 30)) {
      try {
        let slug = this.slugs.get(name);
        if (slug === undefined) {
          slug = (await this.twitch.getGameSlug(name)) || null;
          this.slugs.set(name, slug);
        }
        if (!slug) { this.log(`Couldn't find a game called "${name}" on Twitch; check the spelling`); continue; }
        const streams = await this.twitch.getDropsStreams(slug, 5);
        for (const st of streams.slice(0, 2)) {
          for (const c of await this.twitch.getAvailableDrops(st.id)) {
            if (!c?.game) continue; // Twitch sometimes returns a campaign without its game
            // A channel can also offer campaigns of other games (e.g. Twitch's own); only give it this game's slug if it matches.
            const same = (c.game.displayName || c.game.name || '').toLowerCase() === name.toLowerCase();
            if (!found.has(c.id) && c.game) found.set(c.id, { ...c, game: { ...c.game, slug: c.game.slug || (same ? slug : null) } });
          }
        }
      } catch (e) {
        if (e instanceof AuthError) throw e;
        this.log(`Campaign lookup for "${name}" failed: ${e.message}`);
      }
    }
    this.discovered = found;
  }

  /**
   * When Twitch blocks the full campaign list, finds the other running campaigns by opening one
   * drops-enabled stream in each of the most-watched categories (public directory pages only).
   */
  async wideScan() {
    if (Date.now() - this.lastWide < WIDE_INTERVAL) return;
    this.lastWide = Date.now();
    try {
      const mine = this.settings.priority.map((n) => this.slugs.get(n)).filter(Boolean);
      const { channels, games } = await this.twitch.dropsChannelsWide(mine, 6);
      // Channels you follow that are live: they often run drops for games outside the top lists.
      const have = new Set(channels.map((c) => String(c.id)));
      for (const f of await this.twitch.followedLive(100).catch(() => [])) {
        if (!have.has(String(f.id))) { have.add(String(f.id)); channels.push({ id: f.id, login: f.login, displayName: f.displayName, gameId: f.gameId }); }
      }
      const lists = await this.twitch.getAvailableDropsMany(channels.map((c) => c.id));
      const found = new Map();
      lists.forEach((list, i) => {
        const ch = channels[i];
        for (const c of list) {
          // Skip channel badges (no game) and campaigns with only sub drops (nothing to watch for).
          if (!c.game || !(c.timeBasedDrops || []).some((d) => d.requiredMinutesWatched > 0)) continue;
          const prev = found.get(c.id);
          if (prev) { if (prev.seenOn.length < 4) prev.seenOn.push(ch.login); continue; }
          const g = games.get(c.game.id) || {};
          found.set(c.id, { ...c, seenOn: [ch.login], game: { ...c.game, slug: c.game.slug || g.slug || null, boxArtURL: c.game.boxArtURL || g.boxArt || null } });
        }
      });
      const first = !this.wide.size;
      this.wide = found;
      if (first) this.log(`Wide search: ${found.size} campaigns found on ${channels.length} drops-enabled channels across ${games.size} games`);
    } catch (e) {
      if (e instanceof AuthError) throw e;
      this.log(`Wide campaign search failed: ${e.message}`);
    }
  }

  /**
   * Between wide scans: asks Twitch which campaigns run on the channels the miner is looking at right
   * now (the one it watches and the others in the list), so a new campaign shows up within minutes.
   */
  async spotScan() {
    const ids = [...new Set([this.current?.channel?.id, ...(this.channelList?.channels || []).map((c) => c.id)].filter(Boolean).map(String))];
    if (!ids.length) return;
    try {
      const lists = await this.twitch.getAvailableDropsMany(ids.slice(0, 30));
      lists.forEach((list, i) => {
        const login = (this.channelList?.channels || []).find((c) => String(c.id) === ids[i])?.login || this.current?.channel?.login;
        for (const c of list) {
          if (!c.game || !(c.timeBasedDrops || []).some((d) => d.requiredMinutesWatched > 0)) continue;
          if (this.wide.has(c.id) || this.discovered.has(c.id)) continue;
          this.wide.set(c.id, { ...c, seenOn: login ? [login] : [], game: { ...c.game, slug: c.game.slug || this.slugs.get(c.game.displayName || c.game.name) || null } });
        }
      });
    } catch (e) {
      if (e instanceof AuthError) throw e;
    }
  }

  /** Logs (and notifies about) campaigns seen for the first time, for games on your list or with a linked account. */
  /**
   * Remembers when each game on the list last had a running or upcoming campaign, and (when the
   * switch is on) takes games off the list that haven't had one for `pruneDead.days` days.
   */
  pruneDeadGames() {
    const now = Date.now();
    const seen = (this.store.gameSeen ||= {});
    for (const c of this.campaigns) {
      if (t(c.endAt) > now && (c.status === 'ACTIVE' || c.status === 'UPCOMING')) {
        seen[c.game.name.toLowerCase()] = now;
        if (c.game.slug) seen[c.game.slug] = now;
      }
    }
    const list = this.settings.priority;
    for (const g of list) seen[g.toLowerCase()] ||= now; // new on the list: its clock starts now
    for (const k of Object.keys(seen)) if (now - seen[k] > 365 * 86_400_000) delete seen[k];
    const pd = this.settings.pruneDead;
    if (!pd?.on || !this.campaigns.length) return;
    const dead = list.filter((g) => now - seen[g.toLowerCase()] > pd.days * 86_400_000);
    if (!dead.length) return;
    this.settings.priority = list.filter((g) => !dead.includes(g));
    for (const g of dead) this.log(`Removed ${g} from your games list: no campaign for ${pd.days} days`);
    this.save();
  }

  noteNewCampaigns() {
    const now = Date.now();
    const first = !this.store.knownCamps;
    const known = (this.store.knownCamps ||= {});
    const list = this.settings.priority.map((g) => g.toLowerCase());
    for (const c of this.campaigns) {
      if (known[c.id]) continue;
      known[c.id] = now;
      if (first || !this.isActive(c) || !c.drops.some((d) => d.req > 0)) continue;
      if (!list.includes(c.game.name.toLowerCase()) && !c.linked) continue;
      this.log(`New campaign: ${c.name} (${c.game.name})`);
      this.discord.newCampaign({ game: c.game.name, campaign: c.name, image: c.image || c.game.boxArt, endAt: c.endAt, linked: c.linked });
    }
    for (const [id, at] of Object.entries(known)) if (now - at > 90 * 24 * 3600_000) delete known[id];
  }

  /** Fetches profile pictures for the channels the dashboard shows (only new ones; all again once a day). */
  async updateAvatars() {
    if (Date.now() - this.avatarsAt > 24 * 3600_000) { this.avatars.clear(); this.avatarsAt = Date.now(); }
    const want = new Set([
      ...(this.channelList?.channels || []).map((c) => c.login),
      this.current?.channel?.login,
      this.user?.login,
      ...Object.keys(this.store.points || {}),
      ...this.settings.idleChannels,
    ].filter(Boolean).map((l) => String(l).toLowerCase()));
    const missing = [...want].filter((l) => !this.avatars.has(l)).slice(0, 300);
    if (!missing.length) return;
    const got = await this.twitch.profileImages(missing);
    for (const l of missing) this.avatars.set(l, got.get(l) || null); // null: no picture, don't ask again today
  }

  /** Box art for the queue and lists: games on the priority list and campaigns that came without a picture. */
  async updateGameArt() {
    const names = new Map();
    for (const n of this.settings.priority) names.set(String(n).toLowerCase(), String(n));
    for (const c of this.campaigns || []) if (!c.game?.boxArtURL && c.game?.name) names.set(c.game.name.toLowerCase(), c.game.name);
    const missing = [...names].filter(([k]) => !this.gameArt.has(k)).map(([, v]) => v).slice(0, 200);
    if (!missing.length) return;
    const got = await this.twitch.gameArt(missing);
    for (const n of missing) this.gameArt.set(n.toLowerCase(), got.get(n.toLowerCase()) || null);
  }

  /** Link state of a game learned by trying it: true, false (recently failed) or undefined (unknown). */
  probeState(gameId) {
    const p = this.store.linkProbe[gameId];
    if (!p) return undefined;
    if (!p.ok && Date.now() - p.at > PROBE_FAIL_MS) { delete this.store.linkProbe[gameId]; return undefined; }
    return p.ok;
  }

  buildCampaigns(dashCampaigns, inventory) {
    const awarded = new Map((inventory.gameEventDrops || []).map((g) => [g.id, t(g.lastAwardedAt)]));
    this.awarded = awarded;
    const out = new Map();
    const add = (c, source) => {
      if (c?.game && !out.has(c.id)) out.set(c.id, this.normalize(c, awarded, source));
    };
    // In-progress campaigns carry everything: progress, claim ids, link status, channel list.
    for (const c of inventory.dropCampaignsInProgress || []) add(c, 'inventory');
    // The full list has link status and dates; channel lookups add the drops.
    for (const c of dashCampaigns) {
      const d = this.discovered.get(c.id);
      add(d ? { ...d, ...c, timeBasedDrops: d.timeBasedDrops, allow: c.allow || d.allow } : c, 'dashboard');
    }
    for (const c of this.discovered.values()) add(c, 'discovered');
    // Seen on other games' streams: shown on the dashboard, but never farmed until the game is on your list.
    for (const c of this.wide.values()) add(c, 'wide');
    const list = [...out.values()];
    // Twitch links the game account once per game, but a new campaign (e.g. "day 3") can show up
    // as not linked before you've watched it. Remember games seen linked and trust that.
    const known = (this.store.linkedGames ||= {}), now = Date.now();
    for (const [id, at] of Object.entries(known)) if (now - at > 60 * 86_400_000) delete known[id];
    for (const c of list) if (c.linked && !c.noLink && !c.probe) known[c.game.id] = now;
    for (const c of list) {
      if (!c.linked && !c.noLink && known[c.game.id]) { c.linked = true; c.probe = false; }
    }
    return list;
  }

  normalize(c, awarded, source) {
    const drops = (c.timeBasedDrops || []).map((d) => {
      const self = d.self || {};
      const benefits = (d.benefitEdges || []).map((e) => e.benefit).filter(Boolean);
      let claimed = !!self.isClaimed;
      // Finished drops of campaigns no longer "in progress" only show up as awarded benefits.
      const since = t(d.startAt || c.startAt);
      if (!claimed && !self.dropInstanceID && benefits.length &&
          benefits.every((b) => awarded.get(b.id) >= since)) claimed = true;
      return {
        id: d.id,
        type: typeOf(benefits[0]?.distributionType),
        name: benefits.map((b) => b.name).join(', ') || d.name,
        image: benefits[0]?.imageAssetURL || null,
        req: d.requiredMinutesWatched || 0,
        cur: Math.min(self.currentMinutesWatched || 0, d.requiredMinutesWatched || 0),
        claimId: self.dropInstanceID || null,
        benefitIds: benefits.map((b) => b.id).filter(Boolean),
        claimed,
        pre: (d.preconditionDrops || []).map((p) => p?.id).filter(Boolean),
        startAt: d.startAt,
        endAt: d.endAt,
      };
    }).filter((d) => d.req > 0) // sub-only drops can't be earned by watching
      .sort((a, b) => a.req - b.req);

    const starts = drops.map((d) => t(d.startAt)).filter((x) => !Number.isNaN(x));
    const allow = c.allow;
    // Badges and emotes are Twitch rewards: they need no linked game account.
    const noLink = drops.length > 0 && drops.every((d) => d.type === 'badge' || d.type === 'emote');
    return {
      id: c.id,
      name: c.name,
      source,
      status: c.status || 'ACTIVE',
      startAt: c.startAt || (starts.length ? new Date(Math.min(...starts)).toISOString() : null),
      endAt: c.endAt,
      // Channels only list campaigns you can earn, so channel-discovered ones count as linked.
      // Wide finds carry no link status, so they count as not linked and are never farmed as-is.
      linked: noLink || (source === 'discovered' ? true : source === 'wide' ? this.probeState(c.game.id) === true : !!c.self?.isAccountConnected),
      noLink,
      // Found elsewhere with unknown link status: worth a short try.
      probe: !noLink && source === 'wide' && this.probeState(c.game.id) === undefined,
      seenOn: c.seenOn || [],
      linkUrl: c.accountLinkURL || null,
      detailsUrl: c.detailsURL || null,
      image: c.imageURL || null,
      game: {
        id: c.game.id,
        name: c.game.displayName || c.game.name,
        slug: c.game.slug || null,
        boxArt: c.game.boxArtURL || null,
      },
      allowChannels: allow && allow.isEnabled !== false ? (allow.channels || []).map((ch) => ch.name).filter(Boolean) : [],
      drops,
    };
  }

  isActive(c, now = Date.now()) {
    return c.status === 'ACTIVE' && !(now < t(c.startAt)) && now < t(c.endAt);
  }

  isBlacklisted(d) {
    const name = d.name.toLowerCase();
    return this.settings.dropBlacklist.some((b) => name.includes(b.toLowerCase()));
  }

  remainingDrops(c, now = Date.now()) {
    const types = this.settings.dropTypes;
    // With the planner on, a drop that can't be finished even when watched non-stop from now is left out.
    const late = (d) => this.settings.planner?.on && d.cur + (Math.min(endOf(c.endAt), endOf(d.endAt)) - now) / 60_000 + 5 < d.req; // 5 min grace for stale progress
    const open = (d) => !d.claimed && d.req > 0 && d.cur < d.req && !this.isBlacklisted(d) && !(now < t(d.startAt)) && !(now >= t(d.endAt)) && !late(d);
    // A drop behind an earlier one counts only if that one is claimed or can still be earned.
    const byId = new Map(c.drops.map((d) => [d.id, d]));
    const reachable = (d, seen = new Set()) => (d.pre || []).every((id) => {
      const p = byId.get(id);
      if (!p || p.claimed || (p.req && p.cur >= p.req)) return true; // earned: it gets claimed
      if (seen.has(id)) return false;
      seen.add(id);
      return open(p) && reachable(p, seen);
    });
    return c.drops.filter((d) => open(d) && types[d.type || 'other'] !== false && reachable(d));
  }

  /** Earliest start or end of a campaign or drop in the next hour (refresh right then). */
  computeTrigger(now = Date.now()) {
    let next = null;
    for (const c of this.campaigns || []) {
      for (const x of [c.startAt, c.endAt, ...c.drops.flatMap((d) => [d.startAt, d.endAt])]) {
        const at = t(x);
        if (at > now && at - now <= 3600_000 && (next === null || at < next)) next = at;
      }
    }
    this.nextTrigger = next ? next + 5000 : null;
  }

  /** Drops the channels you're banned on (checked once an hour per channel). */
  async withoutBans(list) {
    const now = Date.now();
    const ask = list.filter((st) => st?.id && !(this.bans.has(st.id) && now - this.bans.get(st.id).at < 3600_000)).map((st) => st.id);
    if (ask.length) {
      const got = await this.twitch.banStatus(ask.slice(0, 40)).catch(() => new Map());
      for (const id of ask.slice(0, 40)) this.bans.set(id, { ...(got.get(id) || { banned: false }), banned: got.has(id), at: now });
    }
    return list.filter((st) => {
      const b = this.bans.get(st.id);
      if (!b?.banned) return true;
      return !b.permanent && b.until && b.until <= now; // a timeout that has run out
    });
  }

  /** Followed channels first (keeps the order otherwise), when that setting is on. */
  async followedFirst(list) {
    if (!this.settings.preferFollowed || list.length < 2) return list;
    if (!this.followedCache || Date.now() - this.followedCache.at > 5 * 60_000) {
      const f = await this.twitch.followedLive().catch(() => []);
      this.followedCache = { at: Date.now(), ids: new Set(f.map((x) => String(x.id))) };
    }
    const fav = (st) => (this.followedCache.ids.has(String(st.id)) ? 0 : 1);
    return list.map((st, i) => ({ st, i })).sort((a, b) => fav(a.st) - fav(b.st) || a.i - b.i).map((x) => x.st);
  }

  /** Pause for a while: minutes > 0, 'midnight', or 0 = until resumed. */
  pauseFor(what) {
    let until = null;
    if (what === 'midnight') { const d = new Date(); d.setHours(24, 0, 0, 0); until = d.getTime(); }
    else if (Number(what) > 0) until = Date.now() + Math.min(Number(what), 7 * 24 * 60) * 60_000;
    this.pauseUntil = until;
    this.store.pauseUntil = until;
    this.updateSettings({ running: false });
    if (until) this.log(`Paused until ${new Date(until).toLocaleTimeString('sv-SE').slice(0, 5)}`);
    this.wake();
    return true;
  }

  rank(c, includeAll = false) {
    const list = this.settings.priority.map((s) => s.toLowerCase());
    const i = list.findIndex((p) => p === c.game.name.toLowerCase() || p === c.game.slug);
    if (i >= 0) return i;
    return this.settings.priorityOnly && list.length && !includeAll && !this.settings.afterListCampaigns ? null : list.length;
  }

  isStalled(c) {
    const at = this.stalled.get(c.id);
    if (at && Date.now() - at > (this.stallMs.get(c.id) || STALL_MS)) this.stalled.delete(c.id);
    return this.stalled.has(c.id);
  }

  isSkipped(c) {
    const until = this.skippedGames.get(c.game.id);
    if (until && Date.now() > until) this.skippedGames.delete(c.game.id);
    return this.skippedGames.has(c.game.id);
  }

  candidates(includeAll = false) {
    const after = !!this.settings.afterListCampaigns, n = this.settings.priority.length;
    return this.campaigns
      .filter((c) => this.isActive(c) && (c.linked || (c.probe && this.settings.tryNew) || this.settings.farmUnlinked || after) && !this.isExcluded(c) && !this.isStalled(c) &&
        !this.isSkipped(c) && this.remainingDrops(c).length)
      .map((c) => ({ c, r: this.rank(c, includeAll) }))
      .filter((x) => x.r !== null)
      // "Then games with a campaign": your list first, everything else after it.
      // Within each: linked games first, then campaigns still to be tried, then unlinked ones.
      .sort((a, b) => (after ? (a.r >= n) - (b.r >= n) : 0) || (this.tier(a.c) - this.tier(b.c)) || this.extraOrder(a.c, b.c) || a.r - b.r || t(a.c.endAt) - t(b.c.endAt))
      .map((x) => x.c);
  }

  tier(c) { return c.linked ? 0 : c.probe ? 1 : 2; }

  /** Optional orderings that come before the games list: soonest deadline, closest to the next drop, or reward type. */
  extraOrder(a, b) {
    const s = this.settings;
    if (s.sortMode === 'deadline') return t(a.endAt) - t(b.endAt);
    if (s.sortMode === 'closest') {
      // Fewest watch minutes until the next drop is earned.
      const left = (c) => Math.min(...this.remainingDrops(c).map((d) => Math.max(0, d.req - d.cur)), Infinity);
      return left(a) - left(b);
    }
    if (s.sortMode === 'reward') {
      const best = (c) => Math.min(...this.remainingDrops(c).map((d) => s.rewardOrder.indexOf(d.type || 'other')).concat(9));
      return best(a) - best(b);
    }
    return 0;
  }

  // ---------- deadline planner ----------

  /**
   * Plays a farming order forward in time (watching non-stop, a few minutes lost per switch):
   * when each campaign starts and ends, and how many of its drops make their deadline.
   * A campaign's drops count up together, so it takes as long as its longest drop.
   */
  simulate(list, from = Date.now()) {
    let at = from;
    return list.map((c) => {
      const drops = this.remainingDrops(c, from);
      const start = at + PLAN_SWITCH_MS;
      const end = endOf(c.endAt);
      let ok = 0, fin = start, need = 0;
      for (const d of drops) {
        const left = (d.req - d.cur) * 60_000;
        need = Math.max(need, left);
        const done = start + left;
        if (done <= Math.min(end, endOf(d.endAt))) { ok++; fin = Math.max(fin, done); }
      }
      // The miner keeps watching until every drop is done or the campaign ends
      // (one that is over before its turn takes no time at all).
      if (end > start) at = Math.min(end, start + need);
      return { c, start, finish: ok ? fin : null, ok, total: drops.length, need: Math.round(need / 60_000), next: at };
    });
  }

  /**
   * Moves a campaign that would miss drops earlier when that saves more drops overall: within its own group,
   * or, if it is short, ahead of the group before it as long as no campaign there loses a drop.
   */
  planOrder(list, from = Date.now()) {
    if (!this.settings.planner?.on || list.length < 2) return list;
    const after = !!this.settings.afterListCampaigns, n = this.settings.priority.length;
    const band = (c) => `${after && (this.rank(c, true) ?? n) >= n ? 1 : 0}${this.tier(c)}`;
    const score = (o) => this.simulate(o, from).reduce((sum, x) => sum + x.ok, 0);
    let order = [...list];
    let best = score(order);
    for (const c of list) {
      const i = order.indexOf(c);
      const sim = this.simulate(order, from);
      const me = sim[i];
      if (me.ok === me.total) continue;
      const had = new Map(sim.map((x) => [x.c, x.ok]));
      const noLoss = (o) => this.simulate(o, from).every((x) => x.c === c || x.ok >= had.get(x.c));
      let pick = null;
      for (let j = i - 1; j >= 0; j--) {
        const cross = band(order[j]) !== band(c);
        if (cross && me.need > PLAN_DETOUR_MIN) break;
        const o = [...order.slice(0, j), c, ...order.slice(j, i), ...order.slice(i + 1)];
        const sc = score(o);
        if (sc > best && (!cross || noLoss(o))) { best = sc; pick = o; }
      }
      if (pick) order = pick;
    }
    return order;
  }

  /** Runs the planner on what select() is about to farm; keeps the plan for the dashboard and warns about misses. */
  makePlan(strict, extra) {
    const now = Date.now();
    strict = this.planOrder(strict, now);
    const a = this.simulate(strict, now);
    const from = a.length ? a[a.length - 1].next : now;
    extra = this.planOrder(extra, from);
    const b = this.simulate(extra, from);
    this.plan = [...a, ...b].map((x) => ({
      id: x.c.id, game: x.c.game.name, name: x.c.name, image: x.c.image || null,
      start: x.start, finish: x.finish, endAt: x.c.endAt, ok: x.ok, total: x.total, need: x.need,
    }));
    if (this.settings.planner?.on && this.settings.planner.warn) {
      this.planWarned ||= new Map();
      const list = this.settings.priority.map((p) => p.toLowerCase());
      for (const x of [...a, ...b]) {
        const miss = x.total - x.ok;
        if (!miss || (!x.c.linked && !list.includes(x.c.game.name.toLowerCase()))) continue;
        const key = `${x.c.id}:${miss}`;
        if (now - (this.planWarned.get(key) || 0) < PLAN_WARN_MS) continue;
        this.planWarned.set(key, now);
        const ends = new Date(endOf(x.c.endAt)).toLocaleString('en-GB', { weekday: 'short', hour: '2-digit', minute: '2-digit' });
        this.log(`Deadline: ${miss} of ${x.total} drops of ${x.c.game.name} (${x.c.name}) won't be done before it ends (${ends}) with the games ahead of it`);
        this.discord.deadline?.({ game: x.c.game.name, campaign: x.c.name, miss, total: x.total, endAt: x.c.endAt, image: x.c.image || x.c.game.boxArtURL });
      }
    }
    return [strict, extra];
  }

  // ---------- watch streaks ----------

  /** The streak channel to watch now: 'keep' while a streak watch runs, a live channel not yet watched this stream, or null. */
  async streakDue() {
    const sk = this.settings.streak;
    const cur = this.current?.streak;
    if (cur && Date.now() < cur.until) return 'keep';
    if (!sk?.channels.length) { this.streakLive = []; return null; }
    // Who's live is read even with the switch off, so the dashboard can show it.
    const live = await this.twitch.getStreams(sk.channels).catch(() => []);
    this.streakLive = live.filter((x) => x.live).map((x) => x.login.toLowerCase());
    if (!sk.on) return null;
    const done = (this.store.streaks ||= {});
    for (const l of sk.channels) {
      const x = live.find((st) => st.login.toLowerCase() === l);
      if (!x?.live || !x.broadcastId || this.badChannels.has(x.id)) continue;
      if (done[l]?.broadcastId === x.broadcastId) continue;
      return x;
    }
    return null;
  }

  /** A streak watch ended: got = Twitch paid the streak bonus. Remembered per stream. */
  streakDone(sk, got, points = 0) {
    const store = (this.store.streaks ||= {});
    const prev = store[sk.login];
    store[sk.login] = { broadcastId: sk.broadcastId, at: Date.now(), got, count: (prev?.count || 0) + (got ? 1 : 0), points: (prev?.points || 0) + points };
    if (got) this.day().streaks = (this.day().streaks || 0) + 1;
    this.save();
  }

  /** 'auto' or 'manual' for a campaign: its own override, else its game's, else the global switch. */
  claimModeOf(c) {
    const m = this.settings.claimModes || {};
    return m.campaigns?.[c.id] || m.games?.[c.game.name.toLowerCase()] || (this.settings.autoClaim === false ? 'manual' : 'auto');
  }

  clearHistory() {
    const n = this.store.claimed.length;
    this.store.claimed = [];
    this.save();
    this.log(`Drop history cleared (${n} entries)`);
    return n;
  }

  /** Adds a claimed drop to the history once (claimed by DropHound or by Twitch itself). */
  recordClaim(c, d) {
    if (this.recorded.has(d.id)) return;
    this.recorded.add(d.id);
    this.log(`Claimed "${d.name}" (${c.game.name})`);
    const entry = { name: d.name, game: c.game.name, image: d.image, at: new Date().toISOString() };
    this.store.claimed.unshift(entry);
    this.store.claimed = this.store.claimed.slice(0, 300);
    this.store.stats.totalClaimed++;
    this.day().claimed++;
    this.discord.claimed(entry);
    this.pushStatusCard();
    const camp = this.campaigns.find((x) => x.id === c.id) || c;
    if (camp.drops.every((x) => x.claimed) && !this.doneCamps.has(camp.id)) {
      this.doneCamps.add(camp.id);
      this.log(`All drops of ${camp.name} (${camp.game.name}) are claimed`);
      this.discord.gameDone({ game: camp.game.name, campaign: camp.name, image: camp.image || camp.game.boxArt });
    }
    this.save();
  }

  /**
   * Claims finished drops by pressing "Claim Now" on the real inventory page (Twitch
   * ignores claims sent straight to its API), then re-reads the inventory to confirm.
   */
  async claimReady() {
    const force = this.claimForce;
    this.claimForce = false;
    const ready = this.readyToClaim(force);
    if (!ready.length) return;
    this.claimBusy = true;
    try { await this.claimThese(ready, force); } finally { this.claimBusy = false; }
  }

  /** Earned drops to press Claim for now. `force`: also manual ones and ones that failed before. */
  readyToClaim(force = false) {
    const now = Date.now();
    const ready = [];
    const refused = new Set(!force && now < (this.store.claimRefused?.until || 0) ? this.store.claimRefused.ids : []);
    for (const c of this.campaigns) {
      if (!c.linked && !c.noLink) continue; // game rewards need a linked account to claim (farmUnlinked only watches)
      if (!force && this.claimModeOf(c) === 'manual') continue; // you claim these yourself
      for (const d of c.drops) {
        if (d.claimed || !d.claimId || d.cur < d.req) continue;
        if (force) { ready.push({ c, d }); continue; }
        if (refused.has(d.id)) continue;
        if (now - (this.claimTried.get(d.id) || 0) < CLAIM_RETRY_MS) continue;
        if ((this.claimFails.get(d.id) || 0) >= CLAIM_MANUAL_AFTER) continue;
        ready.push({ c, d });
      }
    }
    return ready;
  }

  async claimThese(ready, force) {
    const now = Date.now();
    for (const r of ready) this.claimTried.set(r.d.id, now);

    let clicked = 0, rejected = 0;
    try {
      // Only these drops: a campaign set to "claim myself" or an unlinked game must not be claimed along with them.
      const keep = this.campaigns.some((c) => ((!force && this.claimModeOf(c) === 'manual') || (!c.linked && !c.noLink)) && c.drops.some((d) => !d.claimed && d.claimId && d.cur >= d.req));
      ({ clicked, rejected } = await this.browser.claimAll(ready.map((r) => r.d.name.split(', ')[0]), keep));
    } catch (e) {
      this.log(`Claiming failed: ${e.message}`);
    }
    if (clicked) {
      await sleep(3000);
      await this.refresh();
    }
    if (rejected) {
      // Twitch refused the claim itself. Pressing on doesn't help, so these wait; drops that finish later still get one try.
      const old = this.store.claimRefused;
      const going = old && now < old.until && !force;
      const until = going ? old.until : now + CLAIM_REFUSED_MS;
      const left = ready.filter(({ d }) => !this.recorded.has(d.id)).map(({ d }) => d.id);
      this.store.claimRefused = { at: now, until, ids: [...new Set([...(going ? old.ids : []), ...left])].slice(-500) };
      const msg = `Twitch refused to let the miner claim your drops (failed integrity check). ${left.length} earned drops are waiting. Claim them yourself on https://www.twitch.tv/drops/inventory; the miner tries again at ${new Date(until).toLocaleTimeString('sv-SE').slice(0, 5)}`;
      this.log(msg);
      this.discord.problem('claim', msg);
      this.save();
      return;
    }
    if (clicked) delete this.store.claimRefused;
    for (const { c, d } of ready) {
      const fresh = this.campaigns.find((x) => x.id === c.id)?.drops.find((x) => x.id === d.id);
      if (clicked && (fresh?.claimed || this.recorded.has(d.id))) {
        this.recordClaim(c, d); // usually already done by refresh(); never counted twice
      } else {
        const n = (this.claimFails.get(d.id) || 0) + 1;
        this.claimFails.set(d.id, n);
        this.log(n >= CLAIM_MANUAL_AFTER
          ? `"${d.name}" couldn't be claimed automatically; it's listed under "Claim manually"`
          : `"${d.name}" isn't showing as claimed yet; will retry`);
      }
    }
    this.store.claimed = this.store.claimed.slice(0, 300);
    this.save();
  }

  // ---------- channel selection ----------

  async select() {
    for (const [id, at] of this.badChannels) if (Date.now() - at > BAD_CHANNEL_MS) this.badChannels.delete(id);
    const s = this.settings;
    let strict = this.candidates(false);
    let extra = s.priorityOnly && s.fallbackAny ? this.candidates(true).filter((c) => !strict.includes(c)) : [];
    [strict, extra] = this.makePlan(strict, extra);
    const top = strict[0] || extra[0];

    // Watch streak: a short visit to each streak channel once per stream (comes before drops).
    if (!s.forceIdle) {
      const due = await this.streakDue();
      if (due === 'keep') return;
      if (due) {
        this.log(`Watch streak: watching ${due.displayName} for up to ${s.streak.minutes} min to keep your streak`);
        this.session = null;
        this.noProgressSince = null;
        this.current = { channel: due, campaignId: null, gameId: due.gameId, gameName: due.gameName, idle: true,
          streak: { login: due.login.toLowerCase(), broadcastId: due.broadcastId, until: Date.now() + s.streak.minutes * 60_000 } };
        this.watchFails = 0;
        return;
      }
    }

    // Keep the current channel if it still streams the best game.
    if (!s.forceIdle && top && this.current && !this.current.idle && (this.current.gameId === top.game.id || this.current.campaignId === top.id)) {
      const ok = !top.allowChannels.length || top.allowChannels.includes(this.current.channel.login);
      if (ok) {
        const [info] = await this.twitch.getStreams([this.current.channel.login]);
        if (info?.live && (info.gameId === top.game.id || top.seenOn?.includes(this.current.channel.login))) {
          this.current.campaignId = top.id;
          this.hadDrops = true;
          return;
        }
        this.log(`${this.current.channel.displayName} went offline or changed game`);
      }
    }

    for (const [list, fallback] of s.forceIdle ? [] : [[strict, false], [extra, true]]) {
      const tried = new Set();
      for (const c of list) {
        const key = c.allowChannels.length ? c.id : c.game.id;
        if (tried.has(key)) continue;
        tried.add(key);
        const channel = await this.findChannel(c);
        if (!channel) continue;
        if (this.current?.channel.id !== channel.id || this.current?.campaignId !== c.id) {
          this.log(`Now watching ${channel.displayName} for ${c.game.name} (${c.name})${c.probe ? ' (trying it: checking that Twitch counts the minutes)' : fallback ? ' (fallback: not on your list)' : ''}`);
          this.session = null;
          this.noProgressSince = null;
        }
        this.current = { channel, campaignId: c.id, gameId: c.game.id, gameName: c.game.name, idle: false };
        this.watchFails = 0;
        this.hadDrops = true;
        return;
      }
    }

    // No drops to farm right now.
    const anyCands = strict.length || extra.length;
    if (this.hadDrops && !s.forceIdle) {
      this.hadDrops = false;
      this.log('No more drops to earn right now');
      this.discord.idle();
    }
    this.session = null;
    const daily = s.forceIdle ? null : await this.pickDailyWatch();
    if (daily) {
      if (this.current?.daily !== daily.game || this.current.channel.id !== daily.channel.id) {
        this.log(`Daily watch: ${daily.game} on ${daily.channel.displayName} (${Math.round(daily.left)} min left today)`);
      }
      this.current = { channel: daily.channel, campaignId: null, gameId: daily.channel.gameId, gameName: daily.game, idle: true, daily: daily.game };
      this.watchFails = 0;
      return;
    }
    const idleCh = s.idleChannels.length || s.idleFollowed ? await this.pickIdleChannel() : null;
    if (idleCh) {
      if (!this.current?.idle || this.current.channel.id !== idleCh.id) {
        this.log(`Watching ${idleCh.displayName} for channel points while there are no drops`);
      }
      this.current = { channel: idleCh, campaignId: null, gameId: idleCh.gameId, gameName: idleCh.gameName, idle: true };
      this.watchFails = 0;
      return;
    }
    this.current = null;
    if (s.forceIdle) this.setStatus('idleNoChannel', null, 'Idle watch is on, but none of your favourite channels is live');
    else if (anyCands) this.setStatus('noLive', null, 'No live drops-enabled streams for your games right now; checking again soon');
    else if (this.campaigns.length) this.setStatus('nothing', null, 'Nothing to watch: no unclaimed drops for your games');
    else this.setStatus('noCampaigns', null, 'No campaigns found yet');
  }

  async pickIdleChannel() {
    const logins = this.settings.idleChannels;
    const streams = logins.length ? await this.twitch.getStreams(logins).catch(() => []) : [];
    const byLogin = new Map(streams.map((st) => [st.login.toLowerCase(), st]));
    this.idleLive = streams.filter((st) => st.live).map((st) => st.login.toLowerCase());
    for (const l of logins) {
      const st = byLogin.get(l);
      if (st?.live && !this.badChannels.has(st.id)) return st;
    }
    if (this.settings.idleFollowed) {
      const followed = await this.twitch.followedLive().catch((e) => { this.log(`Couldn't read followed channels: ${e.message}`); return []; });
      // Keep watching the same followed channel while it's live.
      const cur = this.current?.idle && followed.find((st) => st.id === this.current.channel.id);
      if (cur) return cur;
      return followed.find((st) => !this.badChannels.has(st.id)) || null;
    }
    return null;
  }

  /** A live stream of a "daily watch" game that hasn't had its minutes today. */
  async pickDailyWatch() {
    const dw = this.settings.dailyWatch;
    if (!dw.games.length) return null;
    const done = this.day().daily || {};
    this.dailyNoLive ||= new Map();
    for (const game of dw.games) {
      const left = dw.minutes - (done[game] || 0);
      if (left <= 0) continue;
      if (this.current?.daily === game && !this.badChannels.has(this.current.channel.id)) {
        const [info] = await this.twitch.getStreams([this.current.channel.login]).catch(() => []);
        if (info?.live) return { game, channel: { ...this.current.channel, ...info }, left };
      }
      if (Date.now() - (this.dailyNoLive.get(game) || 0) < 5 * 60_000) continue;
      const list = (await this.twitch.gameStreams(game).catch(() => [])).filter((st) => !this.badChannels.has(st.id));
      if (this.settings.preferSmall) list.sort((a, b) => a.viewers - b.viewers);
      if (list[0]) return { game, channel: list[0], left };
      this.dailyNoLive.set(game, Date.now());
    }
    return null;
  }

  /** Inside the "only mine between" hours (or no schedule set). Local time. */
  inSchedule(now = new Date()) {
    const sc = this.settings.schedule;
    if (!sc.on) return true;
    const m = (x) => { const [h, mi] = x.split(':').map(Number); return h * 60 + mi; };
    const cur = now.getHours() * 60 + now.getMinutes();
    const a = m(sc.start);
    const b = m(sc.stop);
    if (a === b) return true;
    return a < b ? cur >= a && cur < b : cur >= a || cur < b;
  }

  async findChannel(c) {
    // Channels the wide search saw offering this campaign (also covers campaigns offered on other games' streams).
    if (c.seenOn?.length) {
      const live = await this.withoutBans((await this.twitch.getStreams(c.seenOn).catch(() => [])).filter((st) => st.live && !this.badChannels.has(st.id)));
      for (const st of live) {
        const offered = await this.twitch.getAvailableDrops(st.id).catch(() => []);
        if (offered.some((x) => x.id === c.id)) {
          this.channelList = { gameId: c.game.id, game: c.game.name, channels: live.slice(0, 10) };
          return st;
        }
      }
    }
    let list;
    if (c.allowChannels.length) {
      list = (await this.twitch.getStreams(c.allowChannels.slice(0, 300)))
        .filter((st) => st.live && st.gameId === c.game.id)
        .sort((a, b) => b.viewers - a.viewers);
    } else {
      if (!c.game.slug) c.game.slug = this.slugs.get(c.game.name) || await this.twitch.getGameSlug(c.game.name);
      if (!c.game.slug) return null;
      list = await this.twitch.getDropsStreams(c.game.slug);
    }
    list = list.filter((st) => !this.badChannels.has(st.id) && (!st.gameId || st.gameId === c.game.id));
    // Stay on the channel Twitch is already crediting (e.g. after a restart) instead of losing minutes to a switch.
    const lw = this.store.lastWatch;
    const stay = lw && Date.now() - lw.at < SWITCH_LAG_MS ? list.find((st) => st.login?.toLowerCase() === lw.login) : null;
    if (this.settings.preferSmall) list.sort((a, b) => (a.viewers || 0) - (b.viewers || 0));
    list = await this.followedFirst(await this.withoutBans(list.slice(0, 30)));
    if (stay && list.includes(stay)) list = [stay, ...list.filter((x) => x !== stay)];
    const keep = (st) => { if (st) this.channelList = { gameId: c.game.id, game: c.game.name, channels: list.slice(0, 10) }; return st || null; };
    if (c.source === 'inventory') return keep(list[0]);
    // A drops-enabled channel may run a different campaign: confirm this one is offered.
    for (const st of list.slice(0, 5)) {
      const offered = await this.twitch.getAvailableDrops(st.id).catch(() => []);
      if (offered.some((x) => x.id === c.id)) return keep(st);
    }
    return null;
  }

  /** Follows a drop session on another channel (null: there is none). True while its minutes are going up. */
  trackElsewhere(s) {
    if (!s) { this.elseMark = null; return false; }
    const channel = s.channel.name.toLowerCase(), cur = s.currentMinutesWatched || 0, m = this.elseMark;
    if (!m || m.channel !== channel) this.elseMark = { channel, dropId: s.dropID, cur, gained: 0, at: Date.now() };
    else if (m.dropId !== s.dropID) Object.assign(m, { dropId: s.dropID, cur, at: Date.now() }); // on to its next drop
    else if (cur > m.cur) Object.assign(m, { gained: m.gained + cur - m.cur, cur, at: Date.now() });
    return this.elseMark.gained > 0 && Date.now() - this.elseMark.at < ELSEWHERE_FRESH_MS;
  }

  /** How long to skip a campaign whose minutes go to a hidden drop: longer each time in a row. */
  phantomSkipHours(id) {
    const n = (this.store.phantomSkips[id]?.n || 0) + 1;
    this.store.phantomSkips[id] = { n, at: Date.now() };
    return PHANTOM_SKIP_H[Math.min(n, PHANTOM_SKIP_H.length) - 1];
  }

  async checkProgress() {
    const s = await this.twitch.getCurrentDrop(this.current.channel.id).catch(() => null);
    // Twitch can keep the session on a drop that is in no campaign it shows (an old or hidden one),
    // with the minutes far past its goal. The minutes rise there but earn nothing: not progress.
    const phantom = !!s?.dropID && (s.currentMinutesWatched || 0) > (s.requiredMinutesWatched || 0)
      && !this.campaigns.some((c) => c.drops.some((d) => d.id === s.dropID && !d.claimed));
    const counting = s?.dropID && !phantom && (s.channel?.name || '').toLowerCase() === this.current.channel.login.toLowerCase();
    const camp = this.campaigns.find((c) => c.id === this.current.campaignId);
    // Twitch credits drop minutes to one channel per account. If that is another channel, the
    // account is watching somewhere else (another device): the miner's minutes go there instead.
    let other = s?.channel?.name && !counting && !phantom ? s.channel.displayName || s.channel.name : null;
    // But after a switch Twitch also shows an old session (even hours old) until the first minute counts on the
    // new channel. Only a session whose minutes go up means that somebody is really watching there.
    const moving = this.trackElsewhere(other ? s : null);
    if (this.elseMark && this.elseMark.gained < ELSEWHERE_MIN) other = null;
    // Right after a switch Twitch keeps crediting the channel the miner just left: that's lag, not another device.
    if (other && Date.now() - (this.recentChannels.get(s.channel.name.toLowerCase()) || 0) < SWITCH_LAG_MS) other = null;
    if (other !== this.elsewhere) {
      if (other) this.log(`Twitch is crediting your drop minutes to ${other}, not ${this.current.channel.displayName}. Are you watching ${other} on another device? Twitch counts only one stream per account, so close it to let the miner farm.`);
      this.elsewhere = other;
    }
    if (!counting) {
      // Twitch isn't crediting this channel: account not linked, or the channel doesn't count.
      this.noProgressSince ||= Date.now();
      // A try only fails when the account isn't watching elsewhere; otherwise the test says nothing about linking.
      if (camp?.probe && !other && !moving && !phantom && Date.now() - this.noProgressSince > PROBE_MS) {
        this.store.linkProbe[camp.game.id] = { ok: false, at: Date.now() };
        this.log(`Twitch didn't count minutes for ${camp.game.name} after 10 min; your account is probably not linked. Skipping it for 24 h (link it on Twitch to farm it).`);
        camp.probe = false;
        this.current = null;
        this.session = null;
        this.noProgressSince = null;
        this.needRefresh = true;
        this.save();
        return;
      }
      // Watching elsewhere: switching campaigns wouldn't help, so wait (the dashboard shows why).
      // But a real viewer elsewhere makes the minutes go up. If they stay put, Twitch's session is
      // just stuck on that channel: treat it like no progress and farm something else for a while.
      if (other) {
        if (Date.now() - this.elseMark.at > NO_PROGRESS_MS) {
          this.log(`Twitch's drop session is stuck on ${other} at ${this.elseMark.cur} min and isn't counting anywhere. Farming something else for an hour.`);
          this.elseMark = null;
          this.elsewhere = null;
          other = null;
          this.noProgressSince = Date.now() - NO_PROGRESS_MS - 1; // falls through to the skip below
        }
      }
      if (!other && !moving && Date.now() - this.noProgressSince > NO_PROGRESS_MS) {
        const unlinked = camp && !camp.linked;
        const hours = phantom ? this.phantomSkipHours(this.current.campaignId) : 0;
        this.log(phantom
          ? `Twitch puts the minutes for ${camp?.name || 'this campaign'} (${camp?.game.name || '?'}) on a drop that isn't in any campaign (${s.currentMinutesWatched} of ${s.requiredMinutesWatched} min), so they don't count. Skipping it for ${hours} hours.`
          : unlinked
          ? `Twitch doesn't count minutes for ${camp.game.name} (${camp.name}) without a linked account. Skipping it for 6 hours.`
          : `No drop progress on ${camp?.game.name || 'this campaign'} after 15 min (is your game account linked?). Skipping it for an hour.`);
        this.stalled.set(this.current.campaignId, Date.now());
        this.stallMs.set(this.current.campaignId, phantom ? hours * 3600_000 : unlinked ? SKIP_GAME_MS : STALL_MS);
        this.current = null;
        this.session = null;
        this.noProgressSince = null;
        this.needRefresh = true;
      }
      return;
    }
    this.noProgressSince = null;
    // Twitch can report a session on this channel while the minutes never go up. Watch the real number.
    const cur = s.currentMinutesWatched || 0;
    const key = `${this.current.campaignId}|${this.current.channel.login}|${s.dropID}`;
    const m = this.progressMark;
    if (!m || m.key !== key || cur > m.cur) {
      if (m && m.key === key && cur > m.cur) this.stallCount.delete(this.current.campaignId); // it moves again
      this.progressMark = { key, cur, at: Date.now() };
    } else if (Date.now() - m.at > ((this.stallCount.get(this.current.campaignId) || 0) ? NO_PROGRESS_MS : CHANNEL_STALL_MS)) {
      const n = (this.stallCount.get(this.current.campaignId) || 0) + 1;
      this.stallCount.set(this.current.campaignId, n);
      if (n === 1) {
        // Often the channel (a rerun, a stuck player), not the campaign: try another channel first.
        this.log(`Twitch isn't adding minutes on ${this.current.channel.displayName} (stuck at ${cur} for ${Math.round(CHANNEL_STALL_MS / 60_000)} min); trying another channel`);
        this.badChannels.set(this.current.channel.id, Date.now());
        this.store.lastWatch = null;
        this.current = null;
        this.session = null;
        this.progressMark = null;
        this.needRefresh = true;
        return;
      }
      const ms = n > 2 ? SKIP_GAME_MS : STALL_MS; // 1st: other channel, 2nd: 1 h, then 6 h
      this.stallMs.set(this.current.campaignId, ms);
      this.log(`Twitch says it counts ${camp?.name || 'this campaign'} on ${this.current.channel.displayName}, but the minutes stayed at ${cur} for ${Math.round(NO_PROGRESS_MS / 60_000)} min. Skipping it for ${ms / 3600_000} h.`);
      this.stalled.set(this.current.campaignId, Date.now());
      this.current = null;
      this.session = null;
      this.progressMark = null;
      this.needRefresh = true;
      return;
    }
    if (camp?.probe && camp.drops.some((d) => d.id === s.dropID)) {
      this.store.linkProbe[camp.game.id] = { ok: true, at: Date.now() };
      camp.probe = false;
      camp.linked = true;
      this.log(`Twitch counts minutes for ${camp.game.name}: farming it`);
      this.save();
    }
    this.session = {
      dropId: s.dropID,
      cur: s.currentMinutesWatched || 0,
      req: s.requiredMinutesWatched || 0,
      channel: (s.channel?.name || '').toLowerCase(),
    };
    for (const c of this.campaigns) {
      const d = c.drops.find((x) => x.id === s.dropID);
      if (!d) continue;
      if (this.session.cur > d.cur) delete this.store.phantomSkips[c.id]; // it counts after all
      d.cur = Math.min(this.session.cur, d.req || this.session.cur);
      if (d.req && d.cur >= d.req) this.needRefresh = true; // claim on next tick
    }
  }

  // ---------- dashboard / Discord state ----------

  watchingInfo() {
    if (!this.current) return null;
    const camp = this.campaigns.find((c) => c.id === this.current.campaignId);
    let drop = null;
    if (this.session && !this.current.idle) {
      for (const c of this.campaigns) drop ||= c.drops.find((d) => d.id === this.session.dropId);
    }
    // Twitch can keep showing a finished drop for a while; show the one being worked on instead.
    const next = camp ? this.remainingDrops(camp)[0] : null;
    if (!drop || (next && (drop.claimed || (drop.req && drop.cur >= drop.req)))) drop = next;
    return {
      idle: !!this.current.idle,
      streak: this.current.streak ? { until: this.current.streak.until } : null,
      channel: this.current.channel,
      game: camp?.game || { name: this.current.gameName || '' },
      image: camp?.image || null,
      campaign: camp ? { id: camp.id, name: camp.name, endAt: camp.endAt } : null,
      drop,
      counting: !this.current.idle && !!this.session && this.session.channel === this.current.channel.login.toLowerCase(),
      elsewhere: !this.current.idle ? this.elsewhere || null : null,
      points: this.watchState?.points || null,
    };
  }

  pushStatusCard() {
    const s = this.settings;
    if (!s.statusCard || !s.webhookUrl) return;
    const w = this.watchingInfo();
    const d = this.day();
    this.discord.updateStatusCard({
      paused: !s.running,
      pauseUntil: !s.running ? this.pauseUntil : null,
      statusText: this.status,
      watching: w && {
        game: w.idle ? `${w.game.name || w.channel.displayName} (points)` : w.game.name,
        channel: w.channel.displayName,
        login: w.channel.login,
        drop: w.drop && { name: w.drop.name, cur: w.drop.cur, req: w.drop.req },
      },
      minutesToday: Math.round(Object.values(d.min).reduce((a, b) => a + b, 0) + d.idleMin),
      claimedToday: d.claimed,
    });
  }

  stats() {
    const days = [];
    for (let i = 13; i >= 0; i--) {
      const dt = new Date(Date.now() - i * 86400_000).toLocaleDateString('sv-SE');
      const d = this.store.stats.days[dt] || { min: {}, idleMin: 0, chests: 0, claimed: 0 };
      days.push({
        date: dt,
        drops: Math.round(Object.values(d.min).reduce((a, b) => a + b, 0)),
        idle: Math.round(d.idleMin),
        chests: d.chests,
        claimed: d.claimed,
      });
    }
    const games = {};
    let chests = 0;
    let claimed = 0;
    for (const d of Object.values(this.store.stats.days)) {
      for (const [g, m] of Object.entries(d.min)) games[g] = (games[g] || 0) + m;
      chests += d.chests;
      claimed += d.claimed;
    }
    return {
      days,
      games: Object.entries(games).map(([name, min]) => ({ name, min: Math.round(min) })).sort((a, b) => b.min - a.min).slice(0, 12),
      chests,
      claimed,
    };
  }

  manualClaims() {
    const out = [];
    for (const c of this.campaigns) {
      for (const d of c.drops) {
        if (d.claimed || !d.claimId || d.cur < d.req) continue;
        const manual = this.claimModeOf(c) === 'manual';
        if (c.linked && !manual && !this.store.claimRefused?.ids.includes(d.id) && (this.claimFails.get(d.id) || 0) < CLAIM_MANUAL_AFTER) continue;
        out.push({ name: d.name, image: d.image, game: c.game.name, linked: c.linked, linkUrl: c.linkUrl, byChoice: manual });
      }
    }
    return out;
  }

  /** Twitch shows the balance like "12,480" or "12.4K"; keep a number and a history per channel. */
  recordPoints(login, text, exact = false) {
    let bal;
    if (exact) bal = Math.round(Number(text));
    else {
      const m = String(text).replace(/,/g, '').match(/([\d.]+)\s*([KkMm])?/);
      if (!m) return;
      bal = Math.round(parseFloat(m[1]) * (m[2] ? (/k/i.test(m[2]) ? 1e3 : 1e6) : 1));
    }
    if (!Number.isFinite(bal)) return;
    const key = login.toLowerCase();
    // "12.4K" from the page is rounded; don't let it overwrite a recent exact number.
    const last = this.store.points[key];
    if (!exact && last?.exact && Date.now() - last.at < 10 * 60_000 && Math.abs(last.bal - bal) <= bal * 0.01) return;
    const prev = this.store.points[key]?.bal;
    if (prev != null && bal > prev && bal - prev < 20_000) this.day().points = (this.day().points || 0) + (bal - prev);
    const now = Date.now();
    this.store.points[key] = { bal, at: now, exact };
    for (const g of this.settings.pointsGoals) {
      if (g.channel !== key) continue;
      if (!g.hit && bal >= g.goal) {
        g.hit = true;
        this.log(`Channel points goal reached on ${key}: ${bal} / ${g.goal}`);
        this.discord.goal({ channel: key, balance: bal, goal: g.goal });
      } else if (g.hit && bal < g.goal) g.hit = false;
    }
    const hist = (this.store.pointsHist[key] ||= []);
    if (!hist.length || now - hist[hist.length - 1][0] > 30 * 60_000) hist.push([now, bal]);
    else hist[hist.length - 1] = [hist[hist.length - 1][0], bal];
    while (hist.length && now - hist[0][0] > 30 * 86400_000) hist.shift();
  }

  // ---------- live events from the watched channel: predictions, moments, points ----------

  onLiveEvent(ev) {
    const ch = this.current?.channel;
    if (!ch) return;
    const sameChannel = (id) => id != null && String(id) === String(ch.id);
    if (ev.kind === 'points') {
      const g = ev.data.point_gain;
      if (g?.reason_code === 'WATCH_STREAK') {
        const l = ch.login.toLowerCase(), pts = g.total_points || 0;
        this.log(`Watch streak bonus on ${ch.displayName}: +${pts} points`);
        if (this.current.streak && sameChannel(g.channel_id ?? ev.data.channel_id ?? ch.id)) {
          this.streakDone(this.current.streak, true, pts);
          this.current = null;
          this.needRefresh = true;
          this.wake();
        } else if (this.settings.streak?.channels.includes(l) && ch.broadcastId) {
          this.streakDone({ login: l, broadcastId: ch.broadcastId }, true, pts); // got it while farming drops there
        }
      }
      const b = ev.data.balance;
      if (b && sameChannel(b.channel_id) && Number.isFinite(b.balance)) this.recordPoints(ch.login, b.balance, true);
      return;
    }
    if (ev.kind === 'moment') {
      const id = ev.data.moment_id || ev.data.momentID;
      if (!id || !this.settings.claimMoments) return;
      this.momentsSeen ||= new Set();
      if (this.momentsSeen.has(id)) return;
      this.momentsSeen.add(id);
      this.twitch.claimMoment(id).then(() => {
        this.day().moments = (this.day().moments || 0) + 1;
        this.log(`Claimed a moment on ${ch.displayName}`);
      }).catch((e) => this.log(`Couldn't claim a moment on ${ch.displayName}: ${e.message}`));
      return;
    }
    if (ev.kind === 'prediction') this.onPrediction(ev.type, ev.data.event, ch);
    if (ev.kind === 'drop') this.onDropEvent(ev.type, ev.data, ch);
  }

  /** Twitch's own drop events from the page: progress right away, and claims the moment a drop is done. */
  onDropEvent(type, data, ch) {
    const id = data.drop_id;
    if (!id) return;
    const camp = this.campaigns.find((c) => c.drops.some((d) => d.id === id));
    const drop = camp?.drops.find((d) => d.id === id);
    if (!drop) { this.needRefresh = true; return; } // a drop we don't know yet: re-read the inventory
    if (type === 'drop-progress') {
      const cur = Number(data.current_progress_min);
      if (!Number.isFinite(cur)) return;
      // Twitch counts minutes per campaign: move every drop of it by the same amount.
      const delta = cur - drop.cur;
      if (delta > 0) { this.stallCount.delete(camp.id); delete this.store.phantomSkips[camp.id]; } // it moves again
      for (const d of camp.drops) if (!d.claimed) d.cur = Math.max(0, Math.min(d.req, d.cur + delta));
      drop.cur = Math.min(drop.req, cur);
      if (this.current?.campaignId === camp.id) {
        this.noProgressSince = null;
        this.progressMark = { key: `${camp.id}|${ch.login}|${id}`, cur, at: Date.now() };
        this.session = { dropId: id, cur, req: drop.req, channel: ch.login.toLowerCase() };
        this.elsewhere = null;
        this.elseMark = null;
      }
      if (drop.req && cur >= drop.req) { this.needRefresh = true; this.wake(); }
    } else if (type === 'drop-claim') {
      if (data.drop_instance_id) drop.claimId = data.drop_instance_id;
      drop.cur = drop.req;
      this.log(`"${drop.name}" is ready to claim`);
      this.needRefresh = true;
      this.wake();
    }
  }

  onPrediction(type, event, ch) {
    if (!event?.id) return;
    const known = this.predictions.get(event.id);
    if (known) known.event = event;
    const cfg = this.settings.bets;
    if (type === 'event-created' && !known && String(event.channel_id) === String(ch.id)) {
      const allowed = !cfg.channels.length || cfg.channels.includes(ch.login.toLowerCase());
      if (!cfg.on || !allowed) {
        this.log(`Prediction "${event.title}" on ${ch.displayName} (auto-bet ${cfg.on ? 'not on for this channel' : 'is off'})`);
        return;
      }
      const delay = this.betDelay(event, cfg);
      const p = { event, login: ch.login, displayName: ch.displayName, timer: null };
      p.timer = setTimeout(() => this.placeBet(event.id).catch((e) => this.log(`Bet failed: ${e.message}`)), delay * 1000);
      this.predictions.set(event.id, p);
      this.log(`Prediction "${event.title}" on ${ch.displayName}: deciding in ${Math.round(delay)} s`);
      return;
    }
    const status = event.status;
    if (status === 'LOCKED' || status === 'RESOLVED' || status === 'CANCELED' || type === 'event-locked' || type === 'event-ended') {
      if (known?.timer) { clearTimeout(known.timer); known.timer = null; }
    }
    if (status === 'RESOLVED' || status === 'CANCELED') {
      this.predictions.delete(event.id);
      this.settleBet(event);
    }
  }

  /** Bet `delay` seconds before the voting closes, so the vote split is close to final. */
  betDelay(event, cfg) {
    const win = event.prediction_window_seconds;
    const created = Date.parse(event.created_at);
    if (!win || Number.isNaN(created)) return cfg.delay;
    const left = win - (Date.now() - created) / 1000;
    return Math.max(left - Math.max(cfg.delay, 3), 0.5);
  }

  /** Picks an outcome by strategy (same rules as TwitchDropsMiner). Returns { outcome, fraction? } or null. */
  chooseOutcome(outcomes, cfg) {
    if (!outcomes || outcomes.length < 2) return null;
    const pts = (o) => o.total_points || 0;
    const users = (o) => o.total_users || 0;
    const totalPts = outcomes.reduce((a, o) => a + pts(o), 0);
    const totalUsers = outcomes.reduce((a, o) => a + users(o), 0);
    const best = (key) => { const o = [...outcomes].sort((a, b) => key(b) - key(a))[0]; return key(o) > 0 ? { outcome: o } : null; };
    switch (cfg.strategy) {
      case 'MOST_VOTED': return best(users);
      case 'HIGH_ODDS': return best((o) => (pts(o) ? totalPts / pts(o) : 0));
      case 'PERCENTAGE': return best(pts);
      case 'VALUE': {
        if (totalUsers < 10 || !totalPts) return null;
        let pick = null;
        for (const o of outcomes) {
          if (!pts(o)) continue;
          const chance = (users(o) + 1) / (totalUsers + outcomes.length);
          const payout = totalPts / pts(o);
          const ev = chance * payout - 1;
          if (payout >= 1.3 && ev >= 0.1 && (!pick || ev > pick.ev)) pick = { outcome: o, ev, fraction: (ev / (payout - 1)) * 0.25 };
        }
        return pick;
      }
      default: { // SMART: back the crowd only when it clearly agrees
        if (!totalUsers) return null;
        const [a, b] = [...outcomes].sort((x, y) => users(y) - users(x));
        const gap = Math.abs(users(a) - users(b)) / totalUsers * 100;
        return gap >= cfg.gap ? { outcome: a } : null;
      }
    }
  }

  async placeBet(id) {
    const p = this.predictions.get(id);
    if (!p) return;
    p.timer = null;
    const { event } = p;
    if (event.status && event.status !== 'ACTIVE') return;
    const cfg = this.settings.bets;
    if (!cfg.on) return;
    const pick = this.chooseOutcome(event.outcomes, cfg);
    if (!pick) { this.log(`Prediction "${event.title}": no outcome fits the ${cfg.strategy} strategy, not betting`); return; }
    const balance = await this.twitch.channelPoints(p.login).catch(() => null) ?? this.store.points[p.login.toLowerCase()]?.bal ?? 0;
    if (balance < cfg.minBalance) { this.log(`Prediction "${event.title}": balance ${balance} is under your minimum ${cfg.minBalance}, not betting`); return; }
    let amount = pick.fraction != null ? Math.floor(balance * pick.fraction) : Math.floor(balance * cfg.percent / 100);
    amount = Math.min(amount, cfg.max, 250_000, balance);
    if (pick.fraction == null) amount = Math.max(amount, 10);
    if (amount < 10 || amount > balance) { this.log(`Prediction "${event.title}": bet would be under 10 points, not betting`); return; }
    try {
      await this.twitch.makePrediction(event.id, pick.outcome.id, amount);
    } catch (e) {
      this.log(`Twitch refused the bet on "${event.title}": ${e.message}`);
      return;
    }
    const bet = {
      id: event.id, at: new Date().toISOString(), channel: p.login, title: String(event.title || '').slice(0, 200),
      outcome: String(pick.outcome.title || '').slice(0, 120), outcomeId: pick.outcome.id, amount, strategy: cfg.strategy, result: 'PENDING',
    };
    this.store.bets.unshift(bet);
    this.store.bets = this.store.bets.slice(0, 300);
    this.save();
    this.log(`Bet ${amount} points on "${bet.outcome}" in "${bet.title}" (${p.displayName}, ${cfg.strategy})`);
    this.discord.bet(bet);
  }

  settleBet(event) {
    const bet = this.store.bets.find((b) => b.id === event.id && b.result === 'PENDING');
    if (!bet) return;
    const win = event.winning_outcome_id;
    if (event.status === 'CANCELED' || !win) bet.result = 'REFUND';
    else if (win === bet.outcomeId) {
      const total = event.outcomes.reduce((a, o) => a + (o.total_points || 0), 0);
      const mine = event.outcomes.find((o) => o.id === bet.outcomeId)?.total_points || 0;
      bet.result = 'WIN';
      bet.payout = mine ? Math.floor(bet.amount * total / mine) : bet.amount;
    } else bet.result = 'LOSE';
    const net = bet.result === 'WIN' ? bet.payout - bet.amount : bet.result === 'LOSE' ? -bet.amount : 0;
    this.day().betNet = (this.day().betNet || 0) + net;
    this.save();
    this.log(`Prediction "${bet.title}": ${bet.result.toLowerCase()} (${net >= 0 ? '+' : ''}${net} points)`);
    this.discord.bet(bet);
  }

  betStats() {
    const done = this.store.bets.filter((b) => b.result !== 'PENDING');
    const won = done.filter((b) => b.result === 'WIN').length;
    const lost = done.filter((b) => b.result === 'LOSE').length;
    const net = done.reduce((a, b) => a + (b.result === 'WIN' ? b.payout - b.amount : b.result === 'LOSE' ? -b.amount : 0), 0);
    return { total: this.store.bets.length, won, lost, net };
  }

  // ---------- Discord bot commands ----------

  async botCommand(name) {
    const w = this.watchingInfo();
    switch (name) {
      case 'status': {
        const d = this.day();
        const lines = [`**${this.settings.running ? this.status : 'Paused'}**`];
        if (w?.drop) lines.push(`${w.game.name}: ${w.drop.name} ${w.drop.cur}/${w.drop.req} min`);
        lines.push(`Today: ${d.claimed} drops, ${Math.round(Object.values(d.min).reduce((a, b) => a + b, 0) + d.idleMin)} min watched, ${d.points || 0} points`);
        return lines.join('\n');
      }
      case 'pause': this.updateSettings({ running: false }); return 'Mining paused.';
      case 'resume': this.updateSettings({ running: true }); return 'Mining resumed.';
      case 'skip': return this.skipCurrentGame() ? 'Skipped the current game for 6 hours.' : 'Not farming a game right now.';
      case 'idle': this.updateSettings({ forceIdle: !this.settings.forceIdle }); return this.settings.forceIdle ? 'Idle watch is on (channel points only).' : 'Idle watch is off; back to drops.';
      case 'check': this.checkNow(); return 'Looking for drops now.';
      case 'history': {
        const list = this.store.claimed.slice(0, 10);
        return list.length ? list.map((c) => `• ${c.name} (${c.game}) · <t:${Math.floor(Date.parse(c.at) / 1000)}:R>`).join('\n') : 'No drops claimed yet.';
      }
      default: return 'Unknown command.';
    }
  }

  // ---------- health ----------

  health() {
    const now = Date.now();
    const tickAgo = this.lastTick ? Math.round((now - this.lastTick) / 1000) : null;
    const checks = {
      loop: tickAgo != null && tickAgo < 180,
      twitchLogin: this.auth.status === 'ok',
      serverBrowser: this.web.status === 'ok',
      playing: !this.current || !!this.watchState?.playing || now - this.lastPlaying < 5 * 60_000,
    };
    return {
      ok: Object.values(checks).every(Boolean),
      checks,
      uptimeSec: Math.round((now - this.startedAt) / 1000),
      lastTickSecAgo: tickAgo,
      lastPlayingSecAgo: this.current ? Math.round((now - this.lastPlaying) / 1000) : null,
      status: this.status,
      browserRunning: this.browser.running,
      liveEvents: this.browser.wsInfo,
      discordBot: { state: this.bot.state, user: this.bot.user, error: this.bot.error },
      memoryMb: Math.round(process.memoryUsage().rss / 1e6),
      node: process.version,
    };
  }

  // ---------- backup / restore ----------

  /** Settings and history, never the Twitch tokens. */
  backup() {
    const { statusMessageId, discordBot, telegram, ...settings } = this.settings;
    return {
      app: 'drops-miner', version: 1, createdAt: new Date().toISOString(),
      settings: { ...settings, discordBot: { ownerId: discordBot?.ownerId || '' }, telegram: { chatId: telegram?.chatId || '' } },
      bets: this.store.bets,
      claimed: this.store.claimed,
      stats: this.store.stats,
      points: this.store.points,
      pointsHist: this.store.pointsHist,
    };
  }

  /** One file per day in data/backups, the newest 14 kept. */
  autoBackup() {
    const name = `backup-${today()}.json`;
    if (this.lastAutoBackup === name) return;
    fs.mkdirSync(this.backupDir, { recursive: true });
    const file = path.join(this.backupDir, name);
    if (!fs.existsSync(file)) {
      fs.writeFileSync(file, JSON.stringify(this.backup()), { mode: 0o600 });
      this.log(`Saved daily backup ${name}`);
    }
    this.lastAutoBackup = name;
    const old = fs.readdirSync(this.backupDir).filter((f) => /^backup-\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort().slice(0, -14);
    for (const f of old) fs.unlinkSync(path.join(this.backupDir, f));
  }

  listBackups() {
    try {
      return fs.readdirSync(this.backupDir).filter((f) => /^backup-\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort().reverse()
        .map((f) => ({ name: f, size: fs.statSync(path.join(this.backupDir, f)).size }));
    } catch { return []; }
  }

  readBackupFile(name) {
    if (!/^backup-\d{4}-\d{2}-\d{2}\.json$/.test(String(name))) return null;
    try { return fs.readFileSync(path.join(this.backupDir, name)); } catch { return null; }
  }

  historyCsv() {
    const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    return ['claimed_at,game,drop', ...this.store.claimed.map((c) => [c.at, c.game, c.name].map(q).join(','))].join('\r\n') + '\r\n';
  }

  /** Merges a backup into the current data: nothing that exists here is lost. */
  restore(b, { settings = true, history = true } = {}) {
    if (!b || b.app !== 'drops-miner' || typeof b !== 'object') throw new Error('That file is not a Drops Miner backup.');
    // Keep a copy of the current state first, in case the restore was a mistake.
    fs.mkdirSync(this.backupDir, { recursive: true });
    fs.writeFileSync(path.join(this.backupDir, `before-restore-${Date.now()}.json`), JSON.stringify(this.backup()), { mode: 0o600 });
    const res = { drops: 0, days: 0, settings: false };
    if (history) {
      const key = (c) => `${c.at}|${c.name}`;
      const have = new Set(this.store.claimed.map(key));
      const add = (Array.isArray(b.claimed) ? b.claimed : [])
        .filter((c) => c && typeof c.name === 'string' && typeof c.at === 'string' && !have.has(key(c)))
        .map((c) => ({ name: c.name.slice(0, 200), game: String(c.game || '').slice(0, 120), image: /^https:\/\//.test(c.image || '') ? c.image : null, at: c.at }));
      res.drops = add.length;
      this.store.claimed = [...this.store.claimed, ...add].sort((x, y) => Date.parse(y.at) - Date.parse(x.at)).slice(0, 300);
      const days = b.stats?.days && typeof b.stats.days === 'object' ? b.stats.days : {};
      for (const [d, v] of Object.entries(days)) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || !v || typeof v !== 'object') continue;
        const cur = this.store.stats.days[d];
        if (!cur) { this.store.stats.days[d] = { min: { ...(v.min || {}) }, idleMin: +v.idleMin || 0, chests: +v.chests || 0, claimed: +v.claimed || 0, points: +v.points || 0 }; res.days++; continue; }
        for (const k of ['idleMin', 'chests', 'claimed', 'points', 'moments']) cur[k] = Math.max(+cur[k] || 0, +v[k] || 0);
        for (const [g, m] of Object.entries(v.min || {})) cur.min[g] = Math.max(cur.min[g] || 0, +m || 0);
      }
      const haveBets = new Set(this.store.bets.map((x) => x.id));
      const bets = (Array.isArray(b.bets) ? b.bets : []).filter((x) => x && typeof x.id === 'string' && !haveBets.has(x.id) && Number.isFinite(+x.amount))
        .map((x) => ({ id: x.id, at: String(x.at), channel: String(x.channel || ''), title: String(x.title || '').slice(0, 200), outcome: String(x.outcome || '').slice(0, 120), outcomeId: String(x.outcomeId || ''), amount: +x.amount, strategy: String(x.strategy || ''), result: ['WIN', 'LOSE', 'REFUND'].includes(x.result) ? x.result : 'UNKNOWN', payout: +x.payout || undefined }));
      this.store.bets = [...this.store.bets, ...bets].sort((x, y) => Date.parse(y.at) - Date.parse(x.at)).slice(0, 300);
      this.store.stats.totalClaimed = Math.max(this.store.stats.totalClaimed || 0, +b.stats?.totalClaimed || 0, this.store.claimed.length);
      for (const [ch, v] of Object.entries(b.points || {})) {
        if (!this.store.points[ch] || (v?.at || 0) > (this.store.points[ch].at || 0)) this.store.points[ch] = { bal: +v.bal || 0, at: +v.at || 0 };
      }
      for (const [ch, arr] of Object.entries(b.pointsHist || {})) {
        if (!Array.isArray(arr)) continue;
        const m = new Map((this.store.pointsHist[ch] || []).map((x) => [x[0], x[1]]));
        for (const x of arr) if (Array.isArray(x) && Number.isFinite(+x[0]) && Number.isFinite(+x[1])) m.set(+x[0], +x[1]);
        this.store.pointsHist[ch] = [...m.entries()].sort((x, y) => x[0] - y[0]).slice(-2000);
      }
    }
    this.save();
    if (settings && b.settings && typeof b.settings === 'object') {
      const { running, statusMessageId, pointsGoals, ...rest } = b.settings;
      if (rest.discordBot?.ownerId) rest.discordBot = { ownerId: rest.discordBot.ownerId }; else delete rest.discordBot;
      if (rest.telegram?.chatId) rest.telegram = { chatId: rest.telegram.chatId }; else delete rest.telegram;
      if (rest.webhookUrl && !Discord.valid(rest.webhookUrl)) delete rest.webhookUrl;
      if (Array.isArray(pointsGoals)) rest.pointsGoals = pointsGoals;
      this.updateSettings(rest); // validates every field
      res.settings = true;
    }
    this.log(`Restored backup from ${b.createdAt || 'unknown date'}: ${res.drops} drops added${res.settings ? ', settings restored' : ''}`);
    return res;
  }

  /** Browse/search Twitch categories for the game picker. Top list is cached for 10 minutes. */
  async categories(q) {
    q = String(q || '').trim().slice(0, 80);
    if (q) return this.twitch.searchCategories(q);
    if (!this.topCats || Date.now() - this.topCats.at > 10 * 60_000) {
      this.topCats = { at: Date.now(), list: await this.twitch.topCategories(60) };
    }
    return this.topCats.list;
  }

  /** Switch to another drops channel of the same game (picked on the dashboard). */
  watchChannel(login) {
    const ch = this.channelList?.channels.find((x) => x.login.toLowerCase() === String(login).toLowerCase());
    if (!ch || !this.current || this.current.idle || this.channelList.gameId !== this.current.gameId) return false;
    this.current.channel = ch;
    this.session = null;
    this.noProgressSince = null;
    this.watchFails = 0;
    this.log(`Switched to ${ch.displayName} (picked on the dashboard)`);
    this.wake();
    return true;
  }

  snapshot() {
    const now = Date.now();
    const priorityOrder = (c) => this.rank(c, true) ?? 999;
    return {
      pauseUntil: !this.settings.running ? this.pauseUntil : null,
      auth: {
        status: this.auth.status,
        login: this.user?.login || null,
        userCode: this.auth.userCode,
        verificationUri: this.auth.verificationUri,
        expiresAt: this.auth.expiresAt,
        error: this.auth.error,
      },
      web: this.web,
      desktop: !!process.env.DH_DESKTOP,
      update: this.update || null, // Windows app: a newer version is out
      activating: !!this.activating,
      browser: {
        running: this.browser.running,
        playing: !!this.watchState?.playing,
        note: this.watchState?.note || '',
        hasScreenshot: !!this.browser.screenshot,
      },
      status: this.status,
      statusCode: this.statusCode,
      statusArg: this.statusArg,
      settings: { ...this.settings, discordBot: { ownerId: this.settings.discordBot.ownerId, hasToken: !!this.settings.discordBot.token }, telegram: { chatId: this.settings.telegram.chatId, hasToken: !!this.settings.telegram.token } },
      watching: this.watchingInfo(),
      fullList: !!this.campaignList,
      avatars: Object.fromEntries([...this.avatars].filter(([, v]) => v)),
      gameArt: Object.fromEntries([...this.gameArt].filter(([, v]) => v)),
      campaigns: [...this.campaigns]
        .sort((a, b) => priorityOrder(a) - priorityOrder(b) || t(a.endAt) - t(b.endAt))
        .map((c) => ({
          ...c,
          active: this.isActive(c, now),
          stalled: this.isStalled(c),
          skipped: this.isSkipped(c),
          excluded: this.isExcluded(c),
          remaining: this.remainingDrops(c, now).length,
          drops: c.drops.map((d) => ({ ...d, blacklisted: this.isBlacklisted(d) })),
        })),
      manualClaims: this.manualClaims(),
      claim: { waiting: this.readyToClaim(true).length, busy: this.claimBusy || this.claimForce, refusedAt: this.store.claimRefused?.at || null, until: this.store.claimRefused?.until || null },
      plan: this.plan || [],
      streaks: this.store.streaks || {},
      watchStreaks: this.store.watchStreaks || {},
      gameSeen: this.store.gameSeen || {},
      streakLive: this.streakLive || [],
      claimed: this.store.claimed,
      channelList: this.current && !this.current.idle ? this.channelList : null,
      points: this.store.points,
      pointsHist: this.store.pointsHist,
      totalClaimed: this.store.stats.totalClaimed,
      idleLive: this.idleLive || [],
      bets: this.store.bets.slice(0, 100),
      betStats: this.betStats(),
      pendingPredictions: [...this.predictions.values()].map((p) => ({ title: p.event.title, channel: p.displayName, waiting: !!p.timer })),
      bot: { state: this.bot.state, user: this.bot.user, error: this.bot.error },
      health: this.health(),
      inSchedule: this.inSchedule(),
      stats: this.stats(),
      today: { ...this.day(), min: undefined, minutes: Math.round(Object.values(this.day().min).reduce((a, b) => a + b, 0)) },
      logs: this.logs.slice(-150),
    };
  }
}
