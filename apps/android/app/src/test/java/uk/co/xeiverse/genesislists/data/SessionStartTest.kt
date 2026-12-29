package uk.co.xeiverse.genesislists.data

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.SerializationException
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test
import uk.co.xeiverse.genesislists.data.api.ApiException
import uk.co.xeiverse.genesislists.ui.screens.auth.SessionStart
import uk.co.xeiverse.genesislists.ui.screens.auth.SessionStart.Destination
import java.net.ConnectException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.util.concurrent.CountDownLatch

@OptIn(ExperimentalCoroutinesApi::class)
class SessionStartTest {
    @Test
    fun sessionAccepted_opensLists() {
        assertEquals(Destination.Lists, SessionStart.destination(hasSession = true, failure = null))
    }

    @Test
    fun serverUnreachable_opensCachedLists() {
        listOf(
            UnknownHostException("lists.example.com"),
            ConnectException("refused"),
            SocketTimeoutException("timeout"),
        ).forEach { failure ->
            assertEquals(
                failure.toString(),
                Destination.Lists,
                SessionStart.destination(hasSession = true, failure = failure),
            )
        }
    }

    @Test
    fun sessionRejected_staysOnSignIn() {
        val failure = ApiException(401, "UNAUTHORIZED", "Authentication required")
        assertEquals(Destination.SignIn, SessionStart.destination(hasSession = true, failure = failure))
    }

    @Test
    fun serverError_opensCachedLists() {
        listOf(500, 502, 503).forEach { status ->
            val failure = ApiException(status, "INTERNAL_ERROR", "HTTP $status")
            assertEquals(
                "HTTP $status",
                Destination.Lists,
                SessionStart.destination(hasSession = true, failure = failure),
            )
        }
    }

    @Test
    fun answerFromProxyOrCaptivePortal_opensCachedLists() {
        listOf(
            ApiException(401, "INTERNAL_ERROR", "HTTP 401"),
            ApiException(403, "INTERNAL_ERROR", "HTTP 403"),
            SerializationException("not JSON"),
        ).forEach { failure ->
            assertEquals(
                failure.toString(),
                Destination.Lists,
                SessionStart.destination(hasSession = true, failure = failure),
            )
        }
    }

    @Test
    fun noSession_staysOnSignIn() {
        assertEquals(Destination.SignIn, SessionStart.destination(hasSession = false, failure = null))
        assertEquals(
            Destination.SignIn,
            SessionStart.destination(hasSession = false, failure = UnknownHostException()),
        )
    }

    @Test
    fun check_returnsOutcomeWithoutWaiting() = runTest {
        assertNull(SessionStart.failureOf(this) { })
        val failure = ConnectException("refused")
        assertSame(failure, SessionStart.failureOf(this) { throw failure })
        assertEquals(0L, testScheduler.currentTime)
    }

    @Test
    fun check_slowerThanLimit_opensCachedLists() = runTest {
        val failure = SessionStart.failureOf(this) { delay(20_000) }
        assertEquals(SessionStart.MAX_WAIT_MS, testScheduler.currentTime)
        assertEquals(Destination.Lists, SessionStart.destination(hasSession = true, failure = failure))
    }

    /** Like an HTTP call, the check blocks its thread and does not react to cancellation. */
    @Test
    fun check_blockingCall_doesNotHoldCallerPastLimit() = runBlocking {
        val release = CountDownLatch(1)
        val scope = CoroutineScope(Dispatchers.IO)
        try {
            val failure = withTimeout(SessionStart.MAX_WAIT_MS + 5_000) {
                SessionStart.failureOf(scope) { release.await() }
            }
            assertTrue(failure is SocketTimeoutException)
        } finally {
            release.countDown()
            scope.cancel()
        }
    }
}
