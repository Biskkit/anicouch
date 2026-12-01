# AniCouch for Samsung Tizen (2017+ models, Tizen 3.0 compatible)

Thin-client setup, like Jellyfin but nothing is stored:
- server/  Node 18+ on your PC / Pi / NAS. Browses via AniList, resolves streams, relays HLS, saves progress.
- app/     Tizen web app (ES5, no modern CSS). Plays through the TV's hardware player (AVPlay).

## 1. Run the server
    cd server
    node server.js            # PORT=8080 by default
It prints the address to type on the TV (e.g. 192.168.1.50:8080).
Open that address in a PC browser to reach the admin page.

## 2. Try the player first (no Miruro code needed)
In the admin page paste any .m3u8 link (+ Referer if the CDN needs one) and Save.
On the TV pick the "Test stream" tile.

## 3. Install the app on the TV
1. Install Tizen Studio + TV Extensions. Samsung account login.
2. TV: Apps -> type 12345 -> Developer mode ON, Host PC IP = your PC, reboot.
3. Tizen Studio: Device Manager -> add the TV's IP, connect.
4. Certificate Manager -> create a *Samsung* certificate (include the TV's DUID).
5. File -> Import -> Tizen Project -> select the app folder. Run As -> Tizen Web Application.
6. First launch asks for the server address.

## Controls
Arrows/OK navigate. Back = go back (or exit on home). In the player: Left/Right seek 10s, OK pause,
Up = audio/subtitle menu, CH+/CH- next/previous episode, Back exits. Progress is saved every 15s
and auto-advances to the next episode.

## Miruro provider
server/providers/miruro.js talks to a self-hosted copy of the open-source miruroapi (MIT):
    git clone https://github.com/shineii86/miruroapi && cd miruroapi && npm install && npm start   (port 3000)
    MIRURO_API=http://localhost:3000 node server.js          (optional: MIRURO_PROVIDER=kiwi MIRURO_CATEGORY=sub|dub)
UNTESTED against the real API: the episodes JSON shape wasn't visible to me, so parsing is tolerant and
errors list what was found. miruro.tv sits behind a Cloudflare check; if miruroapi gets blocked, that's a
limit of that project, not something this app works around.

## Notes
- Anyone on your LAN can use the server; don't expose it to the internet.
- If Cloudflare blocks Node's requests, the provider may need extra headers/cookies.
- Subtitles: external VTT is converted to SRT (untested on a real TV); in-stream tracks use the Up menu.
