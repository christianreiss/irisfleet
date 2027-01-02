<script lang="ts">
  /** The first use of speech: what it needs, the download and how far it is. */
  import { Button } from "#lib/components/ui/button/index.ts";
  import * as Dialog from "#lib/components/ui/dialog/index.ts";
  import type { Speech } from "#lib/api/speech.ts";
  import { formatBytes } from "#lib/utils/format.ts";

  type Props = {
    open: boolean;
    speech: Speech | undefined;
    /** Changes with every answer of the server, also a failed one. */
    answered: unknown;
    refetch: () => void;
    download: () => Promise<unknown>;
  };
  let { open = $bindable(false), speech, answered, refetch, download }: Props = $props();

  const MODELS = [
    { name: "Parakeet TDT 0.6B v3", by: "NVIDIA", licence: "CC BY 4.0", url: "https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3" },
    { name: "Supertonic 3", by: "Supertone", licence: "OpenRAIL-M", url: "https://huggingface.co/Supertone/supertonic-3" },
  ];
  // A download sends no events: while somebody watches its bar, the dialog asks again two seconds after each answer.
  $effect(() => {
    void answered;
    if (!open || speech?.state !== "downloading") return;
    const timer = setTimeout(refetch, 2000);
    return () => clearTimeout(timer);
  });
  let busy = $state(false);
  let problem = $state("");
  async function start() {
    busy = true;
    problem = "";
    try {
      await download();
    } catch (cause) {
      problem = `Not started: ${cause instanceof Error ? cause.message : "the server refused"}`;
    }
    busy = false;
  }
</script>

<Dialog.Root bind:open>
  <Dialog.Content size="sm">
    <Dialog.Header>
      <Dialog.Title>Set up speech</Dialog.Title>
      <Dialog.Description>Speech runs on your own server. It needs 1.1 GB of models once.</Dialog.Description>
    </Dialog.Header>
    <ul class="space-y-1 text-body-sm">
      {#each MODELS as model (model.name)}<li><a class="link" href={model.url} target="_blank" rel="noopener noreferrer">{model.name}</a>, {model.by}, {model.licence}</li>{/each}
      <li>Silero VAD, MIT</li>
    </ul>
    {#if speech?.state === "downloading"}
      <div class="space-y-1">
        <progress class="h-2 w-full" max={speech.bytes || 1} value={speech.done} aria-label="Download progress"></progress>
        <p class="text-body-sm text-muted-foreground">{formatBytes(speech.done)} of {formatBytes(speech.bytes)}. You can close this.</p>
      </div>
    {:else if speech?.state === "ready"}
      <p class="text-body" role="status">Speech is ready.</p>
    {:else if speech?.state === "unreachable"}
      <p class="text-body-sm text-destructive" role="alert">The voice service does not answer.</p>
    {:else if speech?.state === "off"}
      <p class="text-body-sm text-muted-foreground">Speech is switched off.</p>
    {/if}
    {#if speech?.state === "missing" && speech.error}<p class="text-body-sm text-destructive" role="alert">{speech.error}</p>{/if}
    {#if problem}<p class="text-body-sm text-destructive" role="alert">{problem}</p>{/if}
    <Dialog.Footer>
      <Button variant="outline" onclick={() => (open = false)}>Close</Button>
      {#if speech?.state === "missing"}<Button disabled={busy} onclick={start}>{speech.error ? "Try again" : "Download"}</Button>{/if}
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>
