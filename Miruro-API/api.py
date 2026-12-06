import json, gzip, glob, httpx, os, shutil, sqlite3, tempfile
from contextlib import asynccontextmanager
from urllib.parse import urlparse
from curl_cffi.requests import AsyncSession
from fastapi import FastAPI, HTTPException
from fastapi.responses import StreamingResponse
import captions

_proxy_session: AsyncSession = None

def _firefox_cf_clearance() -> str:
    profile_dirs = [os.path.expandvars(r"%APPDATA%\Mozilla\Firefox\Profiles"),
                    os.path.expanduser("~/.config/mozilla/firefox"),
                    os.path.expanduser("~/.mozilla/firefox")]
    for db_path in [p for d in profile_dirs for p in glob.glob(os.path.join(d, "*", "cookies.sqlite"))]:
        tmp = None
        try:
            with tempfile.NamedTemporaryFile(suffix=".sqlite", delete=False) as f:
                tmp = f.name
            shutil.copy2(db_path, tmp)
            conn = sqlite3.connect(tmp)
            row = conn.execute(
                "SELECT value FROM moz_cookies WHERE host LIKE '%miruro%' AND name='cf_clearance'"
                " AND expiry > CAST(strftime('%s','now') AS INTEGER) ORDER BY expiry DESC LIMIT 1"
            ).fetchone()
            conn.close()
            if row:
                return row[0]
        except Exception:
            pass
        finally:
            if tmp and os.path.exists(tmp):
                os.unlink(tmp)
    return ""

def _is_cf_blocked(r) -> bool:
    return r.status_code == 403 or b"Just a moment" in r.content[:300]

async def _miruro_get(session, url: str, **kwargs):
    r = await session.get(url, headers=_get_headers(), **kwargs)
    if _is_cf_blocked(r):
        print("[cf] blocked — retrying with fresh Firefox cookie")
        r = await session.get(url, headers=_get_headers(), **kwargs)
    return r

@asynccontextmanager
async def lifespan(app: FastAPI):
    global _proxy_session
    _proxy_session = AsyncSession(impersonate="firefox155")
    yield
    await _proxy_session.close()

app = FastAPI(title="Miruro API", version="2.0", lifespan=lifespan)

def _get_headers() -> dict:
    cf = _firefox_cf_clearance()
    if not cf:
        print("[cf] WARNING: no valid cf_clearance in Firefox — open Firefox, visit miruro.tv, then close it")
    return {
        "Cookie": f"cf_clearance={cf}",
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:161.0) Gecko/20100101 Firefox/161.0",
        "Accept": "*/*",
        "Accept-Language": "en-US,en;q=0.9",
        "Referer": "https://www.miruro.tv/",
        "Sec-Fetch-Dest": "empty",
        "Sec-Fetch-Mode": "cors",
        "Sec-Fetch-Site": "same-origin",
    }

ANILIST_URL = "https://graphql.anilist.co"
MIRURO_BASE = "https://www.miruro.tv/api/v1"
XOR_KEY = b"miruro/catalog"

def decode_octet_stream(raw: bytes) -> dict:
    data = bytearray(raw)
    for i in range(len(data)):
        data[i] ^= XOR_KEY[i % len(XOR_KEY)]
    return json.loads(gzip.decompress(bytes(data)))

_catalog_cache: dict = {}

async def _anilist_title(anilist_id: int) -> str:
    query = "query($id:Int){Media(id:$id,type:ANIME){title{romaji}}}"
    async with httpx.AsyncClient(timeout=15.0) as client:
        r = await client.post(ANILIST_URL, json={"query": query, "variables": {"id": anilist_id}})
    return r.json()["data"]["Media"]["title"]["romaji"]

async def get_catalog_id(anilist_id: int) -> str:
    if anilist_id in _catalog_cache:
        return _catalog_cache[anilist_id]
    title = await _anilist_title(anilist_id)
    async with AsyncSession(impersonate="firefox155") as s:
        r = await _miruro_get(s, f"{MIRURO_BASE}/anime",
                              params={"q": title, "limit": 5, "sort": "-popularity", "is_adult": "false"})
    if r.status_code != 200:
        raise HTTPException(status_code=502, detail=f"miruro search failed ({r.status_code}) for '{title}'")
    results = decode_octet_stream(r.content).get("data", [])
    for entry in results:
        if str(anilist_id) in entry.get("external_ids", {}).get("anilist", []):
            _catalog_cache[anilist_id] = entry["id"]
            return entry["id"]
    raise HTTPException(status_code=404, detail=f"No miruro catalog entry for anilist_id {anilist_id} (title: '{title}')")

