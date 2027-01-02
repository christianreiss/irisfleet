<script lang="ts">
  /** Setting speech up from anywhere but Iris Chat, for `settings.manage`. */
  import { useQueryClient } from "@tanstack/svelte-query";
  import { prepareSpeech, speechKey, speechQuery, speechSettingKey } from "#lib/api/speech.ts";
  import SpeechSetupDialog from "./SpeechSetupDialog.svelte";

  let { open = $bindable(false) }: { open: boolean } = $props();
  const qc = useQueryClient();
  const query = speechQuery();
  async function download() {
    qc.setQueryData(speechSettingKey, await prepareSpeech());
  }
  // The microphones of the page learn it when it is done.
  $effect(() => { if (query.data?.state === "ready") void qc.invalidateQueries({ queryKey: [...speechKey, "status"] }); });
</script>

<SpeechSetupDialog bind:open speech={query.data} answered={[query.dataUpdatedAt, query.errorUpdatedAt]} refetch={() => void query.refetch()} {download} />
