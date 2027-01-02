/** `chat-voice` as the API sees it, on a socket in a directory of its own. */
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocketServer } from 'ws';

export interface FakeVoice {
  socket: string;
  state: string;
  /** Answers of `/hear` and `/say` other than 200. */
  status: number;
  transcript: { text: string; segments: Array<{ start: number; end: number; text: string }>; duration: number };
  heard: Buffer[];
  said: Array<Record<string, unknown>>;
  /** What the microphone's socket was told, and what it says back. */
  orders: Array<Record<string, unknown>>;
  tell(event: object): void;
  close(): Promise<void>;
}

export async function fakeVoice(): Promise<FakeVoice> {
  const root = await mkdtemp(join(tmpdir(), 'voice-'));
  const server = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on('data', (part: Buffer) => parts.push(part)).on('end', () => {
      const body = Buffer.concat(parts), json = (value: unknown) => res.setHeader('content-type', 'application/json').end(JSON.stringify(value));
      if (req.url === '/prepare') fake.state = 'downloading';
      if (req.url === '/hear' || req.url === '/say') {
        if (fake.status !== 200) return void res.writeHead(fake.status).end('refused');
        if (req.url === '/hear') return void (fake.heard.push(body), json(fake.transcript));
        fake.said.push(JSON.parse(body.toString()) as Record<string, unknown>);
        res.write('first ');
        return void setTimeout(() => res.end('second'), 5);
      }
      json({ state: fake.state, bytes: 10, done: 4, error: '', voices: ['F1', 'F2'] });
    });
  });
  const sockets = new WebSocketServer({ server, path: '/session' });
  sockets.on('connection', (socket) => {
    fake.tell = (event) => socket.send(JSON.stringify(event));
    fake.tell({ type: 'ready' });
    socket.on('message', (data: Buffer, binary) => {
      if (binary) return;
      const order = JSON.parse(data.toString()) as Record<string, unknown>;
      fake.orders.push(order);
      if (order.type === 'finish') fake.tell({ type: 'finished' });
    });
  });
  const fake: FakeVoice = {
    socket: join(root, 'voice.sock'), state: 'ready', status: 200, heard: [], said: [], orders: [], tell: () => {},
    transcript: { text: 'Guten Morgen. Wie geht es dir?', duration: 3.5, segments: [{ start: 0.08, end: 1.5, text: 'Guten Morgen.' }, { start: 1.5, end: 3661.25, text: 'Wie geht es dir?' }] },
    async close() {
      for (const client of sockets.clients) client.terminate();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await rm(root, { recursive: true, force: true });
    },
  };
  await new Promise<void>((resolve) => server.listen(fake.socket, resolve));
  return fake;
}
