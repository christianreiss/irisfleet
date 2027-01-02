<script lang="ts">
  import { speechMissing, speechQuery, speechSettingKey, writeSpeech } from "#lib/api/speech.ts";
  import SpeechSetup from "#lib/components/speech/SpeechSetup.svelte";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import ConfirmedSwitchSetting from "./ConfirmedSwitchSetting.svelte";

  let settingUp = $state(false);
</script>

<ConfirmedSwitchSetting
  id="speech"
  label="Speech"
  description="Dictate to agents, talk in Iris Chat, take calls, and get words out of recordings."
  readPermission="settings.read"
  managePermission="settings.manage"
  queryKey={speechSettingKey}
  useQuery={speechQuery}
  write={writeSpeech}
>
  {#snippet extra(speech)}
    {@const missing = speechMissing(speech)}
    {#if missing}<p class="text-body-sm text-muted-foreground">{missing}</p>{/if}
    {#if (speech.state === "missing" || speech.state === "downloading") && $authStore.can("settings.manage")}
      <Button variant="outline" size="sm" class="mt-2 pointer-coarse:min-h-11" onclick={() => (settingUp = true)}>{speech.state === "downloading" ? "Show progress" : "Set up speech"}</Button>
    {/if}
  {/snippet}
  {#snippet info()}
    <p>Sound is understood and made on this server. It is never stored, and nothing is sent to anyone else.</p>
    <p>Programs reach it with an API key under <code class="font-mono text-caption">/v1/audio</code>. Off ends running dictation and talks; files with sound reach agents without a transcript.</p>
  {/snippet}
</ConfirmedSwitchSetting>
<SpeechSetup bind:open={settingUp} />
