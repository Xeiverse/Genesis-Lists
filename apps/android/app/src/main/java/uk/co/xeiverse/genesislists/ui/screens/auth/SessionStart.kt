package uk.co.xeiverse.genesislists.ui.screens.auth

import uk.co.xeiverse.genesislists.data.api.ApiException

/** Pure helper: where the app goes once the stored session has been checked at startup. */
object SessionStart {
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
}
