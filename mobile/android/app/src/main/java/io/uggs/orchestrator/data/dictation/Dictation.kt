package io.uggs.orchestrator.data.dictation

import io.uggs.orchestrator.core.network.AppError
import kotlinx.serialization.Serializable

object DictationConfig {
    /** Longest dictation. The server takes 15 minutes, a message needs less. */
    const val MAX_MS = 300_000
}

/** The answer of `POST /speech/transcriptions`. */
@Serializable
data class Transcription(val text: String = "")

/** Why a recording was not turned into text. */
enum class DictationFailure {
    /** The server has no speech models yet, or speech is switched off there. */
    NotSetUp,
    /** The server's speech service does not answer. */
    Unreachable,
    Busy,
    /** The phone did not reach the server. */
    Offline,
    Failed;

    companion object {
        fun of(error: AppError): DictationFailure = when {
            error == AppError.Offline || error == AppError.Timeout || error == AppError.Tls -> Offline
            error.errorCode == "voice_missing" || error.errorCode == "voice_off" -> NotSetUp
            error.errorCode == "voice_unreachable" || error.errorCode == "sandbox_unreachable" -> Unreachable
            error.errorCode == "speech_busy" || error is AppError.RateLimited -> Busy
            else -> Failed
        }
    }
}

/** Appends dictated [text] to a draft, separated by one space. */
fun appendDictation(draft: String, text: String): String {
    val spoken = text.trim()
    if (spoken.isEmpty()) return draft
    return if (draft.isBlank()) spoken else draft.trimEnd() + " " + spoken
}
