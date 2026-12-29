package uk.co.xeiverse.genesislists.data

import kotlinx.serialization.SerializationException
import org.junit.Assert.assertEquals
import org.junit.Test
import uk.co.xeiverse.genesislists.data.api.ApiException
import uk.co.xeiverse.genesislists.ui.screens.auth.SessionStart
import uk.co.xeiverse.genesislists.ui.screens.auth.SessionStart.Destination
import java.net.ConnectException
import java.net.SocketTimeoutException
import java.net.UnknownHostException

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
}
