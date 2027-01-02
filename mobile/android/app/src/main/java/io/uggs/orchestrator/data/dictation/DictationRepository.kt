package io.uggs.orchestrator.data.dictation

import io.uggs.orchestrator.core.network.ApiResult
import io.uggs.orchestrator.core.time.Clock
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import java.io.File
import java.util.UUID

/** What the paired server says about its speech service (`/me.speech.state`, docs/speech.md). */
enum class DictationAvailability {
    /** `/me` was not read yet. */
    Unknown,
    /** Switched off, or a server from before speech: the mic is hidden. */
    Off,
    /** The server's speech models are not downloaded (yet). */
    NotSetUp,
    /** The server's speech service does not answer. */
    Unreachable,
    Available;

    companion object {
        fun of(state: String?): DictationAvailability = when (state) {
            "ready" -> Available
            "missing", "downloading" -> NotSetUp
            "unreachable" -> Unreachable
            else -> Off
        }
    }
}

/** A recording that was not transcribed yet. [key] names it; [failure] is why the last attempt failed. */
data class DictationClip(val file: File, val key: String, val recordedAt: Long, val failure: DictationFailure? = null)

/**
 * Clips kept for "Retry" in the app's cache directory: one file per clip, named `<key>.m4a`, so a clip
 * survives a restart. A clip is deleted only on success, on Discard, or after [MAX_AGE_MS].
 */
class DictationClips(private val dir: File, private val clock: Clock) {
    companion object {
        const val MAX_AGE_MS = 24 * 60 * 60 * 1000L
        private const val SUFFIX = ".m4a"
        private val KEY = Regex("[0-9a-fA-F-]{36}")
    }

    /** Moves a fresh [recording] into the clip store under a new key. */
    fun keep(recording: File): DictationClip {
        dir.mkdirs()
        val key = UUID.randomUUID().toString()
        val target = File(dir, key + SUFFIX)
        if (!recording.renameTo(target)) { recording.copyTo(target, overwrite = true); recording.delete() }
        target.setLastModified(clock.now())
        return DictationClip(target, key, clock.now())
    }

    /** Clips waiting for Retry or Discard, oldest first; expired ones are deleted on the way. */
    fun pending(): List<DictationClip> {
        prune()
        return dir.listFiles { f -> f.isFile && f.name.endsWith(SUFFIX) && KEY.matches(f.name.removeSuffix(SUFFIX)) }.orEmpty()
            .map { DictationClip(it, it.name.removeSuffix(SUFFIX), it.lastModified()) }.sortedBy { it.recordedAt }
    }

    fun discard(clip: DictationClip) { clip.file.delete() }

    /** Deletes clips older than [MAX_AGE_MS]. */
    fun prune() {
        val cutoff = clock.now() - MAX_AGE_MS
        dir.listFiles { f -> f.isFile && f.name.endsWith(SUFFIX) }.orEmpty().filter { it.lastModified() < cutoff }.forEach { it.delete() }
    }
}

/** The outcome of one transcription. */
sealed interface DictationResult {
    data class Text(val text: String) : DictationResult
    /** Transcribed, but nothing was said: the clip is gone, there is nothing to retry. */
    data object NoSpeech : DictationResult
    /** Not transcribed: the clip is kept for Retry or Discard. */
    data class Kept(val clip: DictationClip) : DictationResult
}

/**
 * Dictation for the composer: the paired server turns a recording into text and keeps nothing, so a repeat is
 * harmless. A recording that did not get there waits as a clip and is never lost.
 */
class DictationRepository(
    private val clips: DictationClips,
    /** Reads `/me` again and returns its speech state; what was known before when the server cannot be reached. */
    private val refresh: suspend () -> String?,
    private val send: suspend (File, String) -> ApiResult<Transcription>,
) {
    private val state = MutableStateFlow(DictationAvailability.Unknown)
    val availability: StateFlow<DictationAvailability> = state.asStateFlow()

    /** The paired server's `/me.speech.state`. */
    fun configure(speech: String?) { state.value = DictationAvailability.of(speech) }

    /** Asks the server now. */
    suspend fun check(): DictationAvailability { configure(refresh()); return state.value }

    /** Clips waiting for Retry or Discard (expired ones pruned). */
    fun pendingClips(): List<DictationClip> = clips.pending()

    /** Transcribes a fresh recording; on failure the clip is kept. */
    suspend fun transcribe(recording: File, mime: String = MIME): DictationResult = retry(clips.keep(recording), mime)

    suspend fun retry(clip: DictationClip, mime: String = MIME): DictationResult = when (val answer = send(clip.file, mime)) {
        is ApiResult.Ok -> {
            clips.discard(clip)
            answer.value.text.trim().let { if (it.isEmpty()) DictationResult.NoSpeech else DictationResult.Text(it) }
        }
        is ApiResult.Err ->
            // A recording nobody can read stays unreadable.
            if (answer.error.errorCode == "speech_file_unreadable") { clips.discard(clip); DictationResult.NoSpeech }
            else DictationResult.Kept(clip.copy(failure = DictationFailure.of(answer.error)))
    }

    fun discard(clip: DictationClip) = clips.discard(clip)

    private companion object { const val MIME = "audio/mp4" }
}
