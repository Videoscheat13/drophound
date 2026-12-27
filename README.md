<p align="center"><img src="docs/logo.svg" width="112" alt="DropHound logo: a white hound head on a violet tile"></p>

# DropHound

A self-hosted Twitch Drops miner for your VPS, with a web dashboard. A real Chromium browser in Docker watches drops-enabled streams for you (muted, lowest quality), and the miner picks the games and channels and claims your rewards.

> **Heads-up:** automating drops goes against Twitch's Terms of Service, and parts of this use Twitch's undocumented internal API. Twitch can change things at any time and break it. Use it on your own account, at your own risk.

## Why a real browser?

Twitch no longer credits watch time or claims coming straight from API requests: it accepts them and throws them away. Only a real player in a real browser counts. So this miner has two halves:

- **The miner** (lightweight API calls with your device login) finds campaigns, picks the game and channel, and tracks progress.
- **The server browser** (Chromium on a virtual screen) plays the chosen stream and presses **Claim Now** on your drops inventory.

## What you need

- A VPS with Docker and the compose plugin. **x86-64 or ARM64**, at least **1.5 GB free RAM**.
- Bandwidth for one 160p stream: roughly **0.3 GB an hour, about 200 GB a month** if it runs non-stop.

## Install

You need Docker with the compose plugin ([get Docker](https://docs.docker.com/engine/install/)).

```bash
# 1. Download DropHound
git clone https://github.com/Videoscheat13/drophound.git
cd drophound

# 2. Set a dashboard password (any username works when you log in)
nano docker-compose.yml        # change DASHBOARD_PASSWORD

# 3. Build and start (the first build downloads Chromium and takes a few minutes)
docker compose up -d --build
docker compose logs -f         # Ctrl+C to stop following
```

## Windows app (on your own PC)

Prefer to mine on your own PC while it's on? **DropHound.exe** runs the same miner without Docker:

- Double-click it. An icon appears by the clock, and the dashboard opens in its own window, with no password, reachable only from this PC.
- Streams play in the PC's own **Chrome** (or Edge if Chrome isn't installed), in a window kept off screen and off the taskbar, muted. The icon's menu can show it.
- The icon's menu: **Open**, **Pause / Resume**, **Start with Windows**, **Show the browser window**, **Quit**.
- While mining, the PC doesn't go to sleep (the screen can still turn off). It only mines while the PC is on.
- Signing in takes two steps: paste your `auth-token` (the dashboard has a step-by-step guide with pictures), then press **Log in with Twitch**. DropHound opens Twitch's activation page in its own browser with the code filled in; press **Activate** and **Authorize**.
- Your data is in `%LOCALAPPDATA%\DropHound`, so a new DropHound.exe just replaces the old one.
- Once a day it asks GitHub whether a newer version is out. If so, the icon and the dashboard tell you, with a link. It never downloads or replaces anything by itself.
- Windows may warn the first time ("Windows protected your PC"), because the exe isn't code-signed: **More info → Run anyway**.
- Don't run it on the same Twitch account as a server copy at the same time: pause one of them.

To build it yourself on Windows (Node 22+): `npm install`, then `cd desktop`, `npm install`, `npm run build`. You get `desktop/dist/DropHound.exe`.

## Opening the dashboard

By default the dashboard only listens on the machine itself (`127.0.0.1:8080`), so nobody else can reach it. Pick one:

- **On the same computer:** open http://localhost:8080
- **From other devices at home (LAN):** in `docker-compose.yml`, change `"127.0.0.1:8080:8080"` to `"8080:8080"`, run `docker compose up -d`, then open `http://<the machine's IP>:8080`. Don't do this on a VPS that's open to the internet.
- **On a VPS, through your website (recommended):** keep `127.0.0.1:8080` and let your web server forward to it over HTTPS.

  Caddy, on its own subdomain:
  ```
  drops.yourdomain.com {
      reverse_proxy 127.0.0.1:8080
  }
  ```
  Caddy, under a path of your existing site (the dashboard works at a sub-path):
  ```
  yourdomain.com {
      redir /drops /drops/
      handle_path /drops/* {
          reverse_proxy 127.0.0.1:8080
      }
      # …your existing site config…
  }
  ```
  nginx:
  ```nginx
  location /drops/ {
      proxy_pass http://127.0.0.1:8080/;   # trailing slash strips /drops
  }
  ```
  Then `sudo systemctl reload caddy` or `sudo nginx -t && sudo systemctl reload nginx`.

The dashboard uses HTTP Basic auth (any username plus your password), so serve it over **HTTPS only** when it's reachable from the internet. Caddy does that automatically; with nginx, use certbot.

If port 8080 is already taken, change the left-hand port in `docker-compose.yml` (for example `127.0.0.1:8090:8080`).

## First run (in the dashboard)

1. **Log in with Twitch.** You get a code to enter at twitch.tv/activate. Twitch shows it as the Android TV app; that's expected.
2. **Sign in the server browser.** In a browser where you're signed in to Twitch, press F12 and go to *Application → Cookies → https://www.twitch.tv*. Copy the `auth-token` value and paste it into the dashboard. It's checked against Twitch and must belong to the same account. Treat it like a password: it's stored only in the browser profile on your VPS. If you log out of Twitch everywhere, it stops working; paste a fresh one.
3. **Add your games** under *Games to farm*, highest priority first. Twitch only tells apps about campaigns you've already started, so the miner finds new campaigns through the games on this list.

The **Server browser** card shows a live screenshot of what the browser sees, which is handy for spotting problems. **Now watching** shows a green *Twitch is counting* tag once Twitch credits the minutes. That can take a few minutes after a channel switch.

## How it behaves

- Picks the active campaign you can earn, by your list order (or by deadline, reward or the drop closest to done, under *Settings*). It switches channels if the streamer goes offline or changes game, or if one channel stops counting.
- **Deadline planner:** works out when each campaign will be done and moves one earlier when that saves drops that would otherwise run out of time. The queue shows the expected finish time, or how many drops won't make it.
- Remembers which games you have linked, so a new campaign for the same game isn't wrongly treated as *not linked*.
- Campaigns marked **not linked** need your game account connected to Twitch first (use the link on the card). Twitch won't pay out rewards for them, so the miner skips them.
- **Excluded games** match whole words: `NFL` excludes every game with NFL in its name, and a full name excludes that game (and longer names that contain it).
- If Twitch isn't counting after 15 minutes, the miner skips that campaign for an hour and tries the next one. If Twitch puts the minutes on a hidden drop that isn't in any campaign, the skip is 6 hours, then 24, then 72.
- **Pause** stops the browser completely, which frees its RAM.

## Extras

- **Calendar:** a page with the planned order and a 14-day timeline of your campaigns. Campaigns that can't be finished in time, or that Twitch isn't counting, are folded into one line at the bottom.
- **Watch streak:** pick channels whose watch streak you want to keep. When one of them goes live, the miner pays a short visit (until Twitch gives the streak bonus, at most the minutes you set), then goes back to farming. Channels with a streak get a 🔥 badge.
- **Tidy queue:** games where everything is claimed, or that have no campaign, are folded into one line at the bottom. An optional switch removes games that haven't had a campaign for a set number of days.
- **Notifications** on Discord (webhook) and Telegram: claimed drops, new campaigns, problems, and drops that won't make their deadline.
- **Claiming:** a switch on the dashboard picks automatic or manual, with a **Claim now** button; it can also be set per game or campaign. If Twitch refuses to let the server browser claim ("failed integrity check"), the miner stops clicking, tells you, and tries again after 3 hours. Until then, claim the drops yourself on Twitch.

## Updating and troubleshooting

```bash
git pull && docker compose up -d --build   # update to the newest version
docker compose restart
docker compose down              # stop (keeps your data)
docker compose down -v           # stop and wipe logins, settings and browser profile
```

- **"Sign in the server browser" keeps coming back:** the auth-token expired or was revoked. Paste a new one.
- **The screenshot shows an error or a black player:** check `docker compose logs`, and make sure `shm_size` is still set in the compose file.
- **"Twitch changed its API (PersistedQueryNotFound)":** copy the new hashes from `constants.py` in [DevilXD/TwitchDropsMiner](https://github.com/DevilXD/TwitchDropsMiner) into `OPS` in `src/twitch.js`, then rebuild.

## Files

| File | What it does |
| --- | --- |
| `src/browser.js` | The real Chromium: plays streams, clicks Claim Now, takes screenshots |
| `src/miner.js` | Picks campaigns and channels, tracks progress, decides when to claim |
| `src/twitch.js` | Twitch API client: device login, campaigns, inventory, streams |
| `src/server.js` | Web server, dashboard password, JSON API |
| `public/index.html` | The dashboard |
| `desktop/` | The Windows app: launcher, tray icon and the build script for DropHound.exe |

Running it outside Docker (for testing): `npm install`, then `node src/server.js`. It uses Chrome or Edge if installed; set `CHROME_PATH` to use another Chromium build and `HEADLESS=true` to hide the window.

## Credits and license

DropHound is released under the [MIT License](LICENSE).

Twitch's internal API operations and much of the know-how come from [DevilXD/TwitchDropsMiner](https://github.com/DevilXD/TwitchDropsMiner) (MIT License). Thanks to its authors.
