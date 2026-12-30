package com.nfcvault.app

import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

/**
 * Shared daemon executors for transient widget, tile, and shortcut trampoline components:
 * - `shared`: fast single-threaded lane for quick storage/tile/widget refreshes (never stalled by automation delays).
 * - `automation`: bounded daemon pool dedicated to multi-step delay-bearing automations so they cannot head-of-line block `shared`.
 */
internal object TrampolineExecutors {
    private val autoThreadSeq = AtomicInteger(0)

    val shared: ExecutorService = Executors.newSingleThreadExecutor { r ->
        Thread(r, "nfcvault-trampoline").apply { isDaemon = true }
    }

    val automation: ExecutorService = ThreadPoolExecutor(
        3,
        3,
        30L,
        TimeUnit.SECONDS,
        LinkedBlockingQueue(16),
    ) { r ->
        Thread(r, "nfcvault-trampoline-auto-${autoThreadSeq.incrementAndGet()}").apply { isDaemon = true }
    }.apply { allowCoreThreadTimeOut(true) }
}
