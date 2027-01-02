"""What chat-voice decides without its models: when somebody is done, whose turn it is, and which files it takes and makes."""

import asyncio
import hashlib
import io
import os
import tempfile
import unittest

import av
import numpy as np
from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer

from ear import Ear
from encode import FORMATS
from server import MAX_WAITING, Voice
from speech import FRAME, HEAR_RATE, SAY_RATE, WINDOW, Models, Speech, pronounce, sentences


class FakeSpeech:
    """Loud is speech. `texts` is what it understands, one after another."""

    loaded = True

    def __init__(self, *texts: str, slow: float = 0):
        self.texts, self.slow, self.heard, self.said = list(texts), slow, [], []

    async def load(self) -> None:
        pass

    def probability(self, frame: np.ndarray, state: tuple) -> tuple[float, tuple]:
        return float(min(1, np.abs(frame).max() * 2)), state

    async def hear(self, samples: np.ndarray) -> str:
        self.heard.append(samples.size / HEAR_RATE)
        await asyncio.sleep(self.slow)
        return self.texts.pop(0) if self.texts else ""

    async def transcribe(self, samples: np.ndarray, talking=lambda: False):
        yield {"start": 0.0, "end": 0.05, "text": f"{samples.size} samples"}

    async def say(self, text: str, voice: str, lang: str, speed: float, steps: int) -> np.ndarray:
        self.said.append((text, voice, lang, steps))
        await asyncio.sleep(self.slow)
        if text == "broken":
            raise ValueError("cannot be spoken")
        return np.ones(100 if steps == 5 else SAY_RATE, "<i2")


def sound(seconds: float, level: float) -> bytes:
    return np.full(int(seconds * HEAR_RATE / FRAME) * FRAME, level * 32767, "<i2").tobytes()


class EarTest(unittest.IsolatedAsyncioTestCase):
    async def play(self, ear: Ear, *pieces: tuple[float, float]) -> None:
        for seconds, level in pieces:
            data = sound(seconds, level)
            for at in range(0, len(data), FRAME * 2):
                await ear.feed(data[at : at + FRAME * 2])
                await asyncio.sleep(0)

    def ear(self, *texts: str, **options) -> tuple[Ear, list]:
        events: list = []

        async def tell(event: dict) -> None:
            events.append(event)

        return Ear(FakeSpeech(*texts), tell, **options), events

    async def test_a_sentence_ends_after_a_short_silence(self):
        ear, events = self.ear("Wie spät ist es?")
        await self.play(ear, (0.5, 0), (1, 0.9), (0.42, 0))
        self.assertEqual(["speech", "heard"], [event["type"] for event in events])
        self.assertFalse(events[-1]["final"])
        await self.play(ear, (0.2, 0))
        self.assertEqual({"type": "heard", "text": "Wie spät ist es?", "final": True}, events[-1])
        self.assertGreater(ear.speech.heard[0], 1.2, "the start of the first word is not cut off")

    async def test_going_on_after_a_breath_is_one_sentence(self):
        ear, events = self.ear("Ich möchte", "Ich möchte morgen fahren.")
        await self.play(ear, (0.5, 0), (1, 0.9), (0.35, 0), (1, 0.9), (0.6, 0))
        self.assertEqual(["Ich möchte morgen fahren."], [event["text"] for event in events if event.get("final")])

    async def test_an_open_word_is_waited_for(self):
        ear, events = self.ear("Ich fahre morgen und")
        await self.play(ear, (0.5, 0), (1, 0.9), (1, 0))
        self.assertFalse(any(event.get("final") for event in events))
        await self.play(ear, (0.6, 0))
        self.assertTrue(events[-1]["final"])

    async def test_a_noise_is_nothing(self):
        ear, events = self.ear("")
        await self.play(ear, (0.5, 0), (0.3, 0.9), (0.6, 0))
        self.assertEqual({"type": "nothing"}, events[-1])
        await self.play(ear, (0.06, 0.9), (1, 0))
        self.assertEqual({"type": "nothing"}, events[-1])

    async def test_an_echo_does_not_interrupt_but_a_voice_does(self):
        ear, events = self.ear("Stopp.")
        ear.playing = True
        await self.play(ear, (0.5, 0), (0.2, 0.9), (0.5, 0), (2, 0.3))
        self.assertEqual([], events)
        await self.play(ear, (0.5, 0), (0.5, 0.9))
        self.assertEqual(["speech"], [event["type"] for event in events])

    async def test_a_long_speech_is_understood_in_parts_once_each(self):
        ear, events = self.ear("Eins.", "Zwei.", "Drei.")
        await self.play(ear, (0.5, 0), (13, 0.9), (0.4, 0), (13, 0.9), (0.4, 0), (2, 0.9), (0.6, 0))
        self.assertEqual("Eins. Zwei. Drei.", events[-1]["text"])
        self.assertEqual(3, len(ear.speech.heard))
        self.assertLess(max(ear.speech.heard), 15)
        ear, events = self.ear("Der Strom.", "weil es eng ist.", "Dann das Licht.")
        await self.play(ear, (0.5, 0), (7, 0.9), (0.2, 0), (7, 0.9), (0.2, 0), (2, 0.9), (0.6, 0))
        self.assertEqual("Der Strom weil es eng ist. Dann das Licht.", events[-1]["text"])
        ear, events = self.ear("Eins", "zwei.")
        await self.play(ear, (0.5, 0), (40, 0.9), (0.6, 0))
        self.assertEqual("Eins zwei.", events[-1]["text"], "without any pause it is cut")

    async def test_a_part_is_understood_while_the_speaker_goes_on(self):
        ear, events = self.ear("Eins.", "Zwei.")
        ear.speech.slow = 0.05
        await self.play(ear, (0.5, 0), (7, 0.9), (0.25, 0), (2, 0.9))
        self.assertEqual(["speech"], [event["type"] for event in events], "the breath was shorter than the understanding")
        await self.play(ear, (0.3, 0))
        await asyncio.sleep(0.12)
        await self.play(ear, (0.3, 0))
        self.assertEqual({"type": "heard", "text": "Eins. Zwei.", "final": True}, events[-1])
        self.assertLess(ear.speech.heard[1], 3, "only the rest was left to do")

    async def test_switching_off_hands_over_what_was_said(self):
        ear, events = self.ear("Bis hier", patience=5)
        await self.play(ear, (0.5, 0), (1, 0.9))
        await ear.finish()
        self.assertEqual({"type": "heard", "text": "Bis hier", "final": True}, events[-1])


