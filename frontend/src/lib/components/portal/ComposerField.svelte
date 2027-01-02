<script lang="ts">
  /**
   * The one writing field of every conversation: rounded, grows with its text, files at the left, send at the
   * right. `context` stands over the text (the message being answered), `tools` in a row of their own under it
   * (who should answer), `note` below the field, where the keys that send show while somebody writes. It only
   * draws and reports; the conversation around it decides what may be sent.
   */
  import type { Snippet } from "svelte";
  import { MediaQuery } from "svelte/reactivity";
  import ArrowUpIcon from "@lucide/svelte/icons/arrow-up";
  import LoaderCircleIcon from "@lucide/svelte/icons/loader-circle";
  import MicIcon from "@lucide/svelte/icons/mic";
  import SquareIcon from "@lucide/svelte/icons/square";
  import type { Dictation } from "#lib/components/speech/dictation.svelte.ts";
  import SpeechSetup from "#lib/components/speech/SpeechSetup.svelte";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { isSendKey } from "#lib/utils/send-key.ts";

  type Props = {
    id: string;
    /** Accessible names of the text field and, when it needs one, of the form. */
    label: string;
    formLabel?: string;
    value: string;
    oninput: (text: string) => void;
    onsend: () => void;
    canSend: boolean;
    /** While something runs that can be stopped, Stop stands where Send was; typing goes on. */
    onstop?: () => void;
    busy?: boolean;
    /** "Send" is the arrow; any other word ("Continue", "Retry send") is written out. */
    sendLabel?: string;
    placeholder?: string;
    describedBy?: string;
    maxlength?: number;
    /** Only Ctrl/⌘+Enter sends (an announcement), Enter is a new line. */
    modifierOnly?: boolean;
    /** The text stays readable but cannot change (a send waits for its retry). */
    readonly?: boolean;
    disabled?: boolean;
    input?: HTMLTextAreaElement | null;
    attachments?: Snippet;
    context?: Snippet;
    tools?: Snippet;
    note?: Snippet;
    noteId?: string;
    /** After the note: what became of the last send. */
    below?: Snippet;
    /** Hide the keys, while nothing can be sent. */
    quiet?: boolean;
    /** Stands where Send is while there is nothing to send (a conversation by voice). */
    idle?: Snippet;
    /** Puts a microphone into the field. While it listens the field is not typed in, and nothing is sent. */
    dictation?: Dictation;
  };
  let {
    id, label, formLabel, value, oninput, onsend, canSend: sendable, busy = false, sendLabel = "Send", placeholder, describedBy, maxlength,
    modifierOnly = false, readonly: locked = false, disabled = false, input = $bindable(null), attachments, context, tools, note, noteId, below, quiet = false, onstop, idle, dictation,
  }: Props = $props();

  const readonly = $derived(locked || Boolean(dictation?.on));
  const canSend = $derived(sendable && !dictation?.on);
  /** Text that may still change, underlined where it stands. */
  const provisional = $derived(dictation?.provisional);
  const mic = $derived(Boolean(dictation?.offered || dictation?.on));
  const coarse = new MediaQuery("(pointer: coarse)");
  let marks = $state<HTMLElement>();
  // A field that has grown to its limit scrolls; the underline goes with it.
  $effect(() => {
    void value;
    if (marks && input) marks.scrollTop = input.scrollTop = provisional && provisional.to >= value.length ? input.scrollHeight : input.scrollTop;
  });
  const arrow = $derived(busy || sendLabel === "Send");
  function onkeydown(event: KeyboardEvent) {
    const send = modifierOnly ? event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.isComposing : isSendKey(event, coarse.current);
    if (!send) return;
    event.preventDefault();
    if (canSend) onsend();
  }
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -- Enter and Escape end dictation from anywhere in the field -->
<form class="composer-field group/composer" aria-label={formLabel} onkeydowncapture={(event) => dictation?.keys(event)} onsubmit={(event) => { event.preventDefault(); if (canSend) onsend(); }}>
  <div class={cn("chat-field grid items-end gap-1", tools ? "stacked" : attachments ? (mic ? "grid-cols-[auto_minmax(0,1fr)_auto_auto]" : "grid-cols-[auto_minmax(0,1fr)_auto]") : mic ? "grid-cols-[minmax(0,1fr)_auto_auto] pl-3" : "grid-cols-[minmax(0,1fr)_auto] pl-3")}>
    {#if context}<div class="order-first col-span-full">{@render context()}</div>{/if}
    {#if !tools}{@render attachments?.()}{/if}
    <label class="sr-only" for={id}>{label}</label>
    <!-- No box of its own unless something is underlined: the text field keeps its place in the grid. -->
    <div class={provisional ? cn("relative min-w-0", tools && "col-span-full") : "contents"}>
    {#if provisional}
      <div bind:this={marks} class={cn("pointer-events-none absolute inset-0 overflow-hidden whitespace-pre-wrap break-words px-1.5 py-1.5 text-body-lg leading-6 text-transparent pointer-coarse:py-2.5", tools && "px-3")} aria-hidden="true">{value.slice(0, provisional.from)}<mark class="bg-transparent text-transparent underline decoration-primary decoration-dotted decoration-2 underline-offset-4" data-testid="provisional">{value.slice(provisional.from, provisional.to)}</mark>{value.slice(provisional.to)}</div>
    {/if}
    <!-- slop-ok: chat composer; grows with its content and sends on a key, unlike the form Textarea --><textarea
      bind:this={input}
      {id}
      {value}
      {maxlength}
      {readonly}
      {disabled}
      {placeholder}
      rows="1"
      oninput={(event) => oninput(event.currentTarget.value)}
      {onkeydown}
      aria-keyshortcuts={modifierOnly ? "Control+Enter Meta+Enter" : "Enter Control+Enter Meta+Enter"}
      aria-describedby={describedBy}
      class={cn("chat-input block max-h-48 min-h-9 w-full resize-none bg-transparent px-1.5 py-1.5 text-body-lg leading-6 outline-hidden [field-sizing:content] placeholder:text-muted-foreground pointer-coarse:py-2.5", tools && "col-span-full px-3")}
    ></textarea>
    </div>
    {#if tools}<div class="flex min-w-0 flex-wrap items-center gap-1">{@render attachments?.()}{@render tools()}{@render microphone()}</div>{:else}{@render microphone()}{/if}
    {#if onstop}
      <Button type="button" size="icon" class="rounded-full pointer-coarse:min-h-11 pointer-coarse:min-w-11" aria-label="Stop" title="Stop" onclick={onstop}><SquareIcon class="h-3.5 w-3.5 fill-current" aria-hidden="true" /></Button>
    {:else if idle}
      {@render idle()}
    {:else}
      <Button type="submit" size={arrow ? "icon" : "default"} class="rounded-full pointer-coarse:min-h-11 pointer-coarse:min-w-11" aria-label={busy ? "Sending…" : arrow ? sendLabel : undefined} title={arrow && !busy ? sendLabel : undefined} disabled={busy || !canSend}>
        {#if busy}<LoaderCircleIcon class="h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />{:else if arrow}<ArrowUpIcon class="h-4 w-4" aria-hidden="true" />{:else}{sendLabel}{/if}
      </Button>
    {/if}
  </div>
  <p id={noteId} class="min-h-5 px-3 pt-1 text-caption font-normal text-muted-foreground">{@render note?.()}{#if !quiet && !coarse.current}<span class={modifierOnly ? "" : "opacity-0 transition-opacity duration-operator group-focus-within/composer:opacity-100"}>{modifierOnly ? " Ctrl/⌘+Enter sends." : `${note ? " · " : ""}Enter sends · Shift+Enter adds a line`}</span>{/if}</p>
  {#if dictation && mic}<p class={["px-3 text-body-sm text-muted-foreground", !dictation.on && "sr-only"]} role="status">{dictation.words}</p>{/if}
  {@render below?.()}
</form>
{#if dictation?.settingUp}<SpeechSetup bind:open={dictation.settingUp} />{/if}

{#snippet microphone()}
  {#if dictation && mic}
    {@const name = dictation.on ? "Stop dictation" : "Dictate"}
    <Button type="button" variant="ghost" size="icon" class={cn("shrink-0 rounded-full pointer-coarse:h-11 pointer-coarse:w-11", dictation.on && "bg-accent text-accent-foreground")} aria-label={name} title={name} aria-pressed={dictation.on} disabled={disabled || (locked && !dictation.on) || dictation.finishing} onclick={() => dictation.toggle()}><MicIcon class="h-4 w-4" aria-hidden="true" /></Button>
  {/if}
{/snippet}

<style>
  .composer-field { container-type: inline-size; }
  .stacked { grid-template-columns: minmax(0, 1fr) auto; }
  /* With large text on a phone the text gets a row of its own above the buttons instead of a sliver between them. */
  @container (max-width: 16rem) {
    .chat-field:not(.stacked) textarea { order: -1; grid-column: 1 / -1; }
    .chat-field:not(.stacked) > :global(button[type="submit"]) { grid-column: -2; }
  }
</style>
