package com.nfcvault.app

import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

/**
 * Shared daemon executor for transient widget & shortcut trampoline activities
 * (avoids leaking separate thread pools per Activity class).
 */
internal object TrampolineExecutors {
    val shared: ExecutorService = Executors.newSingleThreadExecutor { r ->
        Thread(r, "nfcvault-trampoline").apply { isDaemon = true }
    }
}
