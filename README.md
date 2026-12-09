# AniCouch

An anime streaming app for 2017 Samsung Smart TVs (Tizen 3.0, Chromium 47), with live AI captions.
Episodes are streamed from [Miruro](https://www.miruro.tv); the catalog comes from [AniList](https://anilist.co).

> **Disclaimer:** this is a personal project for educational purposes. It hosts and distributes no video.
> It is not affiliated with Samsung, AniList, Miruro or any content owner. You are responsible for how you use it
> and for following the laws and terms of service that apply to you.

## Features

- Browse and search through AniList, with saved watch progress and per-show audio and subtitle choices
- Remote-control navigation and the TV's hardware video player (AVPlay)
- Intro and outro skipping
- Live captions: Whisper transcribes the episode on your PC, starting where you are watching
- On-screen text (signs, title cards) shown at the top of the screen
- Stream checks before playback: sources are tested in parallel, and video the TV cannot decode
  (found by reading the H.264 SPS) is tried last

## How it works

| Part | What it does |
|------|--------------|
| `app/` | The TV app, in plain ES5 |
| `server/` | Node.js server with no dependencies: catalog, HLS relay, subtitles, watch progress |
| `Miruro-API/` | Python (FastAPI) service: stream lookup and Whisper captions |

The TV talks only to the Node server (port 8080), which starts the Python service itself.

## Reverse-engineering Miruro

Miruro publishes no API, so `Miruro-API/api.py` talks to the one its website uses (`miruro.tv/api/v1`).

### Decoding the responses

The browser's network requests showed the endpoints, but they answer with unreadable `application/octet-stream` data.
Deobfuscating the site's JavaScript bundle showed why: each response is gzipped JSON, XORed with a repeating key
(`miruro/catalog`). Undoing the XOR leaves the gzip signature `1f 8b`, and decompressing gives plain JSON:

```python
for i in range(len(data)):
    data[i] ^= XOR_KEY[i % len(XOR_KEY)]
return json.loads(gzip.decompress(bytes(data)))
```

### Getting past Cloudflare

A plain HTTP client gets blocked. Two things get requests through:

- the `cf_clearance` cookie that Cloudflare gave your own Firefox, read from a copy of its cookie database
- [curl_cffi](https://github.com/lexiforest/curl_cffi), which imitates Firefox's TLS fingerprint, with matching browser headers

This does not solve Cloudflare's challenge; it reuses the pass your browser already earned.

### From a show to a stream

1. The AniList ID is turned into a title, searched on Miruro, and matched back by ID.
2. Miruro returns the episode list, then each episode's HLS sources, subtitles and intro/outro times.
3. The Node server tests the sources and relays one to the TV, adding the headers the TV cannot send.
   Some CDNs hide video segments behind a fake image header, which is skipped when the server inspects them.

Because all of this is unofficial, it can break whenever Miruro changes.

## Requirements

- Node.js 18 or newer, Python 3, ffmpeg, Firefox
- For captions: an NVIDIA GPU is recommended (tested on an RTX 3060 Ti under Linux). Without one, Whisper runs on the CPU.
- For the TV: Tizen Studio with the TV extensions, and a signing certificate

## Running the server

```sh
# Linux, once
python3 -m venv Miruro-API/.venv-linux
Miruro-API/.venv-linux/bin/pip install -r Miruro-API/requirements.txt

node server/server.js
```

On Windows, use `Miruro-API\.venv` and `Miruro-API\.venv\Scripts\pip`.

Before the first run, open [miruro.tv](https://www.miruro.tv) in Firefox and let it load, so the cookie exists.
If episodes fail with error 502, the cookie has expired: visit the site again.
The requests identify as Firefox on Windows, so a cookie created on Linux may be rejected.
The server prints the address to enter on the TV. Anyone on your network can use it, so do not expose it to the internet.

To try the player with your own video, open that address in a browser, save an HLS (`.m3u8`) link,
and pick **Test stream** on the TV.

## Installing on the TV

1. On the TV, open **Apps**, type `12345`, turn on Developer mode, enter your PC's IP and restart the TV.
2. Create a signing profile in the Tizen Certificate Manager.
3. Package and install:

```sh
(cd app && zip -r ../AniCouch.wgt .)
tizen package -t wgt -s <profile> -- AniCouch.wgt
sdb connect <tv-ip>
tizen install -n AniCouch.wgt -s <tv-ip>:26101
```

## Player controls

| Remote | Action |
|--------|--------|
| Left / Right | Seek 10 seconds |
| Rewind / Fast forward | Seek 30 seconds |
| OK | Pause, or skip the intro or outro when the button is showing |
| Up / Down | Show the controls and move to the button row (audio and subtitles) |
| Channel up / down | Next or previous episode |
| Back | Close the menu or leave the player |

## Credits

- Catalog data from [AniList](https://anilist.co)
- The Python service began from [walterwhite-69/Miruro-API](https://github.com/walterwhite-69/Miruro-API)
- Captions by [faster-whisper](https://github.com/SYSTRAN/faster-whisper)
- Subtitle font: Fira Sans, under the [SIL Open Font License](app/fonts/OFL.txt)
