// Discord webhook notifications and a self-updating status card. No bot needed:
// a channel webhook URL (Server settings → Integrations → Webhooks) is enough.

const WEBHOOK_RE = /^https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api\/webhooks\/(\d+)\/([\w-]+)$/;
const PURPLE = 0x9147ff;
const GREEN = 0x00c48c;
const AMBER = 0xffb020;
const RED = 0xeb0400;

const TEXT = {
  en: {
    claimed: 'Drop claimed',
    idle: 'Nothing left to farm',
    idleBody: 'No unclaimed drops for your games right now. The miner checks again every few minutes.',
    problem: 'DropHound needs attention',
    test: 'Test message',
    testBody: 'Notifications from DropHound will show up here.',
    status: 'DropHound status',
    watching: 'Watching',
    progress: 'Progress',
    today: 'Watched today',
    claimedToday: 'Drops claimed today',
    paused: 'Paused',
    min: 'min',
    gameDone: 'All drops claimed',
    gameDoneBody: 'Every drop of this campaign is claimed.',
    mention: 'You were mentioned in chat',
    betPlaced: 'Prediction placed',
    betWon: 'Prediction won',
    betLost: 'Prediction lost',
    betRefund: 'Prediction refunded',
    goal: 'Channel points goal reached',
    newCampaign: 'New drop campaign',
    ends: 'Ends',
    notLinked: 'Account not linked yet',
    deadline: 'Drops won\'t make it in time',
    deadlineBody: '{0} of {1} drops won\'t be done before the campaign ends, with the games ahead of it in your order.',
  },
  da: {
    claimed: 'Drop indløst',
    idle: 'Intet tilbage at farme',
    idleBody: 'Ingen uindløste drops til dine spil lige nu. Mineren tjekker igen om få minutter.',
    problem: 'DropHound kræver handling',
    test: 'Testbesked',
    testBody: 'Beskeder fra DropHound vises her.',
    status: 'DropHound status',
    watching: 'Ser',
    progress: 'Fremskridt',
    today: 'Set i dag',
    claimedToday: 'Drops indløst i dag',
    paused: 'På pause',
    min: 'min',
    gameDone: 'Alle drops indløst',
    gameDoneBody: 'Alle drops i denne kampagne er indløst.',
    mention: 'Du blev nævnt i chatten',
    betPlaced: 'Forudsigelse placeret',
    betWon: 'Forudsigelse vundet',
    betLost: 'Forudsigelse tabt',
    betRefund: 'Forudsigelse refunderet',
    goal: 'Kanalpoint-mål nået',
    newCampaign: 'Ny drop-kampagne',
    ends: 'Slutter',
    notLinked: 'Kontoen er ikke linket endnu',
    deadline: 'Drops når det ikke',
    deadlineBody: '{0} af {1} drops bliver ikke færdige, før kampagnen slutter, med de spil der ligger før den i din rækkefølge.',
  },
};

export class Discord {
  constructor({ getSettings, setSetting, log }) {
    this.getSettings = getSettings;
    this.setSetting = setSetting;
    this.log = log;
    this.lastProblem = new Map(); // key -> time, to avoid spamming the same warning
  }

  static valid(url) { return WEBHOOK_RE.test(String(url || '')); }

  get t() { return TEXT[this.getSettings().lang] || TEXT.en; }

