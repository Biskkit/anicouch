"""Live AI captions: transcribe an HLS stream's audio with Whisper, starting where the viewer is.

The whole episode is transcribed in ~45 s batches (nearest the playback position first, then the rest),
so seeking is instant once it finishes. Nothing is written to disk; a job is dropped once the TV stops asking.
"""
import asyncio, ctypes, os, re, time
from urllib.parse import urljoin
import numpy as np

MODEL = os.environ.get("CAPTIONS_MODEL", "large-v3-turbo")
BATCH_S = 45          # seconds of audio per Whisper call
IDLE_S = 60           # drop a job when the TV hasn't polled for this long
UNLOAD_S = 600        # free the GPU this long after the last job ends

_model = None
_model_lock = asyncio.Lock()
_jobs = {}
_last_job_end = 0.0


def _load_model():
    try:  # pip-installed CUDA libraries (nvidia-cublas-cu12, nvidia-cudnn-cu12) aren't on the loader path
        import nvidia
        for lib in ("cublas/lib/libcublasLt.so.12", "cublas/lib/libcublas.so.12", "cudnn/lib/libcudnn.so.9"):
            ctypes.CDLL(os.path.join(nvidia.__path__[0], lib), mode=ctypes.RTLD_GLOBAL)
    except (ImportError, OSError):
        pass
    from faster_whisper import WhisperModel
    try:
        return WhisperModel(MODEL, device="cuda", compute_type="float16")
    except Exception as e:
        print(f"[captions] GPU unavailable ({e}), using CPU", flush=True)
        return WhisperModel(MODEL, device="cpu", compute_type="int8")


async def _get_model():
    global _model
    async with _model_lock:
        if _model is None:
            _model = await asyncio.to_thread(_load_model)
    return _model


def _attrs(line):
    return {k: v.strip('"') for k, v in re.findall(r'([A-Z0-9-]+)=("[^"]*"|[^,]*)', line)}


async def _segments(get, url, audio):
    """Follow a master playlist to one audio-carrying media playlist; return [(start_s, dur_s, url)]."""
    for _ in range(3):
        text = (await get(url)).decode("utf-8", "replace")
        lines = [l.strip() for l in text.splitlines() if l.strip()]
        if not any(l.startswith("#EXT-X-STREAM-INF") for l in lines):
            break
        media = [_attrs(l) for l in lines if l.startswith("#EXT-X-MEDIA:") and "TYPE=AUDIO" in l]
        media = [m for m in media if m.get("URI")]
        if media:  # separate audio renditions: the one the TV is playing, else the default
            a = (audio or "").lower()
            pick = next((m for m in media if a and (m.get("NAME", "").lower() == a or m.get("LANGUAGE", "").lower()[:2] == a[:2])), None) \
                or next((m for m in media if m.get("DEFAULT") == "YES"), media[0])
            url = urljoin(url, pick["URI"])
        else:  # audio muxed into the video: take the smallest variant
            variants = [(int(_attrs(l).get("BANDWIDTH", 0) or 0), nxt) for l, nxt in zip(lines, lines[1:]) if l.startswith("#EXT-X-STREAM-INF")]
            url = urljoin(url, min(variants)[1])
    # shortcut: encrypted (EXT-X-KEY) and fMP4 (EXT-X-MAP) playlists aren't handled; none of the current sources use them
    if any(l.startswith(("#EXT-X-KEY:METHOD=AES", "#EXT-X-MAP")) for l in lines):
        raise ValueError("encrypted or fMP4 stream")
    segs, t, dur = [], 0.0, None
    for l in lines:
        if l.startswith("#EXTINF:"):
            dur = float(l[8:].split(",")[0])
        elif not l.startswith("#") and dur is not None:
            segs.append((t, dur, urljoin(url, l)))
            t += dur
            dur = None
    return segs


