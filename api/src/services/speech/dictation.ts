/** A microphone whose words only become text: in Iris Chat, and in the console's messages to agents. */
import type { WebSocket } from 'ws';
import { discard, VoiceLine, type Browser, type Manner } from './line.js';
import { DEFAULT_VOICE } from './service.js';

/** Who dictates thinks between the words, and no answer waits for the end of the sentence. */
export const DICTATION: Manner = { voice: DEFAULT_VOICE, speed: 1.05, patience: 0.9 };

export class Dictation extends VoiceLine {
  constructor(private readonly source: { open(): Promise<WebSocket> }, browser: Browser) {
    super(browser, DICTATION);
  }
  async open(): Promise<void> {
    const service = await this.source.open();
    if (this.closed) return discard(service);
    this.connect(service);
  }
  protected override opened(): void {
    // Before the sound that waited for the models; the line tells its patience only after that.
    this.send({ type: 'listen', playing: false, patience: DICTATION.patience });
  }
  protected override words(): void {}
}
