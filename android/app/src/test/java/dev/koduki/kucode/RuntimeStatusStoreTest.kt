package dev.koduki.kucode

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

class RuntimeStatusStoreTest {

    @Test
    fun transitionsEmitConsistentAtomicSnapshotsAndEditorLaunchUrl() {
        val store = RuntimeStatusStore(
            initialWorkspacePath = "/data/workspace",
            initialProotReady = true,
            appName = "KuCode Dev",
            packageName = "dev.koduki.kucode.debug",
        )
        val observed = CopyOnWriteArrayList<PosixRuntimeManager.StatusSnapshot>()
        store.setListener { observed.add(it) }

        val initial = store.snapshot(hasAllFilesAccess = false)
        assertEquals(PosixRuntimeManager.State.IDLE, initial.state)
        assertEquals("", initial.serverUrl)
        assertEquals("KuCode Dev", initial.appName)
        assertEquals("dev.koduki.kucode.debug", initial.packageName)
        assertTrue(initial.toJsonString().contains("dev.koduki.kucode.debug"))
        assertNull(store.editorLaunchUrl())

        store.update(hasAllFilesAccess = false) {
            it.copy(
                state = PosixRuntimeManager.State.STARTING,
                message = "starting",
                progress = 92,
                port = 18765,
                editorToken = null,
            )
        }
        // Not READY yet -> serverUrl and editorLaunchUrl must stay empty/null
        assertEquals("", store.snapshot(hasAllFilesAccess = false).serverUrl)
        assertNull(store.editorLaunchUrl())

        store.update(hasAllFilesAccess = true) {
            it.copy(
                state = PosixRuntimeManager.State.READY,
                message = "ready",
                progress = 100,
                port = 18765,
                editorToken = "abc123",
            )
        }
        val ready = store.snapshot(hasAllFilesAccess = true)
        assertEquals(PosixRuntimeManager.State.READY, ready.state)
        assertEquals("http://127.0.0.1:18765/?folder=/workspace", ready.serverUrl)
        assertEquals("http://127.0.0.1:18765/?folder=/workspace&tkn=abc123", store.editorLaunchUrl())
        assertTrue(ready.hasAllFilesAccess)
        assertEquals("/data/workspace", ready.workspacePath)
        assertTrue(ready.prootReady)

        assertEquals(2, observed.size)
        assertEquals(PosixRuntimeManager.State.STARTING, observed[0].state)
        assertEquals(PosixRuntimeManager.State.READY, observed[1].state)

        // Custom sanitized workspace query updates serverUrl & editorLaunchUrl while preserving token
        store.setEditorWorkspaceQuery("folder=/workspace/my proj")
        val customSnap = store.snapshot(hasAllFilesAccess = true, batteryOptIgnored = false, notificationsEnabled = true)
        assertEquals("http://127.0.0.1:18765/?folder=/workspace/my%20proj", customSnap.serverUrl)
        assertEquals("http://127.0.0.1:18765/?folder=/workspace/my%20proj&tkn=abc123", store.editorLaunchUrl())
        assertEquals(false, customSnap.batteryOptIgnored)
        assertEquals(true, customSnap.notificationsEnabled)

        // Unsafe workspace query falls back to default folder=/workspace
        store.setEditorWorkspaceQuery("folder=/workspace/../escape&tkn=leak")
        assertEquals("http://127.0.0.1:18765/?folder=/workspace", store.snapshot(hasAllFilesAccess = true).serverUrl)
        assertEquals("http://127.0.0.1:18765/?folder=/workspace&tkn=abc123", store.editorLaunchUrl())

        // Clearing listener stops further deliveries
        store.setListener(null)
        store.update(hasAllFilesAccess = false, batteryOptIgnored = true, notificationsEnabled = true) {
            it.copy(state = PosixRuntimeManager.State.IDLE, port = 0, editorToken = null)
        }
        assertEquals(2, observed.size)
        assertNull(store.editorLaunchUrl())
        val idleSnap = store.snapshot(hasAllFilesAccess = false, batteryOptIgnored = true, notificationsEnabled = true)
        assertEquals(true, idleSnap.batteryOptIgnored)
        assertEquals(true, idleSnap.notificationsEnabled)
    }

    @Test
    fun omitsRetiredLogMethodsAndPreservesConcurrentCasUpdates() {
        val methodNames = RuntimeStatusStore::class.java.declaredMethods.map { it.name }.toSet()
        assertFalse(methodNames.contains("appendLog"))
        assertFalse(methodNames.contains("getLogsText"))
        assertFalse(methodNames.contains("clearLogs"))

        val store = RuntimeStatusStore()
        val threads = 4
        val incrementsPerThread = 50
        val startGate = CountDownLatch(1)
        val pool = Executors.newFixedThreadPool(threads)
        try {
            val futures = (0 until threads).map { idx ->
                pool.submit {
                    startGate.await(3, TimeUnit.SECONDS)
                    repeat(incrementsPerThread) {
                        store.update(hasAllFilesAccess = true, notify = false) { prev ->
                            prev.copy(progress = prev.progress + 1)
                        }
                        if (it % 10 == 0) {
                            store.setEditorWorkspaceQuery("folder=/workspace/t$idx")
                        }
                    }
                }
            }
            startGate.countDown()
            futures.forEach { it.get(5, TimeUnit.SECONDS) }
        } finally {
            pool.shutdownNow()
        }

        assertEquals(threads * incrementsPerThread, store.currentState().progress)
        assertTrue(store.currentState().editorWorkspaceQuery.startsWith("folder=/workspace/t"))
    }
}
