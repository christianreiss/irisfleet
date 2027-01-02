<script lang="ts">
  /** Setting speech up from Iris Chat, whose users need no right to settings. */
  import { createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { chatApi, chatKeys, type ChatStatus } from "#lib/api/chat.ts";
  import SpeechSetupDialog from "#lib/components/speech/SpeechSetupDialog.svelte";
  import { chatUi } from "./state.svelte.ts";

  const qc = useQueryClient();
  const status = createQuery(() => ({ queryKey: chatKeys.status, queryFn: chatApi.status, enabled: chatUi.voiceSetup, retry: false }));
  async function download() {
    const voice = await chatApi.prepareVoice();
    qc.setQueryData<ChatStatus>(chatKeys.status, (old) => old && { ...old, voice });
  }
</script>

<SpeechSetupDialog bind:open={chatUi.voiceSetup} speech={status.data?.voice} answered={[status.dataUpdatedAt, status.errorUpdatedAt]} refetch={() => void status.refetch()} {download} />
