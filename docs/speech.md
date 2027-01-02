# Speech

Iris hears and speaks itself. The Compose service `chat-voice` turns speech into text (NVIDIA
Parakeet v3) and text into speech (Supertonic 3), on the processor of the server. Everything in
Iris that hears or speaks uses it; no sound goes to anybody else, and **none is kept**.

| Who | What for | Way in |
| --- | --- | --- |
| Console, messages to agents and rooms | dictation | WebSocket `GET /admin/speech/dictate` |
| Android app, messages to agents and rooms | dictation | `POST /companion/v1/speech/transcriptions` |
| [Iris Chat](chat.md#speaking), console and app | talking, dictation, reading out, recordings as files | `GET …/chat/voice/session`, file upload |
| [Calls of agents](calls.md) | hearing and speaking | `GET /companion/v1/calls/{id}/audio` |
| [Files for agents](agent-chat.md#files-and-media) | the words of a recording or a film | `media-worker` |
| Programs with an API key | both | `/v1/audio/…` ([below](#for-programs)) |

## Setting it up

**The models are not part of Iris.** They are downloaded once (1.1 GB), after a click on **Set up
speech** in the setup, under **Settings → Agents → Speech**, or at the first press of a microphone.
Each file is pinned and checked by hash:

- Parakeet TDT 0.6B v3 by NVIDIA (CC BY 4.0), 25 European languages
- Supertonic 3 by Supertone (OpenRAIL-M, with rules for its use, for example no imitation of real people)
- Silero VAD (MIT)

They live in the volume `chat_voice_models`, take up to 3 GB of memory while they are used (limit 4 GB) and
leave it after 15 minutes without a word. The next one then waits a few seconds longer.

The switch `chat_voice_enabled` (on by default, `PUT /admin/speech`) is the one for all of this. Off, it ends
running talks, calls and dictation; files with sound reach agents without their words. It does not depend on
Iris Chat being on.

`state` is the same everywhere: `off`, `unreachable` (the container does not answer), `missing` (models not
downloaded; `error` says why a download failed), `downloading` (`done` of `bytes`) or `ready`.

## Who goes first

A conversation goes before everything else. Recordings and texts are worked on in pieces and give way after each,
and two of them take turns. Eight recordings and eight texts are taken at a time; one more is answered with 503 `speech_busy`.

On eight cores a recording takes about a twentieth of its length. It may last 15 minutes.

## Dictation

In the console it is the microphone in the writing field (`ComposerField` with a `Dictation`,
`frontend/src/lib/components/speech/`). The words appear at the cursor while somebody speaks, underlined while they may
still change. Nothing is sent by itself. It needs `agent_portal.read`; before the models are there, only whoever has
`settings.manage` sees the microphone, and pressing it offers the download.

The app records first and sends the recording when the user stops ([android-companion.md](android-companion.md#dictation)).

### The socket

`GET /admin/speech/dictate` speaks the language of Iris Chat's socket ([chat.md](chat.md), "The socket") and knows only
its dictation: `{type: 'start', mode: 'dictate'}`, then the microphone as binary messages (16-bit little-endian
samples, one channel, 16 kHz), then `{type: 'finish'}`. The server sends `ready`, `heard {text, final}`, `finished` and `error`.
It needs the same origin and a live session, closes with 4001 (signed out) or 4003 (`voice_missing`, `voice_unreachable`, `voice_off`),
and a user has at most three sockets at a time.

## For programs

Two routes of OpenAI's API, with the keys of the OpenAI API (`sk-cdx-…`, **API keys → New key**). Any OpenAI SDK works with the
base address `https://<server>/v1`.

```bash
curl https://iris.example.org/v1/audio/transcriptions -H "Authorization: Bearer $KEY" -F file=@memo.m4a -F model=whisper-1
curl https://iris.example.org/v1/audio/speech -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"model":"tts-1","voice":"F2","input":"Das Backup ist durch."}' -o answer.mp3
```

`POST /v1/audio/transcriptions` takes a form: `file` (up to 25 MB and 15 minutes; OGG, MP3, M4A, WAV, FLAC, WebM and what else
FFmpeg reads) and `response_format` (`json`, `text`, `verbose_json`, `srt`, `vtt`). `verbose_json`, `srt` and `vtt` carry a start and an
end for each sentence. The language is recognized.

`POST /v1/audio/speech` takes JSON: `input` (up to 4096 characters), `voice`, `response_format` (`mp3` by default, `opus`,
`aac`, `flac`, `wav`, `pcm` with 24 kHz) and `speed` (0.67 to 1.43 in effect). The sound is sent while it is made. The voices are
`F1`–`F5` and `M1`–`M5`; each of OpenAI's names (`alloy`, `nova`, …) always means the same one of them.

- `model` may be anything: there is one.
- Refused with 400: `stream: true` for a transcription and times for single words.
- Taken and without effect, named in the header `x-gateway-ignored`: `language`, `prompt`, `temperature`, `instructions`, a `speed`
  out of range.
- Errors: 400 `voice_missing` or `voice_off` (not 409 and 503, which SDKs would repeat), `speech_file_unreadable`,
  `speech_file_long`; 413 `file_too_large`; 503 `speech_busy`, `voice_unreachable`.
- No engine answers here, so the routes work while Codex is switched off, and cost no subscription or quota. The API's own switch and the
  key's limits apply.
- When the OpenAI API (or the key) is set to **the provider's API key**, the request goes to OpenAI unchanged instead. Neither side
  steps in for the other.
- `/grok/v1` and `/kimi/v1` do not have them.

## Code

| Part | Where |
| --- | --- |
| The service: models, recognition, voices, encoding | `chat-voice/` |
| Its one client | `api/src/services/speech/service.ts` |
| One microphone, one loudspeaker | `api/src/services/speech/line.ts`, `dictation.ts`, `spoken.ts`; `services/chat/talk.ts`, `services/calls/call.ts` |
| Routes | `routes/admin/speech/`, `routes/companion/speech.ts`, `routes/v1/audio.ts`, `routes/voice-socket.ts` |
| Console | `frontend/src/lib/components/speech/`, `frontend/src/lib/api/speech.ts` |

`chat-voice` listens only on a Unix socket that `api` and `media-worker` mount. It gets raw sound and text, never a
file, and holds no credential; its network is there for the one download. Files are opened by `chat-sandbox`
or, for agents, by `media-worker`.

| Route of the service | Does |
| --- | --- |
| `GET /health`, `POST /prepare` | State; starts the download |
| `POST /hear` | 16-bit sound at 16 kHz → `{text, segments: [{start, end, text}], duration}` |
| `POST /say` `{pieces, voice, lang, speed, format}` | The sentences as one sound file, streamed |
| `GET /session` | WebSocket for a microphone and a loudspeaker |

Its tests are `chat-voice/selftest.py`, without models.
