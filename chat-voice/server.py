"""chat-voice: hears and speaks for all of Iris (docs/speech.md).

Serves only its Unix socket. It gets raw sound and text, never a file, keeps
neither, and holds no secret. Its network is there for the one download.
"""

import asyncio
import contextlib
import logging
import os
import time

import numpy as np
from aiohttp import WSMsgType, web

from ear import Ear
from encode import FORMATS, Encoder
from speech import FRAME, HEAR_RATE, SAY_RATE, VOICES, Models, Speech

SOCKET = os.getenv("CHAT_VOICE_SOCKET", "/run/voice/voice.sock")
#: The models leave the memory after so long without a word.
IDLE_SECONDS = 900
#: 15 minutes of 16 kHz sound.
MAX_BODY = 15 * 60 * HEAR_RATE * 2 + 4096
#: So many recordings, and so many texts, are taken at the same time. They take turns; one more is told to come back.
MAX_WAITING = 8
#: A text comes cut into sentences.
MAX_PIECES, MAX_PIECE = 400, 1000
log = logging.getLogger("chat-voice")


class Voice:
    def __init__(self, speech, models):
        self.speech, self.models = speech, models
        self.sessions, self.used = 0, time.monotonic()
        #: Conversations that are open right now; recordings and texts make room for them.
        self.talks = 0
        self.working = {"hear": 0, "say": 0}
        self._texts = asyncio.Lock()

    def state(self) -> dict:
        busy = self.models.task is not None and not self.models.task.done()
        name = "downloading" if busy else "ready" if self.models.complete else "missing"
        return {"ok": True, "state": name, "loaded": self.speech.loaded, "bytes": self.models.total,
                "done": self.models.done if busy else 0, "error": self.models.error, "voices": list(VOICES)}

    async def ready(self) -> None:
        if not self.models.complete:
            raise web.HTTPConflict(text="models_missing")
        self.used = time.monotonic()
        await self.speech.load()

    async def health(self, _request: web.Request) -> web.Response:
        return web.json_response(self.state())

    async def prepare(self, _request: web.Request) -> web.Response:
        if not self.models.complete:
            self.models.fetch()
        return web.json_response(self.state())

    @contextlib.asynccontextmanager
    async def work(self, kind: str):
        """One recording or text. Before the models are loaded it is counted, so that they stay until it is done."""
        if self.working[kind] >= MAX_WAITING:
            raise web.HTTPServiceUnavailable(text="speech_busy")
        self.working[kind] += 1
        self.sessions += 1
        try:
            await self.ready()
            yield
        finally:
            self.working[kind] -= 1
            self.sessions -= 1
            self.used = time.monotonic()

    async def hear(self, request: web.Request) -> web.Response:
        """One recording as 16-bit sound at 16 kHz."""
        async with self.work("hear"):
            data = await request.read()
            samples = np.frombuffer(data[: len(data) & ~1], "<i2").astype(np.float32) / 32768
            segments = []
            async for segment in self.speech.transcribe(samples, lambda: self.talks > 0):
                segments.append(segment)
                if request.transport is None:
                    break
            return web.json_response({"text": " ".join(segment["text"] for segment in segments), "segments": segments,
                                      "duration": round(samples.size / HEAR_RATE, 2)})

    async def say(self, request: web.Request) -> web.StreamResponse:
        """A text, cut into sentences, as one sound file. It is sent sentence by sentence."""
        order = await request.json()
        pieces, name = order.get("pieces"), order.get("format")
        if name not in FORMATS or order.get("voice") not in VOICES or not isinstance(pieces, list) or not 0 < len(pieces) <= MAX_PIECES \
                or not all(isinstance(piece, str) and len(piece) <= MAX_PIECE for piece in pieces):
            raise web.HTTPBadRequest(text="bad_order")
        speed = min(1.5, max(0.7, float(order.get("speed") or 1.05)))
        async with self.work("say"):
            encoder, answer = Encoder(name, SAY_RATE), None
            for piece in pieces:
                # A conversation waits for one sentence at most, and two texts take turns.
                async with self._texts:
                    try:
                        sound = await self.speech.say(piece, order["voice"], order.get("lang") or "na", speed, 8)
                    except Exception:  # noqa: BLE001 - one sentence that cannot be spoken does not end the text
                        log.exception("could not speak")
                        continue
                data = encoder.feed(sound)
                if answer is None:
                    answer = web.StreamResponse(headers={"content-type": encoder.media_type})
                    await answer.prepare(request)
                if request.transport is None:
                    return answer
                if data:
                    await answer.write(data)
            if answer is None:
                raise web.HTTPInternalServerError(text="speech_failed")
            await answer.write(encoder.end())
            await answer.write_eof()
            return answer

    async def session(self, request: web.Request) -> web.WebSocketResponse:
        await self.ready()
        socket = web.WebSocketResponse(max_msg_size=1 << 20, heartbeat=20)
        await socket.prepare(request)
        self.sessions += 1
        self.talks += 1
        orders: asyncio.Queue = asyncio.Queue()
        epoch = 0

        async def tell(event: dict) -> None:
            if not socket.closed:
                await socket.send_json(event)

        async def speak() -> None:
            while True:
                order, of = await orders.get()
                if of != epoch:
                    continue
                begun = time.monotonic()
                try:
                    sound = await self.speech.say(order["text"][:1000], order["voice"] if order.get("voice") in VOICES else "F2",
                                                  order.get("lang") or "na", min(1.5, max(0.7, float(order.get("speed") or 1.05))),
                                                  5 if order.get("quick") else 8)
                except Exception:  # noqa: BLE001 - one sentence that cannot be spoken does not end the conversation
                    log.exception("could not speak")
                    sound = np.zeros(0, np.int16)
                if of == epoch and not socket.closed:
                    await socket.send_json({"type": "audio", "id": order.get("id"), "rate": SAY_RATE, "samples": int(sound.size),
                                            "took": round(time.monotonic() - begun, 3)})
                    await socket.send_bytes(sound.tobytes())

        ear, speaker = Ear(self.speech, tell), asyncio.create_task(speak())
        await tell({"type": "ready", "frame": FRAME, "rate": HEAR_RATE})
        try:
            async for message in socket:
                self.used = time.monotonic()
                if message.type == WSMsgType.BINARY:
                    await ear.feed(message.data)
                elif message.type == WSMsgType.TEXT:
                    order = message.json()
                    if order.get("type") == "say":
                        orders.put_nowait((order, epoch))
                    elif order.get("type") == "hush":
                        epoch += 1
                    elif order.get("type") == "listen":
                        ear.playing, ear.patience = bool(order.get("playing")), float(order.get("patience") or 0)
                    elif order.get("type") == "finish":
                        await ear.finish()
                        await tell({"type": "finished"})
        finally:
            speaker.cancel()
            self.sessions -= 1
            self.talks -= 1
            self.used = time.monotonic()
        return socket

    async def rest(self, _app: web.Application):
        async def watch() -> None:
            while True:
                await asyncio.sleep(30)
                if self.speech.loaded and not self.sessions and time.monotonic() - self.used > IDLE_SECONDS:
                    self.speech.unload()

        task = asyncio.create_task(watch())
        yield
        task.cancel()

    def app(self) -> web.Application:
        app = web.Application(client_max_size=MAX_BODY)
        app.add_routes([web.get("/health", self.health), web.post("/prepare", self.prepare), web.post("/hear", self.hear),
                        web.post("/say", self.say), web.get("/session", self.session)])
        app.cleanup_ctx.append(self.rest)
        return app


async def serve() -> None:
    models = Models()
    runner = web.AppRunner(Voice(Speech(models), models).app(), access_log=None, handle_signals=True)
    await runner.setup()
    with contextlib.suppress(FileNotFoundError):
        os.unlink(SOCKET)
    await web.UnixSite(runner, SOCKET).start()
    # Only the containers that mount this directory reach it, and the API runs as another user.
    os.chmod(SOCKET, 0o666)
    try:
        await asyncio.Event().wait()
    finally:
        await runner.cleanup()


if __name__ == "__main__":
    logging.basicConfig(level=logging.WARNING)
    with contextlib.suppress(web.GracefulExit, KeyboardInterrupt):
        asyncio.run(serve())
