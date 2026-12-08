// Optional Discord bot: slash commands (/status, /pause, /resume, /skip, /idle, /check,
// /history) to control the miner from Discord. Only the owner's Discord user id may use them.
// It connects out to Discord's gateway, so nothing on the VPS has to be opened up.

const API = 'https://discord.com/api/v10';

const COMMANDS = [
  { name: 'status', description: 'What the drops miner is doing right now' },
  { name: 'pause', description: 'Pause mining' },
  { name: 'resume', description: 'Resume mining' },
  { name: 'skip', description: 'Skip the current game for 6 hours' },
  { name: 'idle', description: 'Turn idle watch (channel points only) on or off' },
  { name: 'check', description: 'Look for new drops now' },
  { name: 'history', description: 'The last claimed drops' },
];

export class DiscordBot {
  /** handle(command) returns { content, embeds } or a string. */
  constructor({ log, handle }) {
    this.log = log;
    this.handle = handle;
    this.token = null;
    this.ownerId = null;
    this.ws = null;
    this.hb = null;
    this.seq = null;
    this.acked = true;
    this.retry = 0;
    this.timer = null;
    this.state = 'off'; // off | connecting | ready | error
    this.error = null;
    this.user = null;
  }

  configure(token, ownerId) {
    token = token || null;
    if (token === this.token && ownerId === this.ownerId) return;
    const restart = token !== this.token;
    this.token = token;
    this.ownerId = ownerId || null;
    if (!restart) return;
    this.stop();
    if (token) this.connect();
  }

  stop() {
    clearTimeout(this.timer);
    clearInterval(this.hb);
    const ws = this.ws;
    this.ws = null;
    try { ws?.close(1000); } catch {}
    this.state = this.token ? this.state : 'off';
    if (!this.token) { this.user = null; this.error = null; }
  }

  async rest(method, route, body) {
    const res = await fetch(API + route, {
      method,
      headers: { Authorization: `Bot ${this.token}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) throw new Error(`Discord ${res.status}`);
    return res.status === 204 ? null : res.json().catch(() => null);
  }

  async connect() {
    if (typeof WebSocket === 'undefined') { this.state = 'error'; this.error = 'Needs Node 22 or newer'; return; }
    this.state = 'connecting';
    let url;
    try { url = (await this.rest('GET', '/gateway/bot')).url; } catch (e) {
      this.state = 'error';
      this.error = e.message.includes('401') ? 'Discord rejected the bot token' : e.message;
      this.log(`Discord bot: ${this.error}`);
      if (!e.message.includes('401')) this.later();
      return;
    }
    const ws = new WebSocket(`${url}/?v=10&encoding=json`);
    this.ws = ws;
    ws.onmessage = (e) => this.onPacket(ws, JSON.parse(e.data));
    ws.onclose = (e) => {
      if (this.ws !== ws) return;
      this.ws = null;
      clearInterval(this.hb);
      if ([4004, 4010, 4011, 4012, 4013, 4014].includes(e.code)) {
        this.state = 'error';
        this.error = e.code === 4004 ? 'Discord rejected the bot token' : `Discord closed the connection (${e.code})`;
        this.log(`Discord bot: ${this.error}`);
        return;
      }
      this.later();
    };
    ws.onerror = () => {};
  }

  later() {
    if (!this.token) return;
    const wait = Math.min(300_000, 5000 * 2 ** this.retry++);
    this.timer = setTimeout(() => { if (this.token && !this.ws) this.connect(); }, wait);
  }

  send(ws, op, d) { if (ws.readyState === 1) ws.send(JSON.stringify({ op, d })); }

  async onPacket(ws, p) {
    if (p.s != null) this.seq = p.s;
    if (p.op === 10) {
      clearInterval(this.hb);
      this.acked = true;
      this.hb = setInterval(() => {
        if (!this.acked) { try { ws.close(4000); } catch {} return; }
        this.acked = false;
        this.send(ws, 1, this.seq);
      }, p.d.heartbeat_interval);
      this.send(ws, 2, { token: this.token, intents: 0, properties: { os: 'linux', browser: 'drops-miner', device: 'drops-miner' } });
    } else if (p.op === 11) {
      this.acked = true;
    } else if (p.op === 1) {
      this.send(ws, 1, this.seq);
    } else if (p.op === 7 || p.op === 9) {
      try { ws.close(4000); } catch {}
    } else if (p.op === 0 && p.t === 'READY') {
      this.retry = 0;
      this.state = 'ready';
      this.error = null;
      this.user = p.d.user?.username || null;
      this.appId = p.d.application?.id;
      try {
        await this.rest('PUT', `/applications/${this.appId}/commands`, COMMANDS);
      } catch (e) { this.log(`Discord bot: couldn't register commands (${e.message})`); }
      this.log(`Discord bot connected as ${this.user}`);
    } else if (p.op === 0 && p.t === 'INTERACTION_CREATE') {
      this.onInteraction(p.d).catch((e) => this.log(`Discord bot: ${e.message}`));
    }
  }

  async onInteraction(i) {
    if (i.type !== 2) return;
    const userId = i.member?.user?.id || i.user?.id;
    let reply;
    if (!this.ownerId || userId !== this.ownerId) {
      reply = { content: 'Only the owner of this miner can use these commands.' };
    } else {
      try {
        const r = await this.handle(i.data.name);
        reply = typeof r === 'string' ? { content: r } : r;
      } catch (e) {
        reply = { content: `Error: ${e.message}` };
      }
    }
    await this.rest('POST', `/interactions/${i.id}/${i.token}/callback`, {
      type: 4,
      data: { ...reply, flags: 64, allowed_mentions: { parse: [] } },
    });
  }
}
