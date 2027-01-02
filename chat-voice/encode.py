"""Turns spoken sentences into one sound file that can be sent while it is being made."""

import struct
from typing import Iterator

import av
import numpy as np

#: What the OpenAI API promises for `pcm`, and what its clients expect of the others.
RATE = 24_000
#: Name of the format: container, codec and media type. The first two have none.
FORMATS = {
    "pcm": (None, None, "audio/pcm"),
    "wav": (None, None, "audio/wav"),
    "mp3": ("mp3", "libmp3lame", "audio/mpeg"),
    "opus": ("ogg", "libopus", "audio/ogg"),
    "aac": ("adts", "aac", "audio/aac"),
    "flac": ("flac", "flac", "audio/flac"),
}


class _Pipe:
    """Takes what the container writes. Without `seek` the container never goes back to what was sent."""

    def __init__(self) -> None:
        self.data = bytearray()

    def write(self, data: bytes) -> int:
        self.data += data
        return len(data)

    def take(self) -> bytes:
        data = bytes(self.data)
        self.data.clear()
        return data


class Encoder:
    def __init__(self, name: str, rate: int):
        container, codec, self.media_type = FORMATS[name]
        self._rate = rate
        self._pipe = _Pipe()
        self._resampler = av.AudioResampler(format="s16", layout="mono", rate=48_000 if name == "opus" else RATE)
        self._container = self._stream = None
        if container:
            self._container = av.open(self._pipe, "w", format=container, options={"write_xing": "0"} if name == "mp3" else {})
            self._stream = self._container.add_stream(codec, rate=self._resampler.rate, layout="mono")
            if name != "flac":
                self._stream.codec_context.bit_rate = 64_000
        elif name == "wav":
            # Nobody knows the length yet; players take the largest one for "until the end".
            self._pipe.write(b"RIFF" + struct.pack("<I", 0xFFFFFFFF) + b"WAVEfmt " + struct.pack("<IHHIIHH", 16, 1, 1, RATE, RATE * 2, 2, 16)
                             + b"data" + struct.pack("<I", 0xFFFFFFFF))

    def _write(self, frames: Iterator) -> None:
        for frame in frames:
            if self._stream is None:
                self._pipe.write(frame.to_ndarray().astype("<i2").tobytes())
            else:
                self._container.mux(self._stream.encode(frame))

    def feed(self, samples: np.ndarray) -> bytes:
        if samples.size:
            frame = av.AudioFrame.from_ndarray(samples.astype(np.int16)[None], format="s16", layout="mono")
            frame.sample_rate = self._rate
            self._write(self._resampler.resample(frame))
        return self._pipe.take()

    def end(self) -> bytes:
        self._write(self._resampler.resample(None))
        if self._stream is not None:
            self._container.mux(self._stream.encode(None))
            self._container.close()
        return self._pipe.take()
