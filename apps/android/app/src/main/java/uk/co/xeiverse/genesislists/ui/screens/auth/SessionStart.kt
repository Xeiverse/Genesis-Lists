package uk.co.xeiverse.genesislists.ui.screens.auth

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.async
import kotlinx.coroutines.withTimeoutOrNull
import uk.co.xeiverse.genesislists.data.api.ApiException
import java.net.SocketTimeoutException

/** Pure helpers: how long the app waits for the session check at startup, and where it goes then. */
object SessionStart {
    /** Much shorter than the HTTP timeouts, which would hold the cached lists back for 20 s or more. */
    const val MAX_WAIT_MS = 3_000L

    enum class Destination {
        SignIn,
        Lists,
    }

    /**
     * [failure] is what checking the session with the server threw, or null if it succeeded.
     *
     * Only the server itself rejecting the session leads to sign-in. Anything else (offline,
     * timeout, 5xx, a proxy or captive portal answering instead) says nothing about the
     * session, so the cached lists are shown.
     */
    fun destination(hasSession: Boolean, failure: Throwable?): Destination = when {
        !hasSession -> Destination.SignIn
        failure is ApiException && failure.isSessionRejected -> Destination.SignIn
        else -> Destination.Lists
    }

    /**
     * Runs [check] and returns what it threw, or null if it succeeded. A check without an answer
     * after [MAX_WAIT_MS] counts as a timeout; the lists screen then finds out about the session
     * with its own refresh.
     *
     * [check] runs in [scope] because HTTP calls block: as a child of the caller it would keep
     * the caller waiting even after the timeout.
     */
    suspend fun failureOf(scope: CoroutineScope, check: suspend () -> Unit): Throwable? {
        val running = scope.async { runCatching { check() } }
        val result = withTimeoutOrNull(MAX_WAIT_MS) { running.await() }
        if (result == null) {
            running.cancel()
            return SocketTimeoutException("No answer after $MAX_WAIT_MS ms")
        }
        return result.exceptionOrNull()
    }
}
