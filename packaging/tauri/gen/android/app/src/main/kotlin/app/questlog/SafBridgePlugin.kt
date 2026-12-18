package app.questlog

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.provider.DocumentsContract
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSArray
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.FileNotFoundException

/**
 * Android Storage Access Framework bridge for QuestLog (atom 5.1.03).
 *
 * The TS side (`AndroidSafVaultFs`) runs all fast operations against the
 * local mirror in app-private storage; this plugin only synchronizes the
 * delta with the user-picked external tree, document by document. The caller
 * grants a persistable URI permission once (`takePersistablePermission`
 * below, driven by the tree-picker activity result in the generated Android
 * project); no `MANAGE_EXTERNAL_STORAGE` is ever required.
 *
 * Revoking the permission in Android Settings surfaces as a SecurityException
 * from the ContentResolver, which every command here translates to the
 * `VAULT_PERMISSION_DENIED` wire code. The local mirror is never touched by
 * this plugin.
 *
 * NOTE: this file ships with the generated Android project (packaging atom
 * 6.3.02 wires it into Gradle). It is not compiled in the 5.1.03
 * environment, which has no Android SDK.
 */
@TauriPlugin
class SafBridgePlugin(private val activity: Activity) : Plugin(activity) {

    private fun resolver() = activity.contentResolver

    private fun treeDocumentUri(treeUri: Uri): Uri =
        DocumentsContract.buildDocumentUriUsingTree(treeUri, DocumentsContract.getTreeDocumentId(treeUri))

