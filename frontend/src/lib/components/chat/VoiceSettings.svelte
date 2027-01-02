<script lang="ts">
  /** Voice and speed of spoken answers, kept in this browser. The switch is the fleet's and stands in its settings. */
  import { useQueryClient } from "@tanstack/svelte-query";
  import { resolve } from "$app/paths";
  import { page } from "$app/state";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { chatKeys, type ConversationDetail, type Voice } from "#lib/api/chat.ts";
  import { voiceLabel } from "#lib/chat/voice.ts";
  import { SPEEDS, saveVoicePrefs, voicePrefs } from "#lib/chat/voice-prefs.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { chatUi } from "./state.svelte.ts";
  import { startVoice, stopVoice, voice } from "./voice.svelte.ts";

  let { speech }: { speech: Voice } = $props();
  const qc = useQueryClient();
  const manage = $derived($authStore.can("settings.manage"));
  const usable = $derived(speech.state !== "off" && speech.state !== "unreachable");

  let prefs = $state(voicePrefs());
  function keep(change: Partial<typeof prefs>) {
    prefs = { ...prefs, ...change };
    saveVoicePrefs(prefs);
  }

  /** The sample is the last finished answer of the open conversation; without one there is nothing true to read. */
  const open = $derived(page.params.id);
  const sample = $derived(!open ? undefined : qc.getQueryData<ConversationDetail>(chatKeys.conversation(open))?.messages.findLast((m) => m.role === "assistant" && m.status === "complete" && m.parts.some((p) => p.type === "text"))?.id);
  const reading = $derived(voice.run?.mode === "read" && voice.run.message === sample);
  let problem = $state("");
  function tryIt() {
    if (reading) return stopVoice();
    if (speech.state !== "ready") { chatUi.voiceSetup = true; return; }
    const at = open!, of = sample!;
    problem = "";
    startVoice({
      mode: "read", path: page.url.pathname, message: of,
      start: () => ({ type: "start", mode: "read", conversation_id: at, message_id: of, ...voicePrefs() }),
      ended: (why) => (problem = why ?? ""),
    });
  }
</script>

{#if usable || manage}
  <section class="mt-6 space-y-2" aria-labelledby="chat-voice-title">
    <div class="flex items-center justify-between gap-3">
      <h3 id="chat-voice-title" class="text-h2">Voice</h3>
      {#if $authStore.can("settings.read")}<a class="link text-body-sm" href={resolve("settings#speech")}>Speech settings</a>{/if}
    </div>
    {#if usable}
      <div class="grid grid-cols-2 gap-2">
        <div class="space-y-1.5"><span class="text-body-sm text-muted-foreground" id="chat-voice-name">Voice</span>
          <SimpleSelect aria-labelledby="chat-voice-name" class="w-full" value={prefs.voice} options={speech.voices.map((id) => ({ value: id, label: voiceLabel(id) }))} onValueChange={(next: string) => keep({ voice: next })} />
        </div>
        <div class="space-y-1.5"><span class="text-body-sm text-muted-foreground" id="chat-voice-speed">Speed</span>
          <SimpleSelect aria-labelledby="chat-voice-speed" class="w-full" value={String(prefs.speed)} options={SPEEDS.map((n) => ({ value: String(n), label: `${n}×` }))} onValueChange={(next: string) => keep({ speed: Number(next) })} />
        </div>
      </div>
      {#if sample}<Button variant="outline" size="sm" class="pointer-coarse:min-h-11" onclick={tryIt}>{reading ? "Stop" : "Try on the last answer"}</Button>{/if}
      {#if problem}<p class="text-body-sm text-destructive" role="alert">{problem}</p>{/if}
    {:else}
      <p class="text-body-sm text-muted-foreground">{speech.state === "off" ? "Speech is switched off." : "The voice service does not answer."}</p>
    {/if}
  </section>
{/if}
