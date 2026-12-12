// Minimal client for Twitch's (undocumented) GQL API, posing as the Android TV app
// (the only first-party client that supports device-code login).
// If Twitch changes things, the hashes in OPS are the first thing to update.
import crypto from 'node:crypto';

// Every Twitch call gives up after 30 s, so a stalled connection can't freeze the miner.
const fetch = (url, opts = {}) => globalThis.fetch(url, { signal: AbortSignal.timeout(30_000), ...opts });

export const CLIENT_ID = 'ue6666qo983tsx6so1t0vnawi233wa'; // Android TV ("SmartBox")
export const CLIENT_URL = 'https://android.tv.twitch.tv';
export const USER_AGENT =
  'Mozilla/5.0 (Linux; Android 7.1; Smart Box C1) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36';

const OPS = {
  GetStreamInfo: ['VideoPlayerStreamInfoOverlayChannel', '198492e0857f6aedead9665c81c5a06d67b25b58034649687124083ff288597d'],
  Inventory: ['Inventory', '8337eb8541b314040b0edde0c09c5c7a2783ba1960aa9edfbf3bac16d0fec404'],
  CurrentDrop: ['DropCurrentSessionContext', '4d06b702d25d652afb9ef835d2a550031f1cf762b193523a92166f40ea3d142b'],
  Campaigns: ['ViewerDropsDashboard', 'c16bb890cc8ce7647a96ee69cd313d423a378a3dedadf630a1017cde18975feb'],
  CampaignDetails: ['DropCampaignDetails', '039277bf98f3130929262cc7c6efd9c141ca3749cb6dca442fc8ead9a53f77c1'],
  AvailableDrops: ['DropsHighlightService_AvailableDrops', '782dad0f032942260171d2d80a654f88bdd0c5a9dddc392e9bc92218a0f42d20'],
  GameDirectory: ['DirectoryPage_Game', '86bcceb4e8b1a51256ff8eed8bd8aae4acacf80d737efe904f84f3aeadf8cafd'],
  SlugRedirect: ['DirectoryGameRedirect', '1f0300090caceec51f33c5e20647aceff9017f740f223c3c532ba6fa59f6b6cc'],
  ChannelPoints: ['ChannelPointsContext', '374314de591e69925fce3ddc2bcf085796f56ebb8cad67a0daa3165c03adc345'],
  MakePrediction: ['MakePrediction', 'b44682ecc88358817009f20e69d75081b1e58825bb40aa53d5dbadcc17c881d8'],
  ClaimMoment: ['CommunityMomentCallout_Claim', 'e2d67415aead910f7f9ceb45a77b750a1e1d9622c936d832328a0689e054db62'],
};

export class AuthError extends Error {}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const RETRYABLE = ['service error', 'service timeout', 'request cancelled', 'service unavailable', 'context deadline exceeded'];

/** Variables for a game's directory page, filtered to drops-enabled streams. */
const dirVars = (slug, limit) => ({
  limit,
  slug,
  imageWidth: 50,
  includeCostreaming: false,
  options: {
    broadcasterLanguages: [],
    freeformTags: null,
    includeRestricted: ['SUB_ONLY_LIVE'],
    recommendationsContext: { platform: 'web' },
    sort: 'RELEVANCE',
    systemFilters: ['DROPS_ENABLED'],
    tags: [],
    requestID: 'JIRA-VXP-2397',
  },
  sortTypeIsRecency: false,
});

export class Twitch {
  constructor({ deviceId, token = null }) {
    this.deviceId = deviceId;
    this.token = token;
    this.sessionId = crypto.randomBytes(8).toString('hex');
    this.lastGql = 0;
  }

  headers(gql = false) {
    const h = {
      Accept: '*/*',
      'Accept-Language': 'en-US',
      'Cache-Control': 'no-cache',
      'Client-Id': CLIENT_ID,
      'User-Agent': USER_AGENT,
      'Client-Session-Id': this.sessionId,
      'X-Device-Id': this.deviceId,
    };
    if (gql) {
      h.Origin = CLIENT_URL;
      h.Referer = CLIENT_URL;
      if (this.token) h.Authorization = `OAuth ${this.token}`;
    }
    return h;
  }