    private fun childUri(treeUri: Uri, parentDocumentId: String): Uri =
        DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, parentDocumentId)

    private fun documentUri(treeUri: Uri, documentId: String): Uri =
        DocumentsContract.buildDocumentUriUsingTree(treeUri, documentId)

    /** Resolves `a/b/c.md` to a document id by walking display names from the tree root. */
    private fun resolveDocumentId(treeUri: Uri, relPath: String): String? {
        var parentId = DocumentsContract.getTreeDocumentId(treeUri)
        val segments = relPath.split("/").filter { it.isNotEmpty() }
        for ((index, segment) in segments.withIndex()) {
            val found = findChild(treeUri, parentId, segment) ?: return null
            if (index == segments.lastIndex) return found.first
            parentId = found.first
        }
        return null
    }

    /** Returns (documentId, isDirectory) for a direct child by display name. */
    private fun findChild(treeUri: Uri, parentId: String, displayName: String): Pair<String, Boolean>? {
        val projection = arrayOf(
            DocumentsContract.Document.COLUMN_DOCUMENT_ID,
            DocumentsContract.Document.COLUMN_DISPLAY_NAME,
            DocumentsContract.Document.COLUMN_MIME_TYPE,
        )
        resolver().query(childUri(treeUri, parentId), projection, null, null, null)?.use { cursor ->
            while (cursor.moveToNext()) {
                if (cursor.getString(1) == displayName) {
                    val mime = cursor.getString(2)
                    return cursor.getString(0) to (mime == DocumentsContract.Document.MIME_TYPE_DIR)
                }
            }
        }
        return null
    }

    private fun ensureParentDirectory(treeUri: Uri, relPath: String): String {
        var parentId = DocumentsContract.getTreeDocumentId(treeUri)
        val segments = relPath.split("/").filter { it.isNotEmpty() }.dropLast(1)
        for (segment in segments) {
            val existing = findChild(treeUri, parentId, segment)
            parentId = if (existing != null) {
                existing.first
            } else {
                val mime = DocumentsContract.Document.MIME_TYPE_DIR
                val created = DocumentsContract.createDocument(
                    resolver(), documentUri(treeUri, parentId), mime, segment,
                ) ?: throw IllegalStateException("cannot create directory $segment")
                DocumentsContract.getDocumentId(created)
            }
        }
        return parentId
    }

    private fun collectDocuments(
        treeUri: Uri,
        parentId: String,
        prefix: String,
        out: MutableList<JSObject>,
    ) {
        val projection = arrayOf(
            DocumentsContract.Document.COLUMN_DOCUMENT_ID,
            DocumentsContract.Document.COLUMN_DISPLAY_NAME,
            DocumentsContract.Document.COLUMN_MIME_TYPE,
            DocumentsContract.Document.COLUMN_LAST_MODIFIED,
        )
        resolver().query(childUri(treeUri, parentId), projection, null, null, null)?.use { cursor ->
            while (cursor.moveToNext()) {
                val documentId = cursor.getString(0)
                val name = cursor.getString(1)
                val mime = cursor.getString(2)
                val relPath = if (prefix.isEmpty()) name else "$prefix/$name"
                if (mime == DocumentsContract.Document.MIME_TYPE_DIR) {
                    collectDocuments(treeUri, documentId, relPath, out)
                } else {
                    out.add(JSObject().apply {
                        put("documentId", documentId)
                        put("relPath", relPath)
                        put("lastModifiedMs", cursor.getLong(3))
                    })
                }
            }
        }
    }

    private fun fail(invoke: Invoke, code: String) {
        invoke.reject(code, code)
    }

    @Command
    fun takePersistablePermission(invoke: Invoke) {
        val treeUri: Uri = invoke.parseArgs(SafArgs::class.java).treeUri.toUri()
        try {
            val flags = Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION
            resolver().takePersistableUriPermission(treeUri, flags)
            invoke.resolve(JSObject().apply { put("persisted", true) })
        } catch (e: SecurityException) {
            invoke.resolve(JSObject().apply { put("persisted", false) })
        } catch (e: Exception) {
            fail(invoke, "VAULT_IO_ERROR")
        }
    }

    @Command
    fun listDocuments(invoke: Invoke) {
        val treeUri: Uri = invoke.parseArgs(SafArgs::class.java).treeUri.toUri()
        try {
            val out = mutableListOf<JSObject>()
            collectDocuments(treeUri, DocumentsContract.getTreeDocumentId(treeUri), "", out)
            invoke.resolveObject(JSArray(out))
        } catch (e: SecurityException) {
            fail(invoke, "VAULT_PERMISSION_DENIED")
        } catch (e: Exception) {
            fail(invoke, "VAULT_IO_ERROR")
        }
    }

    @Command
    fun readDocument(invoke: Invoke) {
        val args = invoke.parseArgs(SafReadArgs::class.java)
        val uri = documentUri(args.treeUri.toUri(), args.documentId)
        try {
            val text = resolver().openInputStream(uri)?.bufferedReader(Charsets.UTF_8)?.use { it.readText() }
                ?: throw FileNotFoundException(args.documentId)
            invoke.resolveObject(text)
        } catch (e: SecurityException) {
            fail(invoke, "VAULT_PERMISSION_DENIED")
        } catch (e: FileNotFoundException) {
            fail(invoke, "NOT_FOUND")
        } catch (e: Exception) {
            fail(invoke, "VAULT_IO_ERROR")
        }
    }

    @Command
    fun writeDocument(invoke: Invoke) {
        val args = invoke.parseArgs(SafWriteArgs::class.java)
        val treeUri = args.treeUri.toUri()
        try {
            val parentId = ensureParentDirectory(treeUri, args.relPath)
            val name = args.relPath.substringAfterLast("/")
            val existing = findChild(treeUri, parentId, name)
            val uri = if (existing != null) {
                documentUri(treeUri, existing.first)
            } else {
                DocumentsContract.createDocument(
                    resolver(),
                    documentUri(treeUri, parentId),
                    "text/markdown",
                    name,
                ) ?: throw IllegalStateException("cannot create document $name")
            }
            resolver().openOutputStream(uri, "wt")?.use { out ->
                out.write(args.content.toByteArray(Charsets.UTF_8))
                out.flush()
            } ?: throw IllegalStateException("output stream unavailable")
            val documentId = DocumentsContract.getDocumentId(uri)
            val entry = JSObject().apply {
                put("documentId", documentId)
                put("relPath", args.relPath)
                put("lastModifiedMs", System.currentTimeMillis())
            }
            invoke.resolve(entry)
        } catch (e: SecurityException) {
            fail(invoke, "VAULT_PERMISSION_DENIED")
        } catch (e: Exception) {
            fail(invoke, "VAULT_IO_ERROR")
        }
    }

    @Command
    fun deleteDocument(invoke: Invoke) {
        val args = invoke.parseArgs(SafReadArgs::class.java)
        val uri = documentUri(args.treeUri.toUri(), args.documentId)
        try {
            val deleted = DocumentsContract.deleteDocument(resolver(), uri)
            if (deleted) invoke.resolve() else fail(invoke, "NOT_FOUND")
        } catch (e: SecurityException) {
            fail(invoke, "VAULT_PERMISSION_DENIED")
        } catch (e: FileNotFoundException) {
            fail(invoke, "NOT_FOUND")
        } catch (e: Exception) {
            fail(invoke, "VAULT_IO_ERROR")
        }
    }

    @InvokeArg
    class SafArgs {
        lateinit var treeUri: String
    }

    @InvokeArg
    class SafReadArgs {
        lateinit var treeUri: String
        lateinit var documentId: String
    }

    @InvokeArg
    class SafWriteArgs {
        lateinit var treeUri: String
        lateinit var relPath: String
        lateinit var content: String
    }
}

private fun String.toUri(): Uri = Uri.parse(this)