class Present:
    complete, task, total, done, error = True, None, 5, 0, ""


class RecordingTest(unittest.IsolatedAsyncioTestCase):
    def test_sentences_have_their_times(self):
        tokens, starts = [" Um", " 3", ".", "5", " Uhr", ".", " Ja", "!"], [1.1, 1.3, 1.4, 1.5, 1.6, 1.8, 2.5, 2.7]
        ends = [moment + 0.1 for moment in starts]
        self.assertEqual([("Um 3.5 Uhr.", 0.1, 0.9), ("Ja!", 1.5, 1.8)],
                         [(s["text"], round(s["start"], 2), round(s["end"], 2)) for s in sentences(tokens, starts, ends, 1, 4)])
        self.assertEqual([], sentences([], [], [], 0, 1))

    def speech(self) -> tuple[Speech, list]:
        speech, order = Speech(None), []

        def timed(samples: np.ndarray) -> list[dict]:
            order.append((int(samples[0]), samples.size))
            return [{"start": 1, "end": 2, "text": "x"}]

        speech._timed = timed
        return speech, order

    async def test_recordings_take_turns_and_count_from_their_start(self):
        speech, order = self.speech()

        async def hear(mark: int) -> list[dict]:
            return [s async for s in speech.transcribe(np.full(WINDOW * 2, mark, np.float32))]

        first, _ = await asyncio.gather(hear(1), hear(2))
        self.assertEqual([1, 2, 1, 2], [mark for mark, _ in order][:4])
        self.assertEqual(1, first[0]["start"])
        self.assertAlmostEqual(1 + order[0][1] / HEAR_RATE, first[1]["start"], places=1)

    async def test_pieces_are_shorter_while_somebody_talks(self):
        speech, order = self.speech()
        _ = [s async for s in speech.transcribe(np.zeros(WINDOW * 2, np.float32), lambda: True)]
        self.assertLessEqual(max(size for _, size in order), 10 * HEAR_RATE)


