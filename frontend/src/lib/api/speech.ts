import { createQuery } from "@tanstack/svelte-query";
import { fromStore } from "svelte/store";
import { api } from "./client";
import { authStore } from "#lib/stores/auth.ts";

/** Hearing and speaking for the whole fleet (`/admin/speech`, docs/speech.md). */
export interface Speech {
  /** `missing`: its models were never downloaded. */
  state: "off" | "unreachable" | "missing" | "downloading" | "ready";
  bytes: number;
  done: number;
  error: string | null;
  voices: string[];
}
export interface SpeechSetting extends Speech {
  enabled: boolean;
}
export const speechKey = ["speech"] as const;
const settingKey = ["speech", "setting"] as const;
function checked(value: SpeechSetting): SpeechSetting {
  if (typeof value?.enabled !== "boolean") throw new Error("The server did not confirm the setting for speech.");
  return value;
}
export const readSpeech = async () => checked(await api.get<SpeechSetting>("/admin/speech"));
export const writeSpeech = async (enabled: boolean) => checked(await api.put<SpeechSetting>("/admin/speech", { enabled }));
export const prepareSpeech = async () => checked(await api.post<SpeechSetting>("/admin/speech/prepare"));

export const speechSettingKey = settingKey;
export function speechQuery() {
  const auth = fromStore(authStore);
  return createQuery(() => ({ queryKey: settingKey, queryFn: readSpeech, enabled: auth.current.can("settings.read"), retry: false }));
}
/** For whoever writes to agents: whether the microphone works. */
export function speechStatusQuery() {
  const auth = fromStore(authStore);
  return createQuery(() => ({
    queryKey: ["speech", "status"], queryFn: () => api.get<{ state: Speech["state"] }>("/admin/speech/status"),
    enabled: auth.current.can("agent_portal.read"), retry: false, staleTime: 60_000,
  }));
}
/** What keeps speech from working although it is switched on; null when nothing does. */
export function speechMissing(speech: SpeechSetting): string | null {
  if (!speech.enabled) return null;
  if (speech.state === "missing") return speech.error ? `The download failed: ${speech.error}` : "Not set up yet: the speech models are not downloaded.";
  if (speech.state === "downloading") return "The speech models are being downloaded.";
  if (speech.state === "unreachable") return "The voice service does not answer right now.";
  return null;
}