def _ts_start(b):
    """Skip a fake image header some CDNs put in front of MPEG-TS segments."""
    for o in range(min(len(b) - 376, 4096)):
        if b[o] == 0x47 and b[o + 188] == 0x47 and b[o + 376] == 0x47:
            return b[o:]
    return b


async def _decode(data):
    p = await asyncio.create_subprocess_exec(
        "ffmpeg", "-v", "error", "-i", "pipe:0", "-vn", "-ac", "1", "-ar", "16000", "-f", "s16le", "pipe:1",
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
    out, _ = await p.communicate(data)
    return np.frombuffer(out, np.int16).astype(np.float32) / 32768


def _lines(segments, offset):
    """Whisper segments -> subtitle cues (ms): one sentence each (a speaker change almost always falls
    between sentences), split further at pauses or past ~6 s / ~80 characters."""
    cues = []
    for s in segments:
        if s.avg_logprob < -0.8:  # unsure guesses: Whisper "hearing" words in music or noise
            continue
        cur = []
        for w in s.words or []:
            if cur and (w.end - cur[0].start > 6 or sum(len(x.word) for x in cur) > 80 or w.start - cur[-1].end > 0.7):
                cues.append(cur)
                cur = []
            cur.append(w)
            if w.word.rstrip()[-1:] in ".?!":
                cues.append(cur)
                cur = []
        if cur:
            cues.append(cur)
    out = [{"start": int((offset + c[0].start) * 1000), "end": int((offset + c[-1].end) * 1000),
            "text": "".join(w.word for w in c).strip()} for c in cues]
    for a, b in zip(out, out[1:] + [None]):  # keep short lines ("Yes!") up for at least 1 s, never over the next
        a["end"] = max(a["end"], min(a["start"] + 1000, b["start"] if b else a["start"] + 1000))
    return out


# Whisper sometimes drops all punctuation for a stretch; a punctuated prompt keeps it, and sentences are
# how lines get split. English only, so it can't push Japanese audio toward English. The prompt only reaches
# the first 30 s window of a call (the rest start without it), so audio goes in chunks under 30 s.
_PROMPT = {"en": "Hello there. How are you? I'm fine, thanks! Well, let's go."}

def _chunks(audio):
    """Cut audio into pieces under 30 s at the quietest moments: a cut through a word makes Whisper
    answer with just the prompt ("I'm fine, thanks!") and skip the speech."""
    sr, frame = 16000, 1600  # 0.1 s frames
    cuts, start = [], 0
    while (len(audio) - start) / sr > 28:
        lo = start + max(len(audio) - start - 29 * sr, 8 * sr)
        hi = start + 28 * sr
        loud = [float(np.sqrt(np.mean(audio[i:i + frame] ** 2))) for i in range(lo, hi, frame)]
        start = lo + loud.index(min(loud)) * frame
        cuts.append(start)
    edges = [0] + cuts + [len(audio)]
    return [(a, audio[a:b]) for a, b in zip(edges, edges[1:])]

def _transcribe(model, audio, offset, lang):
    if lang is None:  # detect first, so the job's first batch (wherever playback resumed) gets the prompt too
        code, prob, _ = model.detect_language(audio, language_detection_segments=2)
        lang = code if prob > 0.7 else None
    cues, info = [], None
    for st, part in _chunks(audio):
        if len(part) < 8000:
            continue
        segs, info = model.transcribe(part, language=lang, vad_filter=False, word_timestamps=True,  # the VAD misses voices over noise (crowds, music)
                                      condition_on_previous_text=False, initial_prompt=_PROMPT.get(lang))
        prompt = _PROMPT.get(lang, "")
        cues += _lines([x for x in segs if x.text.strip() not in prompt], offset + st / 16000)  # drop the prompt echoed back
    return cues, info


class Job:
    def __init__(self, url, get, audio):
        self.url, self.get, self.audio = url, get, audio
        self.batches, self.done, self.cues = [], [], {}
        self.want, self.seen, self.lang, self.error = 0.0, time.time(), None, None
        self.sem, self.tries = asyncio.Semaphore(4), {}  # some CDNs answer 429 to many parallel downloads
        self.task = asyncio.create_task(self.run())

    def pick(self, skip=None):
        if not self.batches:
            return None
        w = max(0, next((i for i, b in enumerate(self.batches) if b[0] + b[1] > self.want), len(self.batches) - 1))
        return next((i for i in list(range(w, len(self.batches))) + list(range(w)) if not self.done[i] and i != skip), None)

    async def _get(self, u):
        for attempt in range(5):
            async with self.sem:
                try:
                    return await self.get(u)
                except Exception as e:
                    err = e
            if "429" not in str(err) and attempt:
                break
            await asyncio.sleep(2 ** attempt)  # back off: 1, 2, 4, 8 s
        raise err

    async def fetch(self, i):
        parts = await asyncio.gather(*(self._get(u) for u in self.batches[i][2]), return_exceptions=True)
        bad = [p for p in parts if not isinstance(p, bytes)]
        if bad:  # a gap would shift every later line's timing, so the whole batch is retried instead
            print(f"[captions] batch {i}: {len(bad)}/{len(parts)} segments failed: {bad[0]!r}", flush=True)
            return None
        return await _decode(b"".join(_ts_start(p) for p in parts))

    async def run(self):
        global _last_job_end
        try:
            segs = await _segments(self.get, self.url, self.audio)
            for s in segs:  # group segments into ~BATCH_S second batches
                if not self.batches or self.batches[-1][1] >= BATCH_S:
                    self.batches.append([s[0], 0.0, []])
                self.batches[-1][1] += s[1]
                self.batches[-1][2].append(s[2])
            self.done = [False] * len(self.batches)
            model = await _get_model()
            i = self.pick()
            nxt = asyncio.create_task(self.fetch(i)) if i is not None else None
            while nxt and time.time() - self.seen < IDLE_S:
                audio = await nxt
                j = self.pick(skip=i)  # download the next batch while this one is transcribed
                nxt = asyncio.create_task(self.fetch(j)) if j is not None else None
                if audio is not None and len(audio):
                    cues, info = await asyncio.to_thread(_transcribe, model, audio, self.batches[i][0], self.lang)
                    self.cues[i] = cues
                    if self.lang is None and cues and info.language_probability > 0.7:
                        self.lang = info.language  # detected once, so music-only batches can't flip it
                    self.done[i] = True
                else:
                    self.tries[i] = self.tries.get(i, 0) + 1
                    self.done[i] = self.tries[i] >= 3
                i = j
            if nxt:
                nxt.cancel()
        except Exception as e:
            self.error = str(e)
            print(f"[captions] {e!r}", flush=True)
        finally:
            _last_job_end = time.time()
            asyncio.get_running_loop().call_later(UNLOAD_S + 1, _maybe_unload)


def _maybe_unload():
    global _model
    if _model is not None and not any(not j.task.done() for j in _jobs.values()) and time.time() - _last_job_end >= UNLOAD_S:
        _model = None


async def poll(url, get, pos_s, audio):
    """Start or continue captioning `url`; returns every cue so far."""
    key = (url.split("?")[0], audio)  # the token changes on every /api/play, the stream doesn't
    job = _jobs.get(key)
    if job is None or (job.task.done() and not job.error and not all(job.done or [False])):  # resume after idle
        for k, j in list(_jobs.items()):  # one TV, one stream: stop anything else
            j.task.cancel()
            del _jobs[k]
        job = _jobs[key] = Job(url, get, audio)
    job.want, job.seen = pos_s, time.time()
    return {
        "done": bool(job.done) and all(job.done),
        "error": job.error,
        # only batches that were really transcribed: elsewhere the TV can't tell signs from speech
        "covered": [[int(b[0] * 1000), int((b[0] + b[1]) * 1000)] for i, b in enumerate(job.batches) if i in job.cues],
        "cues": sorted((c for v in job.cues.values() for c in v), key=lambda c: c["start"]),
    }
