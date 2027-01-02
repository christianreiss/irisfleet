"""Local, restartable media preparation for existing agent-chat attachments."""
import http.client
import json
import math
import os
from pathlib import Path
import socket
import subprocess
import sys
import time

ROOT = Path(os.environ.get('DATA_ROOT', '/app/storage')) / 'agent-chat'
VOICE = os.environ.get('VOICE_SOCKET', '/run/voice/voice.sock')
# A recording of 15 minutes takes about two, and others may be before it.
HEAR_SECONDS = 600
ATTEMPTS = 3
INPUT_FLAGS = ['-protocol_whitelist', 'file,pipe', '-format_whitelist', 'mp3,wav,ogg,flac,aac,mov,matroska,webm,avi,mpeg,mpegts,asf,aiff,amr']

def publish(directory, value):
    tmp = directory / 'processing.tmp'
    tmp.write_text(json.dumps(value, ensure_ascii=False))
    tmp.replace(directory / 'processing.json')

def run(args, timeout=90):
    return subprocess.run(args, check=True, capture_output=True, timeout=timeout)

def process(directory, last=False):
    request = json.loads((directory / 'request.json').read_text())
    source = directory / 'original'
    publish(directory, {'state': 'processing', 'updated_at': time.time()})
    probe = json.loads(run(['ffprobe', '-v', 'error', '-show_format', '-show_streams', '-of', 'json', *INPUT_FLAGS, str(source)]).stdout)
    duration = float(probe.get('format', {}).get('duration', 0))
    if not math.isfinite(duration) or duration <= 0 or duration > min(900, request.get('max_seconds', 900)):
        raise ValueError('Media duration must be between 0 and 900 seconds')
    frames = []
    if request['mime_type'].startswith('video/'):
        count = min(20, max(1, math.ceil(duration / 10)))
        for index in range(count):
            timestamp = duration * (index + .5) / count
            name = f'frame-{index:02}.jpg'
            run(['ffmpeg', '-v', 'error', '-nostdin', '-y', '-ss', str(timestamp), *INPUT_FLAGS, '-i', str(source), '-frames:v', '1', '-vf', 'scale=1280:720:force_original_aspect_ratio=decrease', str(directory / name)])
            frames.append({'variant': name, 'timestamp': timestamp})
    segments, missing = [], None
    if any(s.get('codec_type') == 'audio' for s in probe.get('streams', [])):
        try:
            # An older request says nothing about the switch.
            segments = hear(source, directory) if request.get('transcribe', True) else None
            missing = 'switched_off' if segments is None else None
        except NotSetUp:
            segments, missing = None, 'not_set_up'
        except OSError:
            # The service is being restarted or has enough to do. The file itself is fine, so in the end it goes without.
            if not last:
                raise
            segments, missing = None, 'failed'
    result = {'state': 'ready', 'duration': duration, 'frames': frames}
    if missing:
        result['transcript_missing'] = missing
    else:
        transcript = {'language': None, 'segments': segments, 'text': ' '.join(s['text'] for s in segments)}
        tmp = directory / 'transcript.tmp'
        tmp.write_text(json.dumps(transcript, ensure_ascii=False))
        tmp.replace(directory / 'transcript.json')
        result['transcript'] = 'transcript.json'
    publish(directory, {**result, 'updated_at': time.time()})

def hear(source, directory):
    """What is said, from chat-voice (docs/speech.md), as sentences with their times."""
    audio = directory / 'decoded.raw'
    try:
        run(['ffmpeg', '-v', 'error', '-nostdin', '-y', *INPUT_FLAGS, '-i', str(source), '-vn', '-ac', '1', '-ar', '16000', '-f', 's16le', str(audio)], timeout=180)
        service = Service('chat-voice', timeout=HEAR_SECONDS)
        try:
            with audio.open('rb') as sound:
                service.request('POST', '/hear', sound, {'content-length': str(audio.stat().st_size)})
                answer = service.getresponse()
                body = answer.read()
        except http.client.HTTPException as error:
            raise OSError('chat-voice broke off') from error
        finally:
            service.close()
        if answer.status == 409:
            raise NotSetUp
        if answer.status != 200:
            raise OSError(f'chat-voice answered {answer.status}')
        return json.loads(body)['segments']
    finally:
        audio.unlink(missing_ok=True)

class NotSetUp(Exception):
    """The speech models were never downloaded."""

class Service(http.client.HTTPConnection):
    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect(VOICE)

def loop():
    from job_events import JobEvents
    events = JobEvents(ROOT)
    retry_at = {}
    try:
        while True:
            timeout = max(0, min(retry_at.values()) - time.monotonic()) if retry_at else None
            jobs = events.wait(timeout)
            for directory, due in list(retry_at.items()):
                if due <= time.monotonic():
                    jobs.add(directory)
                    del retry_at[directory]
            for directory in jobs:
                if not (directory / 'request.json').is_file():
                    continue
                try:
                    state = json.loads((directory / 'processing.json').read_text())
                except (OSError, ValueError):
                    state = {}
                if state.get('state') in ('ready', 'failed'):
                    continue
                # Retries are finite and have their own real deadline.
                attempt_file = directory / 'attempts'
                try:
                    attempts = int(attempt_file.read_text())
                except (OSError, ValueError):
                    attempts = 0
                if attempts >= ATTEMPTS:
                    publish(directory, {'state': 'failed', 'error': 'Media preparation failed after three attempts; original is available.'})
                    continue
                try:
                    attempt_file.write_text(str(attempts + 1))
                    run([sys.executable, __file__, '--job', str(directory), *(['--last'] if attempts == ATTEMPTS - 1 else [])], timeout=1200)
                except (subprocess.SubprocessError, OSError):
                    if directory.exists():
                        publish(directory, {'state': 'failed' if attempts == ATTEMPTS - 1 else 'queued', 'error': 'Media preparation failed; original remains available.', 'attempts': attempts + 1})
                        if attempts < ATTEMPTS - 1:
                            # The second wait is long enough for chat-voice to be replaced by a deploy.
                            retry_at[directory] = time.monotonic() + (3, 40)[attempts]
    finally:
        events.close()

if __name__ == '__main__':
    if len(sys.argv) > 2 and sys.argv[1] == '--job':
        process(Path(sys.argv[2]), '--last' in sys.argv)
    else:
        loop()
