import json, gzip, httpx, os
from contextlib import asynccontextmanager
from urllib.parse import urlparse
from curl_cffi.requests import AsyncSession
from fastapi import FastAPI, HTTPException
from fastapi.responses import StreamingResponse
from dotenv import load_dotenv

load_dotenv()
_proxy_session: AsyncSession = None

@asynccontextmanager
async def lifespan(app: FastAPI):
    global _proxy_session
    _proxy_session = AsyncSession(impersonate="firefox155")
    yield
    await _proxy_session.close()

app = FastAPI(title="Miruro API", version="2.0", lifespan=lifespan)
ENV_FILE = os.path.join(os.path.dirname(__file__), ".env")

def _get_headers() -> dict:
    cf = os.environ.get("CF_CLEARANCE", "")
    try:
        for line in open(ENV_FILE).read().splitlines():
            if line.startswith("CF_CLEARANCE="):
                cf = line.split("=", 1)[1].strip()
                break
    except OSError:
        pass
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
        r = await s.get(f"{MIRURO_BASE}/anime",
                        params={"q": title, "limit": 5, "sort": "-popularity", "is_adult": "false"},
                        headers=_get_headers())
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
        r = await s.get(f"{MIRURO_BASE}/anime/{catalog_id}/episodes",
                        params={"limit": 10000}, headers=_get_headers())
    if r.status_code != 200:
        raise HTTPException(status_code=r.status_code, detail=r.text[:200])
    ep_list = decode_octet_stream(r.content).get("data", [])
    items = [{"id": f"play/{catalog_id}/{ep['episode_number']}",
              "number": ep["episode_number"],
              "title": ep.get("title")} for ep in ep_list]
    return {"providers": {"anikoto": {"episodes": {"sub": items}}}}

@app.get("/episodes/{anilist_id}")
async def get_episodes(anilist_id: int):
    return await _fetch_raw_episodes(anilist_id)

@app.get("/proxy")
async def proxy_url(url: str, referer: str = ""):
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
    r = await _proxy_session.get(url, headers=h, stream=True)
    if r.status_code != 200:
        raise HTTPException(status_code=r.status_code, detail=f"proxy upstream {r.status_code}")
    media_type = r.headers.get("content-type", "application/octet-stream")
    async def _stream():
        async for chunk in r.aiter_content(chunk_size=65536):
            yield chunk
    return StreamingResponse(_stream(), media_type=media_type)

@app.get("/play/{catalog_id}/{episode_number}")
async def get_play(catalog_id: str, episode_number: int, track: str = "ssub"):
    async with AsyncSession(impersonate="firefox155") as s:
        r = await s.get(
            f"{MIRURO_BASE}/anime/{catalog_id}/episodes/{episode_number}/play",
            headers=_get_headers())
    if r.status_code != 200:
        raise HTTPException(status_code=r.status_code, detail=r.text[:200])
    play = decode_octet_stream(r.content)
    all_tracks = play.get("tracks", [])
    # Try requested track first, then fall back through the rest
    track_order = [track] + [t["track"] for t in all_tracks if t["track"] != track]
    track_map = {t["track"]: t for t in all_tracks}
    for tname in track_order:
        t = track_map.get(tname)
        if not t:
            continue
        for provider in t.get("providers", []):
            for server in provider.get("servers", []):
                streams = server.get("streams", [])
                if streams and streams[0].get("url"):
                    subs = [{"label": s.get("label", "English"), "url": s["file"]}
                            for s in provider.get("subtitles", []) if s.get("file")]
                    return {"streams": [{"url": streams[0]["url"], "type": "hls"}],
                            "subtitles": subs,
                            "headers": server.get("headers", {})}
    raise HTTPException(status_code=404, detail="No direct stream found in play response")
