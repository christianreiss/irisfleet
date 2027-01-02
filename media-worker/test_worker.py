import http.server
import json
from pathlib import Path
import socketserver
import tempfile
import threading
import unittest
from unittest import mock

import worker


class Voice(http.server.BaseHTTPRequestHandler):
    status, heard = 200, []

    def do_POST(self):
        self.heard.append(self.rfile.read(int(self.headers['content-length'])))
        body = json.dumps({'text': 'Ja.', 'segments': [{'start': 0.1, 'end': 0.9, 'text': 'Ja.'}]}).encode()
        self.send_response(self.status)
        self.send_header('content-length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def address_string(self):
        return 'socket'

    def log_message(self, *args):
        pass


class WorkerTest(unittest.TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.directory = Path(root.name) / 'job'
        self.directory.mkdir()
        (self.directory / 'original').write_bytes(b'sound')
        self.server = socketserver.ThreadingUnixStreamServer(str(Path(root.name) / 'voice.sock'), Voice)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        Voice.status = 200
        Voice.heard.clear()
        for patch in (mock.patch.object(worker, 'VOICE', self.server.server_address), mock.patch.object(worker, 'run', self.run_tool)):
            patch.start()
            self.addCleanup(patch.stop)

    def run_tool(self, args, timeout=90):
        if args[0] == 'ffprobe':
            return mock.Mock(stdout=json.dumps({'format': {'duration': '12'}, 'streams': [{'codec_type': 'audio'}]}))
        Path(args[-1]).write_bytes(b'raw!')

    def prepare(self, last=False, **request):
        (self.directory / 'request.json').write_text(json.dumps({'mime_type': 'video/mp4', **request}))
        worker.process(self.directory, last)
        return json.loads((self.directory / 'processing.json').read_text())

    def test_the_words_come_from_the_voice_service(self):
        result = self.prepare(transcribe=True)
        self.assertEqual(('ready', 'transcript.json', 2), (result['state'], result['transcript'], len(result['frames'])))
        self.assertEqual([b'raw!'], Voice.heard)
        self.assertEqual({'language': None, 'segments': [{'start': 0.1, 'end': 0.9, 'text': 'Ja.'}], 'text': 'Ja.'}, json.loads((self.directory / 'transcript.json').read_text()))
        self.assertFalse((self.directory / 'decoded.raw').exists())

    def test_without_words_the_file_is_ready_all_the_same(self):
        self.assertEqual('switched_off', self.prepare(transcribe=False)['transcript_missing'])
        Voice.status = 409
        result = self.prepare()
        self.assertEqual(('ready', 'not_set_up', 2), (result['state'], result['transcript_missing'], len(result['frames'])))
        self.assertFalse((self.directory / 'transcript.json').exists())

    def test_a_service_that_is_away_is_asked_again(self):
        Voice.status = 503
        for address in (worker.VOICE, '/nowhere/voice.sock'):
            with self.subTest(address), mock.patch.object(worker, 'VOICE', address):
                with self.assertRaises(OSError):
                    self.prepare()
                result = self.prepare(last=True)
                self.assertEqual(('ready', 'failed'), (result['state'], result['transcript_missing']))


if __name__ == '__main__':
    unittest.main()