  async send(payload, { method = 'POST', messageId = null } = {}) {
    const url = this.getSettings().webhookUrl;
    if (!Discord.valid(url)) throw new Error('No valid Discord webhook URL set');
    const target = messageId ? `${url}/messages/${messageId}` : `${url}?wait=true`;
    const res = await fetch(target, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'DropHound', allowed_mentions: { parse: [] }, ...payload }),
    });
    if (res.status === 404 && messageId) return null;
    if (!res.ok) throw new Error(`Discord answered ${res.status}`);
    return res.json().catch(() => ({}));
  }

  async notify(kind, embed) {
    const s = this.getSettings();
    if (!s.notify?.[kind]) return;
    if (s.telegram?.token && s.telegram?.chatId) {
      this.telegram(embed).catch((e) => this.log(`Telegram notification failed: ${e.message}`));
    }
    if (!Discord.valid(s.webhookUrl)) return;
    try { await this.send({ embeds: [embed] }); } catch (e) { this.log(`Discord notification failed: ${e.message}`); }
  }

  /** Sends an embed as a Telegram message (photo + caption when it has a picture). */
  async telegram(embed) {
    const { token, chatId } = this.getSettings().telegram || {};
    if (!token || !chatId) throw new Error('Set a Telegram bot token and chat id first');
    const h = (x) => String(x ?? '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
    // Discord markdown -> Telegram HTML: **bold** and [text](url).
    const md = (x) => h(x).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/\[([^\]]+)\]\((https:\/\/[^)\s]+)\)/g, '<a href="$2">$1</a>')
      .replace(/&lt;t:(\d+):\w&gt;/g, (_, sec) => new Date(sec * 1000).toLocaleString('da-DK', { dateStyle: 'short', timeStyle: 'short' }));
    const text = `<b>${h(embed.title)}</b>\n${md(embed.description || '')}`.slice(0, 1000);
    const photo = embed.thumbnail?.url;
    const method = photo ? 'sendPhoto' : 'sendMessage';
    const body = photo ? { chat_id: chatId, photo, caption: text, parse_mode: 'HTML' }
      : { chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true };
    const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(20_000),
    });
    const j = await res.json().catch(() => ({}));
    if (!j.ok) {
      if (photo) return this.telegram({ ...embed, thumbnail: undefined }); // picture refused: send text only
      throw new Error(j.description || `Telegram answered ${res.status}`);
    }
  }

  testTelegram() {
    return this.telegram({ title: this.t.test, description: this.t.testBody });
  }

  claimed({ name, game, image }) {
    return this.notify('claimed', {
      title: `🎁 ${this.t.claimed}`,
      description: `**${name}**\n${game}`,
      color: GREEN,
      thumbnail: image ? { url: image } : undefined,
      timestamp: new Date().toISOString(),
    });
  }

  gameDone({ game, campaign, image }) {
    return this.notify('gameDone', { title: `🏁 ${this.t.gameDone}`, description: `**${game}**
${campaign}
${this.t.gameDoneBody}`, color: GREEN, thumbnail: image ? { url: image } : undefined, timestamp: new Date().toISOString() });
  }

  newCampaign({ game, campaign, image, endAt, linked }) {
    const ends = endAt ? `\n${this.t.ends} <t:${Math.floor(Date.parse(endAt) / 1000)}:R>` : '';
    return this.notify('newCampaign', { title: `🆕 ${this.t.newCampaign}`, description: `**${game}**\n${campaign}${ends}${linked ? '' : `\n⚠️ ${this.t.notLinked}`}`, color: PURPLE, thumbnail: image ? { url: image.replace('{width}', '144').replace('{height}', '192') } : undefined, timestamp: new Date().toISOString() });
  }

  deadline({ game, campaign, miss, total, endAt, image }) {
    const ends = endAt ? `\n${this.t.ends} <t:${Math.floor(Date.parse(endAt) / 1000)}:R>` : '';
    const body = this.t.deadlineBody.replace('{0}', miss).replace('{1}', total);
    return this.notify('deadline', { title: `⏰ ${this.t.deadline}`, description: `**${game}**\n${campaign}\n${body}${ends}`, color: AMBER, thumbnail: image ? { url: image.replace('{width}', '144').replace('{height}', '192') } : undefined, timestamp: new Date().toISOString() });
  }

  mention({ channel, user, text }) {
    return this.notify('mentions', { title: `💬 ${this.t.mention}`, description: `**${user}** in [${channel}](https://www.twitch.tv/${channel}):
${text}`, color: PURPLE, timestamp: new Date().toISOString() });
  }

  bet(b) {
    const title = { PENDING: this.t.betPlaced, WIN: this.t.betWon, LOSE: this.t.betLost, REFUND: this.t.betRefund }[b.result] || this.t.betPlaced;
    const color = b.result === 'WIN' ? GREEN : b.result === 'LOSE' ? RED : PURPLE;
    const won = b.result === 'WIN' && b.payout ? ` → +${b.payout - b.amount}` : '';
    return this.notify('bets', { title: `🎲 ${title}`, description: `**${b.title}**
${b.outcome} · ${b.amount} points${won}
${b.channel}`, color, timestamp: new Date().toISOString() });
  }

  goal({ channel, balance, goal }) {
    return this.notify('goals', { title: `🎯 ${this.t.goal}`, description: `**${channel}**: ${balance.toLocaleString('en')} / ${goal.toLocaleString('en')}`, color: GREEN, timestamp: new Date().toISOString() });
  }

  idle() {
    return this.notify('idle', { title: this.t.idle, description: this.t.idleBody, color: AMBER, timestamp: new Date().toISOString() });
  }

  /** Warnings (signed out, login expired…), at most once per key every 6 hours. */
  problem(key, text) {
    if (Date.now() - (this.lastProblem.get(key) || 0) < 6 * 3600_000) return;
    this.lastProblem.set(key, Date.now());
    return this.notify('problems', { title: `⚠️ ${this.t.problem}`, description: text, color: RED, timestamp: new Date().toISOString() });
  }

  test() {
    return this.send({ embeds: [{ title: this.t.test, description: this.t.testBody, color: PURPLE, timestamp: new Date().toISOString() }] });
  }

  /** Creates or edits one message in the channel that always shows the current state. */
  async updateStatusCard(info) {
    const s = this.getSettings();
    if (!s.statusCard || !Discord.valid(s.webhookUrl)) return;
    const t = this.t;
    const fields = [];
    if (info.watching) {
      fields.push({ name: t.watching, value: `${info.watching.game} · [${info.watching.channel}](https://www.twitch.tv/${info.watching.login})`, inline: false });
      if (info.watching.drop) fields.push({ name: t.progress, value: `${info.watching.drop.name}\n${bar(info.watching.drop.cur, info.watching.drop.req)} ${info.watching.drop.cur}/${info.watching.drop.req} ${t.min}`, inline: false });
    }
    fields.push({ name: t.today, value: `${info.minutesToday} ${t.min}`, inline: true });
    fields.push({ name: t.claimedToday, value: String(info.claimedToday), inline: true });
    const embed = {
      title: t.status,
      description: info.paused ? `⏸️ ${t.paused}` : info.statusText,
      color: info.paused ? AMBER : info.watching ? PURPLE : AMBER,
      fields,
      timestamp: new Date().toISOString(),
    };
    try {
      if (s.statusMessageId) {
        const ok = await this.send({ embeds: [embed] }, { method: 'PATCH', messageId: s.statusMessageId });
        if (ok) return;
      }
      const msg = await this.send({ embeds: [embed] });
      if (msg?.id) this.setSetting('statusMessageId', msg.id);
    } catch (e) {
      this.log(`Discord status card failed: ${e.message}`);
    }
  }
}

function bar(cur, req) {
  const n = req ? Math.round(Math.min(1, cur / req) * 12) : 0;
  return '▰'.repeat(n) + '▱'.repeat(12 - n);
}
