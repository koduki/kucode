package dev.koduki.kucode

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.file.Files

class VsCodeExtensionAssetTest {

    @Test
    fun failedExtensionUpdatePreservesCompletePreviousVersion() {
        val dir = Files.createTempDirectory("kucode-ext-rollback").toFile()
        try {
            val target = VsCodeExtensionAsset.installInto(dir)
            val old = target.resolve("extension.js").readBytes()
            try {
                VsCodeExtensionAsset.installInto(dir) { name ->
                    if (name.endsWith("acp-client.js")) throw java.io.IOException("simulated failed asset read")
                    java.io.ByteArrayInputStream("new".toByteArray())
                }
                throw AssertionError("expected asset failure")
            } catch (_: java.io.IOException) {}
            assertTrue(old.contentEquals(target.resolve("extension.js").readBytes()))
            assertTrue(target.resolve("acp-client.js").isFile)
        } finally {
            deleteTreeNoFollow(dir)
        }
    }

    @Test
    fun installInto_copiesBundledExtensionAssetsAtomically() {
        val dir = Files.createTempDirectory("kucode-ext-test").toFile()
        try {
            val extDir = VsCodeExtensionAsset.installInto(dir)
            assertTrue(extDir.resolve("icon.svg").isFile)
            assertTrue(extDir.resolve("acp-client.js").isFile)
            assertTrue(extDir.resolve("acp-webview.js").isFile)
            val pkgJson = JSONObject(extDir.resolve("package.json").readText())
            assertEquals("kucode-tools", pkgJson.getString("name"))
            assertEquals("0.13.1", pkgJson.getString("version"))
            assertEquals("./extension.js", pkgJson.getString("main"))

            val contributes = pkgJson.getJSONObject("contributes")
            val commands = contributes.getJSONArray("commands")
            val commandIds = (0 until commands.length()).map { commands.getJSONObject(it).getString("command") }
            assertTrue(commandIds.contains("kucode.openAcpChat"))
            assertTrue(commandIds.contains("kucode.toggleAcpChat"))
            assertTrue(commandIds.contains("kucode.openAgentMissionControl"))
            assertTrue(commandIds.contains("kucode.jumpToWaitingAcpSession"))
            assertTrue(commandIds.contains("kucode.prevAcpSession"))
            assertTrue(commandIds.contains("kucode.nextAcpSession"))
            assertTrue(commandIds.contains("kucode.sendSelectionToAcp"))
            assertTrue(commandIds.contains("kucode.askAcpFixDiagnostics"))
            assertTrue(commandIds.contains("kucode.setupAntigravityCli"))
            assertTrue(commandIds.contains("kucode.setupCopilotCli"))
            assertTrue(commandIds.contains("kucode.openMenu"))
            assertTrue(commandIds.contains("kucode.runDoctor"))
            assertTrue(commandIds.contains("kucode.openSessionLogs"))
            assertFalse(commandIds.contains("kucode.runDiagnostics"))
            assertFalse(commandIds.contains("kucode.openLogs"))
            assertTrue(commandIds.contains("kucode.toggleTerminal"))
            assertTrue(commandIds.contains("kucode.selectDisplayScale"))
            assertTrue(commandIds.contains("kucode.selectOpticalTheme"))
            assertTrue(commandIds.contains("kucode.openManager"))
            assertTrue(commandIds.contains("kucode.requestStorage"))
            assertTrue(commandIds.contains("kucode.exportToDownloads"))
            assertTrue(commandIds.contains("kucode.shareViaAndroid"))
            assertTrue(commandIds.contains("kucode.openBatterySettings"))

            val missionControlCmd = (0 until commands.length())
                .map { commands.getJSONObject(it) }
                .first { it.getString("command") == "kucode.openAgentMissionControl" }
            assertEquals("$(layout)", missionControlCmd.getString("icon"))
            assertTrue(missionControlCmd.getString("title").isNotBlank())

            val keybindings = contributes.getJSONArray("keybindings")
            val keybindingList = (0 until keybindings.length()).map { keybindings.getJSONObject(it) }
            assertTrue(
                keybindingList.any { kb ->
                    kb.getString("command") == "kucode.toggleAcpChat" &&
                        kb.getString("key") == "ctrl+alt+i" &&
                        !kb.has("when")
                },
            )
            assertTrue(
                keybindingList.any { kb ->
                    kb.getString("command") == "kucode.jumpToWaitingAcpSession" &&
                        kb.getString("key") == "alt+j"
                },
            )
            assertTrue(
                keybindingList.any { kb ->
                    kb.getString("command") == "kucode.openAgentMissionControl" &&
                        kb.getString("key") == "ctrl+shift+a"
                },
            )
            assertTrue(
                keybindingList.any { kb ->
                    kb.getString("command") == "kucode.prevAcpSession" &&
                        kb.getString("key") == "ctrl+alt+["
                },
            )
            assertTrue(
                keybindingList.any { kb ->
                    kb.getString("command") == "kucode.nextAcpSession" &&
                        kb.getString("key") == "ctrl+alt+]"
                },
            )
            assertTrue(
                keybindingList.none { kb ->
                    kb.getString("key").equals("ctrl+c", ignoreCase = true) &&
                        kb.optString("when", "").contains("terminalFocus")
                },
            )

            val menus = contributes.getJSONObject("menus")
            assertTrue(menus.has("editor/title"))
            val editorTitle = menus.getJSONArray("editor/title")
            assertTrue(
                (0 until editorTitle.length()).any { idx ->
                    val item = editorTitle.getJSONObject(idx)
                    item.getString("command") == "kucode.openAgentMissionControl" &&
                        item.getString("group") == "navigation@997"
                },
            )
            assertTrue(
                (0 until editorTitle.length()).any { idx ->
                    val item = editorTitle.getJSONObject(idx)
                    item.getString("command") == "kucode.toggleAcpChat" &&
                        item.getString("group") == "navigation@998"
                },
            )
            assertTrue(
                (0 until editorTitle.length()).any { idx ->
                    val item = editorTitle.getJSONObject(idx)
                    item.getString("command") == "kucode.openMenu" &&
                        item.getString("group") == "navigation@999"
                },
            )
            assertTrue(menus.has("editor/context"))
            assertTrue(menus.has("explorer/context"))
            val explorerContext = menus.getJSONArray("explorer/context")
            assertTrue(
                (0 until explorerContext.length()).any { idx ->
                    val item = explorerContext.getJSONObject(idx)
                    item.getString("command") == "kucode.exportToDownloads" &&
                        item.getString("when") == "!explorerResourceIsFolder && resourceScheme == file" &&
                        item.getString("group") == "7_kucode_transfer@1"
                },
            )
            assertTrue(
                (0 until explorerContext.length()).any { idx ->
                    val item = explorerContext.getJSONObject(idx)
                    item.getString("command") == "kucode.shareViaAndroid" &&
                        item.getString("when") == "!explorerResourceIsFolder && resourceScheme == file" &&
                        item.getString("group") == "7_kucode_transfer@2"
                },
            )
            assertTrue(contributes.getJSONObject("viewsContainers").has("activitybar"))
            assertTrue(contributes.getJSONObject("views").has("kucode"))

            val capabilities = pkgJson.getJSONObject("capabilities")
            assertEquals("limited", capabilities.getJSONObject("untrustedWorkspaces").getString("supported"))
            val acpProps = contributes.getJSONObject("configuration").getJSONObject("properties")
            assertEquals("application", acpProps.getJSONObject("kucode.acp.agents").getString("scope"))
            assertEquals(true, acpProps.getJSONObject("kucode.acp.agents").getBoolean("restricted"))
            val permProp = acpProps.getJSONObject("kucode.acp.permissionMode")
            assertEquals("application", permProp.getString("scope"))
            assertEquals(true, permProp.getBoolean("restricted"))
            assertEquals("ask", permProp.getString("default"))
            assertTrue(permProp.getString("description").contains("Bypass"))
            val permEnum = permProp.getJSONArray("enum")
            assertEquals(
                listOf("ask", "auto", "allowAll"),
                (0 until permEnum.length()).map { permEnum.getString(it) },
            )
            assertEquals("application", acpProps.getJSONObject("kucode.acp.defaultAgent").getString("scope"))
            assertEquals(true, acpProps.getJSONObject("kucode.acp.defaultAgent").getBoolean("restricted"))
            val maxConcurrentProp = acpProps.getJSONObject("kucode.acp.maxConcurrentSessions")
            assertEquals("integer", maxConcurrentProp.getString("type"))
            assertEquals("application", maxConcurrentProp.getString("scope"))
            assertEquals(true, maxConcurrentProp.getBoolean("restricted"))
            assertEquals(4, maxConcurrentProp.getInt("default"))
            assertEquals(1, maxConcurrentProp.getInt("minimum"))
            assertEquals(8, maxConcurrentProp.getInt("maximum"))
            assertTrue(maxConcurrentProp.getString("description").isNotBlank())

            val js = extDir.resolve("extension.js").readText()
            assertTrue(js.contains("KUCODE_ADMIN_PORT"))
            assertTrue(js.contains("KUCODE_ADMIN_TOKEN"))
            assertTrue(js.contains("0.13.1"))
            assertTrue(js.contains("kucode.runDoctor"))
            assertTrue(js.contains("kucode.openBatterySettings"))
            assertTrue(js.contains("maybePromptBatteryOptimization"))
            assertTrue(js.contains("registerTreeDataProvider"))
            assertTrue(js.contains("registerWebviewViewProvider"))
            assertTrue(js.contains("StatusBarAlignment.Left"))
            assertTrue(js.contains("OST_COLORS"))
            assertTrue(js.contains("VST_COLORS"))
            assertTrue(extDir.listFiles()!!.none { it.name.startsWith(".pending-") })
        } finally {
            deleteTreeNoFollow(dir)
        }
    }

