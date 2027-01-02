package io.uggs.orchestrator.data.dictation

import io.uggs.orchestrator.core.network.ApiClient
import io.uggs.orchestrator.core.network.Endpoints
import io.uggs.orchestrator.core.time.FakeClock
import kotlinx.coroutines.runBlocking
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.File
import java.nio.file.Files

/** A recording goes to the paired server, and waits as a clip when it does not get there. */
class DictationRepositoryTest {
    private val server = MockWebServer()
    private val clock = FakeClock()
    private lateinit var dir: File
    private var speech: String? = "ready"

    @Before fun start() { dir = Files.createTempDirectory("clips").toFile(); server.start() }
    @After fun stop() { server.shutdown(); dir.deleteRecursively() }

    private fun repository(): DictationRepository {
        val api = ApiClient(server.url("").toString().trimEnd('/'), "device-token", OkHttpClient())
        return DictationRepository(DictationClips(File(dir, "clips"), clock), { speech }) { file, mime -> api.upload(Endpoints.TRANSCRIPTIONS, file, mime, Transcription.serializer()) }
    }
    private fun recording(name: String = "rec.m4a") = File(dir, name).apply { writeBytes(ByteArray(32) { it.toByte() }) }
    private fun answer(status: Int, body: String) = server.enqueue(MockResponse().setResponseCode(status).setHeader("Content-Type", "application/json").setBody(body))
    private fun heard(text: String) = answer(200, """{"status":"ok","data":{"text":"$text"},"text":"$text"}""")
    private fun refused(status: Int, code: String) = answer(status, """{"status":"error","code":"$code","message":"$code"}""")

    @Test fun theRecordingIsTheBodyAndTheDeviceSignsIn() = runBlocking {
        heard(" Hallo ")
        val source = recording()
        assertEquals(DictationResult.Text("Hallo"), repository().transcribe(source))
        val request = server.takeRequest()
        assertEquals("POST /companion/v1/speech/transcriptions", "${request.method} ${request.path}")
        assertEquals("Bearer device-token", request.getHeader("Authorization"))
        assertEquals("audio/mp4", request.getHeader("Content-Type"))
        assertArrayEquals(ByteArray(32) { it.toByte() }, request.body.readByteArray())
        assertFalse(source.exists())
        assertTrue(repository().pendingClips().isEmpty())
    }

    @Test fun nothingSaidAndNothingReadableLeaveNoClip() = runBlocking {
        val repo = repository()
        heard("  ")
        assertEquals(DictationResult.NoSpeech, repo.transcribe(recording()))
        refused(400, "speech_file_unreadable")
        assertEquals(DictationResult.NoSpeech, repo.transcribe(recording()))
        assertTrue(repo.pendingClips().isEmpty())
    }

    @Test fun aFailedTranscriptionKeepsTheClipForRetry() = runBlocking {
        val repo = repository()
        refused(503, "speech_busy")
        val kept = repo.transcribe(recording()) as DictationResult.Kept
        assertEquals(DictationFailure.Busy, kept.clip.failure)
        assertTrue(kept.clip.file.exists())
        assertEquals(listOf(kept.clip.key), repo.pendingClips().map { it.key })
        heard("Hallo")
        assertEquals(DictationResult.Text("Hallo"), repo.retry(repo.pendingClips().single()))
        assertTrue(repo.pendingClips().isEmpty())
    }

    @Test fun withoutTheServerTheClipWaitsUntilItIsDiscarded() = runBlocking {
        val repo = repository()
        server.shutdown()
        val kept = repo.transcribe(recording()) as DictationResult.Kept
        assertEquals(DictationFailure.Offline, kept.clip.failure)
        repo.discard(kept.clip)
        assertTrue(repo.pendingClips().isEmpty())
    }

    @Test fun theStateFollowsTheServerAndCanBeAskedFor() = runBlocking {
        val repo = repository()
        assertEquals(DictationAvailability.Unknown, repo.availability.value)
        repo.configure("missing")
        assertEquals(DictationAvailability.NotSetUp, repo.availability.value)
        assertEquals(DictationAvailability.Available, repo.check())
        speech = "unreachable"
        assertEquals(DictationAvailability.Unreachable, repo.check())
        assertEquals(DictationAvailability.Unreachable, repo.availability.value)
    }

    @Test fun clipsSurviveARestartAndExpireAfterADay() {
        val clips = DictationClips(File(dir, "clips"), clock)
        val first = clips.keep(recording("a.m4a"))
        clock.advance(60_000)
        val second = clips.keep(recording("b.m4a"))
        File(dir, "clips/notes.m4a").writeText("not a clip")
        val restarted = DictationClips(File(dir, "clips"), clock)
        assertEquals("oldest first, keys from the file names", listOf(first.key, second.key), restarted.pending().map { it.key })
        clock.advance(DictationClips.MAX_AGE_MS - 30_000)
        assertEquals(listOf(second.key), restarted.pending().map { it.key })
        assertFalse(first.file.exists())
        clock.advance(60_000)
        assertTrue(restarted.pending().isEmpty())
        assertFalse(second.file.exists())
    }
}