  // ---------- Login (device code flow: user enters a code at twitch.tv/activate) ----------

  async startDeviceLogin() {
    const res = await fetch('https://id.twitch.tv/oauth2/device', {
      method: 'POST',
      headers: { ...this.headers(), 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: CLIENT_ID, scopes: '' }),
    });
    if (!res.ok) throw new Error(`Device login failed (${res.status})`);
    return res.json(); // { device_code, user_code, verification_uri, interval, expires_in }
  }

  /** Returns an access token once the user has approved, or null while still pending. */
  async pollDeviceLogin(deviceCode) {
    const res = await fetch('https://id.twitch.tv/oauth2/token', {
      method: 'POST',
      headers: { ...this.headers(), 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: CLIENT_ID,
        device_code: deviceCode,
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      }),
    });
    const body = await res.json().catch(() => ({}));
    if (res.ok && body.access_token) return body.access_token;
    const msg = String(body.message || '');
    if (msg.includes('authorization_pending') || msg.includes('slow_down')) return null;
    throw new Error(`Login failed: ${msg || res.status}`);
  }

  /** Returns { login, user_id } or null if the token is invalid. */
  async validate() {
    if (!this.token) return null;
    const res = await fetch('https://id.twitch.tv/oauth2/validate', {
      headers: { Authorization: `OAuth ${this.token}` },
    });
    if (res.status === 401) return null;
    if (!res.ok) throw new Error(`Token check failed (${res.status})`);
    const body = await res.json();
    if (body.client_id !== CLIENT_ID) return null;
    return body;
  }

  // ---------- GQL ----------

  /** Runs one or more persisted queries. calls: [{ op, vars }]. Returns the `data` of each. */
  async gql(calls, attempt = 0) {
    const wait = 250 - (Date.now() - this.lastGql); // gentle rate limit
    if (wait > 0) await sleep(wait);
    this.lastGql = Date.now();

    const body = calls.map(({ op, vars }) => {
      const [operationName, sha256Hash] = OPS[op];
      return { operationName, variables: vars, extensions: { persistedQuery: { version: 1, sha256Hash } } };
    });
    const res = await fetch('https://gql.twitch.tv/gql', {
      method: 'POST',
      headers: { ...this.headers(true), 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (res.status === 401) throw new AuthError('Twitch rejected the login token');
    if (!res.ok) {
      if (attempt < 3 && res.status >= 500) { await sleep(5000); return this.gql(calls, attempt + 1); }
      throw new Error(`Twitch GQL HTTP ${res.status}`);
    }
    let out = await res.json();
    if (!Array.isArray(out)) out = [out];

    const messages = out.flatMap((r) => (r.errors || []).map((e) => String(e.message || '')));
    if (messages.length) {
      if (messages.some((m) => m.includes('PersistedQueryNotFound'))) {
        throw new Error('Twitch changed its API (PersistedQueryNotFound). The query hashes in src/twitch.js need updating.');
      }
      if (attempt < 3 && messages.some((m) => RETRYABLE.some((r) => m.includes(r)))) {
        await sleep(5000);
        return this.gql(calls, attempt + 1);
      }
      if (messages.some((m) => m.toLowerCase().includes('unauthorized'))) throw new AuthError(messages[0]);
      // Other errors: return partial data where present, throw if nothing came back.
      if (out.every((r) => !r.data)) throw new Error(`Twitch GQL error: ${messages[0]}`);
    }
    return out.map((r) => r.data || null);
  }

  /** A plain GraphQL query (used for public category search / browse). */
  async query(query, variables = {}, auth = false) {
    const res = await fetch('https://gql.twitch.tv/gql', {
      method: 'POST',
      headers: { ...this.headers(auth), 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, variables }),
    });
    if (!res.ok) throw new Error(`Twitch GQL HTTP ${res.status}`);
    const out = await res.json();
    if (!out.data) throw new Error(`Twitch GQL error: ${out.errors?.[0]?.message || 'no data'}`);
    return out.data;
  }

  static category(n) {
    return { id: n.id, name: n.displayName || n.name, slug: n.slug || null, boxArt: n.boxArtURL || null, viewers: n.viewersCount ?? null };
  }

  /** Categories as on twitch.tv/directory, most viewers first. */
  async topCategories(first = 60) {
    const d = await this.query('query($first:Int){games(first:$first,options:{sort:VIEWER_COUNT}){edges{node{id name displayName slug boxArtURL viewersCount}}}}', { first });
    return (d.games?.edges || []).map((e) => Twitch.category(e.node));
  }

  async searchCategories(q, first = 20) {
    const d = await this.query('query($q:String!,$first:Int){searchCategories(query:$q,first:$first){edges{node{id name displayName slug boxArtURL viewersCount}}}}', { q, first });
    return (d.searchCategories?.edges || []).map((e) => Twitch.category(e.node));
  }

  /** Live streams of any category (not only drops-enabled ones), most viewers first. */
  async gameStreams(name, first = 8) {
    const d = await this.query('query($name:String!,$n:Int){game(name:$name){id displayName streams(first:$n){edges{node{id viewersCount broadcaster{id login displayName}}}}}}', { name, n: first });
    const g = d.game;
    if (!g) return [];
    return (g.streams?.edges || []).map((e) => e.node).filter((n) => n?.broadcaster).map((n) => ({
      id: n.broadcaster.id, login: n.broadcaster.login, displayName: n.broadcaster.displayName || n.broadcaster.login,
      live: true, broadcastId: n.id, viewers: n.viewersCount || 0, gameId: g.id, gameName: g.displayName,
    }));
  }

  /** Channels you follow that are live right now. */
  async followedLive(first = 50) {
    const d = await this.query('query($n:Int){currentUser{followedLiveUsers(first:$n){edges{node{id login displayName stream{id viewersCount game{id displayName}}}}}}}', { n: first }, true);
    return (d.currentUser?.followedLiveUsers?.edges || []).map((e) => e.node).filter((n) => n?.stream).map((n) => ({
      id: n.id, login: n.login, displayName: n.displayName || n.login, live: true, broadcastId: n.stream.id,
      viewers: n.stream.viewersCount || 0, gameId: n.stream.game?.id || null, gameName: n.stream.game?.displayName || null,
    }));
  }

  /** Exact channel points balance on a channel, or null. */
  async channelPoints(login) {
    const d = await this.op('ChannelPoints', { channelLogin: login });
    const b = d?.community?.channel?.self?.communityPoints?.balance;
    return Number.isFinite(b) ? b : null;
  }

  /** Places a channel points prediction. Throws with Twitch's reason if it is refused. */
  async makePrediction(eventID, outcomeID, points) {
    const d = await this.op('MakePrediction', { input: { eventID, outcomeID, points, transactionID: crypto.randomBytes(16).toString('hex') } });
    const err = d?.makePrediction?.error;
    if (err) throw new Error(err.code || 'refused');
    if (!d?.makePrediction) throw new Error('no answer');
    return d.makePrediction.prediction || true;
  }

  async claimMoment(momentID) {
    const d = await this.op('ClaimMoment', { input: { momentID } });
    const err = d?.claimCommunityMoment?.error;
    if (err) throw new Error(err.code || 'refused');
    return true;
  }

  async op(op, vars) {
    const [data] = await this.gql([{ op, vars }]);
    return data;
  }

  // ---------- Helpers ----------

  getCampaigns() {
    return this.gql([
      { op: 'Campaigns', vars: { fetchRewardCampaigns: false } },
      { op: 'Inventory', vars: { fetchRewardCampaigns: false } },
    ]);
  }

  async getCampaignDetails(userId, campaignIds) {
    const results = [];
    for (let i = 0; i < campaignIds.length; i += 20) {
      const chunk = campaignIds.slice(i, i + 20);
      const data = await this.gql(chunk.map((id) => ({ op: 'CampaignDetails', vars: { channelLogin: String(userId), dropID: id } })));
      for (const d of data) if (d?.user?.dropCampaign) results.push(d.user.dropCampaign);
    }
    return results;
  }

  /** Returns live info for up to N channel logins: [{ id, login, displayName, live, viewers, gameId, gameName }] */
  async getStreams(logins) {
    const out = [];
    for (let i = 0; i < logins.length; i += 20) {
      const chunk = logins.slice(i, i + 20);
      const data = await this.gql(chunk.map((channel) => ({ op: 'GetStreamInfo', vars: { channel } })));
      data.forEach((d, idx) => {
        const u = d?.user;
        if (!u) return;
        const game = u.broadcastSettings?.game;
        out.push({
          id: u.id,
          login: u.login || chunk[idx],
          displayName: u.displayName || u.login || chunk[idx],
          live: !!u.stream,
          broadcastId: u.stream?.id || null,
          viewers: u.stream?.viewersCount || 0,
          gameId: game?.id || null,
          gameName: game?.displayName || game?.name || null,
        });
      });
    }
    return out;
  }

  async getGameSlug(name) {
    const d = await this.op('SlugRedirect', { name });
    return d?.game?.slug || null;
  }

  /** Live, drops-enabled channels for a game, most relevant first. */
  async getDropsStreams(slug, limit = 30) {
    const d = await this.op('GameDirectory', dirVars(slug, limit));
    return (d?.game?.streams?.edges || [])
      .map((e) => e.node)
      .filter((n) => n?.broadcaster)
      .map((n) => ({
        id: n.broadcaster.id,
        login: n.broadcaster.login,
        displayName: n.broadcaster.displayName || n.broadcaster.login,
        live: true,
        broadcastId: n.id || null,
        viewers: n.viewersCount || 0,
        gameId: n.game?.id || null,
        gameName: n.game?.displayName || n.game?.name || null,
      }));
  }

  /**
   * Wide search: Twitch's 100 most-watched categories, plus the games of the top streams in
   * several languages (to reach smaller games), plus any extra slugs given. For each game, up to
   * `per` live drops-enabled channels. Public directory pages only.
   * Returns { channels: [{ id, login, gameId }], games: Map(gameId -> { slug, boxArt }) }.
   */
  async dropsChannelsWide(extraSlugs = [], per = 5) {
    const games = new Map(); // slug -> { id, slug, boxArt }
    for (const c of await this.topCategories(100)) if (c.slug) games.set(c.slug, { id: c.id, slug: c.slug, boxArt: c.boxArt });
    const LANGS = ['EN', 'DE', 'ES', 'FR', 'PT', 'RU', 'JA', 'KO', 'IT', 'PL', 'TR', 'ZH', 'DA', 'SV', 'NL',
      'AR', 'CS', 'FI', 'HU', 'ID', 'NO', 'RO', 'SK', 'TH', 'UK', 'VI', 'EL', 'BG', 'HE', 'MS', 'TL', 'HI', 'CA', 'OTHER'];
    const addGames = (d) => {
      for (const e of d?.streams?.edges || []) {
        const g = e.node?.game;
        if (g?.slug && !games.has(g.slug)) games.set(g.slug, { id: g.id, slug: g.slug, boxArt: g.boxArtURL || null });
      }
    };
    // Top streams per language (reaches smaller games), and streams tagged "DropsEnabled" per
    // language (reaches games running drops that aren't among the most watched).
    const lists = [`streams(first:30,options:{freeformTags:["DropsEnabled"]})`];
    for (const lang of LANGS) {
      lists.push(`streams(first:30,options:{broadcasterLanguages:[${lang}]})`);
      lists.push(`streams(first:30,options:{broadcasterLanguages:[${lang}],freeformTags:["DropsEnabled"]})`);
    }
    for (let i = 0; i < lists.length; i += 6) {
      const q = `query{${lists.slice(i, i + 6).map((l, j) => `s${j}:${l}{edges{node{game{id slug boxArtURL}}}}`).join(' ')}}`;
      try {
        const d = await this.query(q);
        for (const k of Object.keys(d)) addGames({ streams: d[k] });
      } catch {}
    }
    for (const slug of extraSlugs) if (slug && !games.has(slug)) games.set(slug, { id: null, slug, boxArt: null });
    const list = [...games.values()];
    const channels = [];
    for (let i = 0; i < list.length; i += 30) {
      const chunk = list.slice(i, i + 30);
      const data = await this.gql(chunk.map((g) => ({ op: 'GameDirectory', vars: dirVars(g.slug, per) })));
      data.forEach((d, j) => {
        if (d?.game?.id) chunk[j].id ||= d.game.id;
        for (const e of (d?.game?.streams?.edges || []).slice(0, per)) {
          const b = e.node?.broadcaster;
          if (b?.id) channels.push({ id: b.id, login: b.login, displayName: b.displayName || b.login, gameId: chunk[j].id });
        }
      });
    }
    return { channels, games: new Map(list.filter((g) => g.id).map((g) => [g.id, g])) };
  }

  /** Profile pictures for channel logins: Map(login -> url). Public data, 100 logins per request. */
  async profileImages(logins) {
    const out = new Map();
    for (let i = 0; i < logins.length; i += 100) {
      const d = await this.query('query($l:[String!]){users(logins:$l){login profileImageURL(width:70)}}', { l: logins.slice(i, i + 100) });
      for (const u of d.users || []) if (u?.login && u.profileImageURL) out.set(u.login.toLowerCase(), u.profileImageURL);
    }
    return out;
  }

  /**
   * Your ban status on channels: Map(channelId -> { permanent, until }) for banned ones only.
   * Signed-in query, 10 channels per request. Unknown or failed = not banned.
   */
  async banStatus(ids) {
    const out = new Map();
    for (let i = 0; i < ids.length; i += 10) {
      const part = ids.slice(i, i + 10);
      const q = `query{${part.map((id, j) => `u${j}:user(id:${JSON.stringify(String(id))}){id self{banStatus{isPermanent expiresAt}}}`).join(' ')}}`;
      const d = await this.query(q, {}, true).catch(() => ({}));
      part.forEach((id, j) => {
        const b = d[`u${j}`]?.self?.banStatus;
        if (b) out.set(String(id), { permanent: !!b.isPermanent, until: b.expiresAt ? Date.parse(b.expiresAt) : null });
      });
    }
    return out;
  }

  /** Box art for game names: Map(lowercased name -> url template). Public data, 10 per request (Twitch rejects bigger batches). */
  async gameArt(names) {
    const out = new Map();
    for (let i = 0; i < names.length; i += 10) {
      const part = names.slice(i, i + 10);
      const vars = {};
      const fields = part.map((n, j) => { vars[`n${j}`] = n; return `g${j}:game(name:$n${j}){displayName boxArtURL}`; });
      const q = `query(${part.map((_, j) => `$n${j}:String!`).join(',')}){${fields.join(' ')}}`;
      const d = await this.query(q, vars).catch(() => ({}));
      part.forEach((n, j) => { const g = d[`g${j}`]; if (g?.boxArtURL) out.set(n.toLowerCase(), g.boxArtURL); });
    }
    return out;
  }

  /** Available drops for many channels at once, in batches. Returns one campaign list per channel. */
  async getAvailableDropsMany(channelIds) {
    const out = [];
    for (let i = 0; i < channelIds.length; i += 30) {
      const data = await this.gql(channelIds.slice(i, i + 30).map((id) => ({ op: 'AvailableDrops', vars: { channelID: String(id) } })));
      for (const d of data) out.push(d?.channel?.viewerDropCampaigns || []);
    }
    return out;
  }

  /** Drop campaigns this viewer can earn on a given channel (full drop list, no progress). */
  async getAvailableDrops(channelId) {
    const d = await this.op('AvailableDrops', { channelID: String(channelId) });
    return d?.channel?.viewerDropCampaigns || [];
  }

  /** The viewer's current drop session (Twitch returns the account-wide one, whichever channel is passed). */
  async getCurrentDrop(channelId) {
    const d = await this.op('CurrentDrop', { channelID: String(channelId), channelLogin: '' });
    return d?.currentUser?.dropCurrentSession || null;
  }

  /**
   * Checks a web-site auth-token (the cookie the server browser signs in with).
   * Returns { login, user_id } or null.
   */
  static async validateWebToken(token) {
    const res = await fetch('https://id.twitch.tv/oauth2/validate', { headers: { Authorization: `OAuth ${token}` } });
    if (!res.ok) return null;
    return res.json();
  }
}
