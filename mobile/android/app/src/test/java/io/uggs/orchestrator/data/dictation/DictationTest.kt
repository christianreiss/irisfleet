package io.uggs.orchestrator.data.dictation

import io.uggs.orchestrator.core.network.AppError
import org.junit.Assert.assertEquals
import org.junit.Test

class DictationTest {
    @Test fun dictationIsAppendedWithOneSpace() {
        assertEquals("Hallo", appendDictation("", " Hallo "))
        assertEquals("Erst das. Dann das.", appendDictation("Erst das.  ", "Dann das."))
        assertEquals("Entwurf", appendDictation("Entwurf", "   "))
        assertEquals("Neu", appendDictation("   ", "Neu"))
    }

    @Test fun theServersStateDecidesWhetherThereIsAMicrophone() {
        val states = mapOf("ready" to DictationAvailability.Available, "missing" to DictationAvailability.NotSetUp, "downloading" to DictationAvailability.NotSetUp,
            "unreachable" to DictationAvailability.Unreachable, "off" to DictationAvailability.Off, null to DictationAvailability.Off, "of a later server" to DictationAvailability.Off)
        for ((state, expected) in states) assertEquals("$state", expected, DictationAvailability.of(state))
    }

    @Test fun refusalsMapToReasons() {
        val reasons = mapOf(
            AppError.Conflict("voice_missing") to DictationFailure.NotSetUp,
            AppError.Server(503, "voice_off") to DictationFailure.NotSetUp,
            AppError.Server(503, "voice_unreachable") to DictationFailure.Unreachable,
            AppError.Server(503, "sandbox_unreachable") to DictationFailure.Unreachable,
            AppError.Server(503, "speech_busy") to DictationFailure.Busy,
            AppError.RateLimited(5) to DictationFailure.Busy,
            AppError.Offline to DictationFailure.Offline,
            AppError.Timeout to DictationFailure.Offline,
            AppError.Tls to DictationFailure.Offline,
            AppError.Server(500, null) to DictationFailure.Failed,
            AppError.Forbidden("capability_required") to DictationFailure.Failed,
        )
        for ((error, expected) in reasons) assertEquals("$error", expected, DictationFailure.of(error))
    }
}