class ServerTest(unittest.IsolatedAsyncioTestCase):
    async def test_a_text_becomes_a_file(self):
        speech = FakeSpeech()
        async with TestClient(TestServer(Voice(speech, Present()).app())) as client:
            order = {"pieces": ["Eins.", "broken", "Zwei."], "voice": "F2", "lang": "de"}
            for name, (_, _, media_type) in FORMATS.items():
                with self.subTest(name):
                    answer = await client.post("/say", json={**order, "format": name})
                    self.assertEqual((200, media_type), (answer.status, answer.headers["content-type"]))
                    body = await answer.read()
                    if name == "pcm":
                        self.assertEqual(2 * 24_000 * 2, len(body))
                        continue
                    with av.open(io.BytesIO(body)) as file:
                        self.assertAlmostEqual(2, sum(f.samples / f.sample_rate for f in file.decode(audio=0)), delta=0.1)
            for wrong in ({"format": "exe"}, {"voice": "nobody"}, {"pieces": []}, {"pieces": ["x" * 1001]}):
                self.assertEqual(400, (await client.post("/say", json={**order, "format": "mp3", **wrong})).status)
            self.assertEqual(500, (await client.post("/say", json={**order, "pieces": ["broken"], "format": "mp3"})).status)

    async def test_too_many_at_once_are_told_to_come_back(self):
        speech = FakeSpeech(slow=0.2)
        async with TestClient(TestServer(Voice(speech, Present()).app())) as client:
            order = {"pieces": ["Eins."], "voice": "F2", "format": "pcm"}
            answers = await asyncio.gather(*(client.post("/say", json=order) for _ in range(MAX_WAITING + 1)))
            self.assertEqual([200] * MAX_WAITING + [503], sorted(answer.status for answer in answers))

    async def test_a_session(self):
        speech = FakeSpeech("Hallo.")
        async with TestClient(TestServer(Voice(speech, Present()).app())) as client:
            self.assertEqual("ready", (await (await client.get("/health")).json())["state"])
            self.assertEqual({"text": "800 samples", "segments": [{"start": 0.0, "end": 0.05, "text": "800 samples"}], "duration": 0.05}, await (await client.post("/hear", data=bytes(1600))).json())
            async with client.ws_connect("/session") as socket:
                self.assertEqual("ready", (await socket.receive_json())["type"])
                await socket.send_json({"type": "say", "id": 7, "text": "Eins.", "lang": "de", "voice": "M1", "quick": True})
                head = await socket.receive_json()
                self.assertEqual(("audio", 7, 100), (head["type"], head["id"], head["samples"]))
                self.assertEqual(200, len(await socket.receive_bytes()))
                await socket.send_json({"type": "say", "id": 8, "text": "Zwei.", "voice": "nobody"})
                await socket.send_json({"type": "hush"})
                await socket.send_json({"type": "say", "id": 9, "text": "Drei."})
                self.assertEqual(9, (await socket.receive_json())["id"], "what was not said yet is dropped")
                await socket.receive_bytes()
                await socket.send_bytes(sound(0.5, 0) + sound(1, 0.9))
                self.assertEqual("speech", (await socket.receive_json())["type"])
                await socket.send_json({"type": "finish"})
                self.assertEqual("Hallo.", (await socket.receive_json())["text"])
                self.assertEqual("finished", (await socket.receive_json())["type"])
        self.assertEqual(("Eins.", "M1", "de", 5), speech.said[0])

    async def test_only_the_expected_bytes_become_a_model(self):
        served = {"/good/a.bin": b"abc" * 1000, "/bad/b.bin": b"other"}

        async def serve(request: web.Request) -> web.Response:
            return web.Response(body=served[request.path])

        files = web.Application()
        files.add_routes([web.get("/{path:.*}", serve)])
        async with TestServer(files) as server:
            with tempfile.TemporaryDirectory() as root:
                def pin(name: str, path: str, body: bytes) -> dict:
                    return {name: {"base": str(server.make_url(f"/{name}")), "files": [{"path": path, "size": len(body), "sha256": hashlib.sha256(body).hexdigest()}]}}

                models = Models(root, {**pin("good", "a.bin", served["/good/a.bin"]), **pin("bad", "b.bin", b"right")})
                self.assertFalse(models.complete)
                models.fetch()
                await models.task
                self.assertIn("not the expected file", models.error)
                self.assertEqual((["a.bin"], []), (os.listdir(f"{root}/good"), os.listdir(f"{root}/bad")))
                served["/bad/b.bin"] = b"right"
                models.fetch()
                await models.task
                self.assertEqual((True, "", models.total), (models.complete, models.error, models.done))


class NumberTest(unittest.TestCase):
    def test_numbers_are_words(self):
        for lang, written, spoken in (
            ("de", "Um 14:30 Uhr sind es 21,5 °C und 80 %.", "Um vierzehn Uhr dreißig sind es einundzwanzig Komma fünf Grad und achtzig Prozent."),
            ("de", "Am 3. Mai 1987 kamen 1.250 Leute.", "Am dritten Mai neunzehnhundertsiebenundachtzig kamen eintausendzweihundertfünfzig Leute."),
            ("de", "Ruf 0170 an, -5 € gibt es nicht.", "Ruf null eins sieben null an, minus fünf Euro gibt es nicht."),
            ("en", "It took 2.5 hours, 100% of the time.", "It took two point five hours, one hundred percent of the time."),
            ("xx", "Version 3 of IPv6", "Version 3 of IPv6"),
        ):
            self.assertEqual(spoken, pronounce(written, lang))


if __name__ == "__main__":
    unittest.main()