async def _fetch_raw_episodes(anilist_id: int) -> dict:
    catalog_id = await get_catalog_id(anilist_id)
    async with AsyncSession(impersonate="firefox155") as s:
        r = await _miruro_get(s, f"{MIRURO_BASE}/anime/{catalog_id}/episodes", params={"limit": 10000})
    if r.status_code != 200:
        raise HTTPException(status_code=r.status_code, detail=r.text[:200])
    ep_list = decode_octet_stream(r.content).get("data", [])
    items = [{"id": f"play/{catalog_id}/{ep['episode_number']}",
              "number": ep["episode_number"],
              "title": ep.get("title"),
              "image": ep.get("thumbnail_url"),
              "description": ep.get("synopsis")} for ep in ep_list]
    return {"providers": {"anikoto": {"episodes": {"sub": items}}}}

@app.get("/episodes/{anilist_id}")
async def get_episodes(anilist_id: int):
    return await _fetch_raw_episodes(anilist_id)

def _proxy_headers(referer: str) -> dict:
    h = {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:161.0) Gecko/20100101 Firefox/161.0",
        "Accept": "*/*",
        "Accept-Language": "en-US,en;q=0.9",
    }
    if referer:
        h["Referer"] = referer
        try:
            parsed = urlparse(referer)
            h["Origin"] = f"{parsed.scheme}://{parsed.netloc}"
        except Exception:
            pass
    return h

@app.get("/proxy")
async def proxy_url(url: str, referer: str = ""):
    r = await _proxy_session.get(url, headers=_proxy_headers(referer), stream=True)
    if r.status_code != 200:
        raise HTTPException(status_code=r.status_code, detail=f"proxy upstream {r.status_code}")
    media_type = r.headers.get("content-type", "application/octet-stream")
    async def _stream():
        async for chunk in r.aiter_content(chunk_size=65536):
            yield chunk
    return StreamingResponse(_stream(), media_type=media_type)

@app.get("/captions")
async def get_captions(url: str, referer: str = "", pos: float = 0, audio: str = ""):
    """Live AI captions for an HLS stream (see captions.py); pos is the playback position in ms."""
    async def get(u):
        r = await _proxy_session.get(u, headers=_proxy_headers(referer), timeout=20)
        if r.status_code != 200:
            raise HTTPException(status_code=502, detail=f"upstream {r.status_code}")
        return r.content
    return await captions.poll(url, get, pos / 1000, audio)

@app.get("/play/{catalog_id}/{episode_number}")
async def get_play(catalog_id: str, episode_number: int, track: str = "ssub"):
    async with AsyncSession(impersonate="firefox155") as s:
        r = await _miruro_get(s, f"{MIRURO_BASE}/anime/{catalog_id}/episodes/{episode_number}/play")
    if r.status_code != 200:
        raise HTTPException(status_code=r.status_code, detail=r.text[:200])
    play = decode_octet_stream(r.content)
    all_tracks = play.get("tracks", [])
    track_map = {t["track"]: t for t in all_tracks}

    def collect(tname):
        t = track_map.get(tname)
        if not t:
            return []
        result = []
        for provider in t.get("providers", []):
            for server in provider.get("servers", []):
                streams = server.get("streams", [])
                if streams and streams[0].get("url"):
                    subs = [{"label": s.get("label", "English"), "url": s["file"]}
                            for s in provider.get("subtitles", []) if s.get("file")]
                    result.append({
                        "url": streams[0]["url"],
                        "type": "hls",
                        "subtitles": subs,
                        "headers": server.get("headers", {}),
                    })
        return result

    # Collect sub-type and dub streams separately
    sub_track_names = [t["track"] for t in all_tracks if t["track"] != "dub"]
    # Requested sub track first, then others
    if track in sub_track_names:
        sub_track_names = [track] + [t for t in sub_track_names if t != track]

    sub_streams = []
    for tname in sub_track_names:
        sub_streams.extend(collect(tname))
    dub_streams = collect("dub")

    if not sub_streams and not dub_streams:
        raise HTTPException(status_code=404, detail="No direct stream found in play response")
    # intro/outro times (seconds); the tracks agree, so the first track that has them is enough
    skip_times = next((t["skip_times"] for t in all_tracks if t.get("skip_times")), [])
    skip = [{"kind": k["kind"], "start": k["start"], "end": k["end"]} for k in skip_times]
    if not skip:
        # skip_times is often empty while individual providers still carry intro/outro
        for kind in ("intro", "outro"):
            k = next((p[kind] for t in all_tracks for p in t.get("providers", [])
                      if isinstance(p.get(kind), dict) and (p[kind].get("end") or 0) > (p[kind].get("start") or 0)), None)
            if k:
                skip.append({"kind": kind, "start": k["start"], "end": k["end"]})
    return {"sub": sub_streams, "dub": dub_streams, "skip": skip}
