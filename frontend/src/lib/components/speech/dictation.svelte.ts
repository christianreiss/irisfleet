/** Dictation into a writing field: what is heard goes to the cursor and may change until it is final. `ComposerField` draws it. */
import { tick, untrack } from "svelte";
import { fromStore } from "svelte/store";
import { toast } from "svelte-sonner";
import { page } from "$app/state";
import { speechStatusQuery } from "#lib/api/speech.ts";
import { appendHeard, dictated } from "#lib/chat/voice.ts";
import { finishVoice, startVoice, stopVoice, voice } from "#lib/components/chat/voice.svelte.ts";
import { authStore } from "#lib/stores/auth.ts";

export interface DictationTarget {
  /** Another key is another draft, and dictation does not follow there. */
  key: () => string;
  text: () => string;
  write: (text: string) => void;
  input: () => HTMLTextAreaElement | null;
  limit: () => number;
}
interface Access {
  socket: string;
  /** Whether the microphone shows at all. */
  offered: () => boolean;
  ready: () => boolean;
  /** Pressed before the models are there. */
  setUp: () => void;
}

let count = 0;
export class Dictation {
  provisional = $state<{ from: number; to: number } | null>(null);
  /** The dialog for the first use, where the field brings its own. */
  settingUp = $state(false);
  private readonly owner = `dictation-${++count}`;
  /** The draft around the cursor as it was, and what was heard for good. */
  private spot = { before: "", after: "", final: "" };
  private readonly target: DictationTarget;
  private readonly access: Access;
  constructor(target: DictationTarget, access: (dictation: Dictation) => Access) {
    this.target = target;
    this.access = access(this);
  }

  get on(): boolean { return voice.run?.mode === "dictate" && voice.run.owner === this.owner; }
  get finishing(): boolean { return this.on && voice.run!.finishing; }
  get offered(): boolean { return this.access.offered(); }
  get words(): string {
    if (!this.on) return "";
    return voice.run!.finishing ? "Writing down the last words…" : voice.run!.phase === "connecting" ? "Starting the microphone…" : "Listening. Enter or Escape stops.";
  }

  toggle(): void {
    if (this.on) return finishVoice();
    if (!this.access.ready()) return this.access.setUp();
    const { target } = this, input = target.input(), text = target.text(), key = target.key();
    const from = input?.selectionStart ?? text.length;
    this.spot = { before: text.slice(0, from), after: text.slice(input?.selectionEnd ?? from), final: "" };
    startVoice({
      mode: "dictate", owner: this.owner, socket: this.access.socket, path: page.url.pathname, start: () => ({ type: "start", mode: "dictate" }),
      words: (heard, final) => {
        if (key !== target.key()) return;
        if (final) this.spot.final = appendHeard(this.spot.final, heard);
        const next = dictated(this.spot.before, this.spot.after, this.spot.final, final ? "" : heard.trim());
        target.write(next.text.slice(0, target.limit()));
        this.provisional = !final && next.to > next.from ? { from: next.from, to: next.to } : null;
        void tick().then(() => target.input()?.setSelectionRange(next.to, next.to));
      },
      ended: (problem) => { if (problem) toast.error(problem); },
    });
    input?.focus();
  }
  stop(): void {
    if (this.on) stopVoice();
  }
  /** Before the field hears them: the stroke that ends dictation must not also send. */
  keys(event: KeyboardEvent): void {
    if (!this.on || !(event.key === "Escape" || (event.key === "Enter" && event.target === this.target.input()))) return;
    event.preventDefault();
    event.stopPropagation();
    finishVoice();
  }
}

/** Call while the component is set up; dictation ends with it. */
export function createDictation(target: DictationTarget, access: (dictation: Dictation) => Access): Dictation {
  const dictation = new Dictation(target, access);
  $effect(() => { if (!dictation.on) dictation.provisional = null; });
  $effect.pre(() => { void target.key(); return () => untrack(() => dictation.stop()); });
  return dictation;
}
/** For messages to agents. Before the models are there, only who can download them sees a microphone. */
export function createAgentDictation(target: DictationTarget): Dictation {
  const status = speechStatusQuery(), auth = fromStore(authStore);
  const state = () => status.data?.state;
  return createDictation(target, (dictation) => ({
    socket: "/admin/speech/dictate",
    offered: () => state() === "ready" || ((state() === "missing" || state() === "downloading") && auth.current.can("settings.manage")),
    ready: () => state() === "ready",
    setUp: () => { dictation.settingUp = true; },
  }));
}