    @Test
    fun installAndroidInto_installsStandaloneExtensionAndPreservesOnFailure() {
        val dir = Files.createTempDirectory("kucode-android-ext-test").toFile()
        val assetRoot = java.io.File("src/main/assets")
        try {
            val extDir = VsCodeExtensionAsset.installAndroidInto(dir) { assetPath ->
                java.io.File(assetRoot, assetPath).inputStream()
            }
            assertEquals("kucode-android", extDir.name)
            assertTrue(extDir.resolve("package.json").isFile)
            assertTrue(extDir.resolve("extension.js").isFile)
            val pkgJson = JSONObject(extDir.resolve("package.json").readText())
            assertEquals("kucode-android", pkgJson.getString("name"))
            assertEquals(false, pkgJson.getJSONObject("capabilities").getJSONObject("untrustedWorkspaces").getBoolean("supported"))
            assertTrue(pkgJson.getJSONObject("contributes").has("taskDefinitions"))

            val original = extDir.resolve("extension.js").readBytes()
            try {
                VsCodeExtensionAsset.installAndroidInto(dir) { name ->
                    if (name.endsWith("extension.js")) throw java.io.IOException("simulated read failure")
                    java.io.ByteArrayInputStream("partial".toByteArray())
                }
                throw AssertionError("expected failure")
            } catch (_: java.io.IOException) {}
            assertTrue(original.contentEquals(extDir.resolve("extension.js").readBytes()))
        } finally {
            deleteTreeNoFollow(dir)
        }
    }
}
