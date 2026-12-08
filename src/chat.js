// Reads the chat of the channel being watched, anonymously and read-only (Twitch's
// "justinfan" guest login), to tell you on Discord when someone mentions your name.
// It never sends chat messages.

const URL = 'wss://irc-ws.chat.twitch.tv:443';

export class ChatWatcher {
  constructor({ log, onMention }) {
    this.log = log;
    this.onMention = onMention;
    this.ws = null;
    this.channel = null;
    this.me = null;
    this.retry = 0;
    this.timer = null;
  }

  /** Follow the chat of `channel` and look for `me`; pass null to stop. */
  set(channel, me) {
    channel = channel ? channel.toLowerCase() : null;
    me = me ? me.toLowerCase() : null;
    if (channel === this.channel && me === this.me) return;
    this.me = me;
    const old = this.channel;
    this.channel = channel;
    if (!channel || !me) { this.close(); return; }
    if (this.ws?.readyState === 1) {
      if (old) this.ws.send(`PART #${old}`);
      this.ws.send(`JOIN #${channel}`);
    } else if (!this.ws) this.connect();
  }

  close() {
    clearTimeout(this.timer);
    const ws = this.ws;
    this.ws = null;
    try { ws?.close(); } catch {}
  }

  connect() {
    if (typeof WebSocket === 'undefined') { this.log('Chat mentions need Node 22 or newer'); return; }
    const ws = new WebSocket(URL);
    this.ws = ws;
    ws.onopen = () => {
      this.retry = 0;
      ws.send('CAP REQ :twitch.tv/tags');
      ws.send('PASS SCHMOOPIIE');
      ws.send(`NICK justinfan${Math.floor(10000 + Math.random() * 80000)}`);
      if (this.channel) ws.send(`JOIN #${this.channel}`);
    };
    ws.onmessage = (e) => {
      for (const line of String(e.data).split('\r\n')) {
        if (!line) continue;
        if (line.startsWith('PING')) { ws.send(line.replace('PING', 'PONG')); continue; }
        const m = line.match(/^(?:@(\S+) )?:(\w+)!\S+ PRIVMSG #(\w+) :(.*)$/);
        if (!m || !this.me) continue;
        const [, tags = '', user, channel, text] = m;
        if (user.toLowerCase() === this.me) continue;
        if (!new RegExp(`(^|[^\\w])@?${this.me}([^\\w]|$)`, 'i').test(text)) continue;
        const name = (tags.match(/(?:^|;)display-name=([^;]*)/) || [])[1] || user;
        try { this.onMention({ channel, user: name, text: text.slice(0, 400) }); } catch {}
      }
    };
    ws.onclose = () => {
      if (this.ws !== ws) return; // closed on purpose
      this.ws = null;
      if (!this.channel) return;
      const wait = Math.min(300_000, 5000 * 2 ** this.retry++);
      this.timer = setTimeout(() => { if (!this.ws && this.channel) this.connect(); }, wait);
    };
    ws.onerror = () => {};
  }
}
