package com.agprojects.cutemusic

// The player's server on the LAN (src/server.ts): a small HTTP/1.1 server on a port of its own. Each request goes
// to JavaScript (PlayerServerRequest: id, method, path, body, remote) and is answered from there (respond), or
// kept open as an event stream (openStream, then send); a stream closed by the other side: PlayerServerClosed.
// A file (a song of the queue handed over to another player): respondFile streams it from here, a content:// URI
// (the phone's own music) or a file, with its Range.

import com.facebook.react.ReactPackage
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.modules.core.DeviceEventManagerModule
import com.facebook.react.uimanager.ViewManager
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger
import kotlin.concurrent.thread

class PlayerServerModule(context: ReactApplicationContext) : ReactContextBaseJavaModule(context) {

    override fun getName() = "PlayerServer"

    private var server: ServerSocket? = null
    private val pending = ConcurrentHashMap<Int, Socket>()
    private val streams = ConcurrentHashMap<Int, Socket>()
    private val ranges = ConcurrentHashMap<Int, String>()
    private val ids = AtomicInteger(1)
    private val writer = Executors.newSingleThreadExecutor()

    private fun emit(name: String, params: com.facebook.react.bridge.WritableMap) {
        reactApplicationContext
            .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
            .emit(name, params)
    }

    @ReactMethod
    fun addListener(eventName: String) {}

    @ReactMethod
    fun removeListeners(count: Double) {}

    @ReactMethod
    fun start(port: Double, promise: Promise) {
        if (server != null) {
            promise.resolve(server!!.localPort)
            return
        }
        val socket = try {
            ServerSocket().apply { reuseAddress = true; bind(InetSocketAddress(port.toInt())) }
        } catch (e: IOException) {
            try {
                ServerSocket(0)
            } catch (e2: IOException) {
                promise.reject("server", e2.message)
                return
            }
        }
        server = socket
        promise.resolve(socket.localPort)
        thread(name = "player server") {
            while (!socket.isClosed) {
                val client = try {
                    socket.accept()
                } catch (e: IOException) {
                    break
                }
                thread(name = "player request") { handle(client) }
            }
        }
    }

    private fun readLine(input: InputStream): String? {
        val line = ByteArrayOutputStream()
        while (true) {
            val b = input.read()
            if (b < 0) return if (line.size() > 0) line.toString("ISO-8859-1") else null
            if (b == '\n'.code) return line.toString("ISO-8859-1").trimEnd('\r')
            line.write(b)
            if (line.size() > 16384) return null
        }
    }

    private fun handle(client: Socket) {
        try {
            client.soTimeout = 15000
            val input = client.getInputStream()
            val first = readLine(input) ?: run { client.close(); return }
            val parts = first.split(" ")
            if (parts.size < 2) {
                client.close()
                return
            }
            var length = 0
            var range = ""
            while (true) {
                val line = readLine(input) ?: break
                if (line.isEmpty()) break
                val colon = line.indexOf(':')
                if (colon <= 0) continue
                val name = line.substring(0, colon).trim()
                if (name.equals("content-length", ignoreCase = true)) {
                    length = line.substring(colon + 1).trim().toIntOrNull() ?: 0
                } else if (name.equals("range", ignoreCase = true)) {
                    range = line.substring(colon + 1).trim()
                }
            }
            val body = ByteArray(minOf(length, 1 shl 20))
            var read = 0
            while (read < body.size) {
                val n = input.read(body, read, body.size - read)
                if (n < 0) break
                read += n
            }
            val id = ids.getAndIncrement()
            pending[id] = client
            if (range.isNotEmpty()) ranges[id] = range
            emit("PlayerServerRequest", Arguments.createMap().apply {
                putInt("id", id)
                putString("method", parts[0])
                putString("path", parts[1])
                putString("body", String(body, 0, read, Charsets.UTF_8))
                putString("remote", client.inetAddress?.hostAddress ?: "")
            })
        } catch (e: IOException) {
            try { client.close() } catch (_: IOException) {}
        }
    }

    private fun reason(status: Int) = when (status) {
        200 -> "OK"; 400 -> "Bad Request"; 403 -> "Forbidden"; 404 -> "Not Found"; else -> "Error"
    }

    @ReactMethod
    fun respondFile(id: Double, uri: String, type: String) {
        val key = id.toInt()
        val client = pending.remove(key) ?: return
        val range = ranges.remove(key) ?: ""
        thread(name = "player file") {
            try {
                val resolver = reactApplicationContext.contentResolver
                val file = if (uri.startsWith("file://")) java.io.File(android.net.Uri.parse(uri).path ?: "")
                    else if (uri.startsWith("/")) java.io.File(uri) else null
                val descriptor = if (file == null) resolver.openAssetFileDescriptor(android.net.Uri.parse(uri), "r") else null
                val size = file?.length() ?: descriptor?.length ?: -1L
                val input: InputStream = file?.inputStream() ?: descriptor!!.createInputStream()
                input.use {
                    var start = 0L
                    var end = size - 1
                    var partial = false
                    if (size > 0 && range.startsWith("bytes=")) {
                        val (first, last) = range.substring(6).split(",")[0].split("-").let { it[0] to it.getOrElse(1) { "" } }
                        if (first.isNotEmpty()) {
                            start = first.toLongOrNull() ?: 0L
                            end = last.toLongOrNull() ?: (size - 1)
                        } else if (last.isNotEmpty()) {
                            start = maxOf(0L, size - (last.toLongOrNull() ?: 0L))
                        }
                        end = minOf(end, size - 1)
                        partial = true
                    }
                    val out = client.getOutputStream()
                    if (size > 0 && start > end) {
                        out.write("HTTP/1.1 416 Range Not Satisfiable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".toByteArray(Charsets.ISO_8859_1))
                        return@use
                    }
                    val head = StringBuilder(if (partial) "HTTP/1.1 206 Partial Content\r\n" else "HTTP/1.1 200 OK\r\n")
                    head.append("Content-Type: $type\r\nAccept-Ranges: bytes\r\nConnection: close\r\n")
                    if (size > 0) {
                        head.append("Content-Length: ${end - start + 1}\r\n")
                        if (partial) head.append("Content-Range: bytes $start-$end/$size\r\n")
                    }
                    head.append("\r\n")
                    out.write(head.toString().toByteArray(Charsets.ISO_8859_1))
                    var skip = start
                    while (skip > 0) {
                        val skipped = input.skip(skip)
                        if (skipped <= 0) break
                        skip -= skipped
                    }
                    var left = if (size > 0) end - start + 1 else Long.MAX_VALUE
                    val buffer = ByteArray(256 * 1024)
                    while (left > 0) {
                        val n = input.read(buffer, 0, minOf(buffer.size.toLong(), left).toInt())
                        if (n < 0) break
                        out.write(buffer, 0, n)
                        left -= n
                    }
                    out.flush()
                }
                descriptor?.close()
            } catch (e: Exception) {
                try {
                    client.getOutputStream().write("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".toByteArray(Charsets.ISO_8859_1))
                } catch (_: IOException) {}
            } finally {
                try { client.close() } catch (_: IOException) {}
            }
        }
    }

    @ReactMethod
    fun respond(id: Double, status: Double, type: String, body: String) {
        ranges.remove(id.toInt())
        val client = pending.remove(id.toInt()) ?: return
        writer.execute {
            try {
                val bytes = body.toByteArray(Charsets.UTF_8)
                val head = "HTTP/1.1 ${status.toInt()} ${reason(status.toInt())}\r\nContent-Type: $type\r\n" +
                    "Content-Length: ${bytes.size}\r\nConnection: close\r\n\r\n"
                val out = client.getOutputStream()
                out.write(head.toByteArray(Charsets.ISO_8859_1))
                out.write(bytes)
                out.flush()
            } catch (_: IOException) {
            } finally {
                try { client.close() } catch (_: IOException) {}
            }
        }
    }

    @ReactMethod
    fun openStream(id: Double) {
        val key = id.toInt()
        val client = pending.remove(key) ?: return
        streams[key] = client
        writer.execute {
            try {
                client.getOutputStream().apply {
                    write(("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\n" +
                        "Connection: close\r\n\r\n").toByteArray(Charsets.ISO_8859_1))
                    flush()
                }
            } catch (_: IOException) {
                closed(key)
            }
        }
        // the other side gone: seen when its input ends
        thread(name = "player stream") {
            try {
                client.soTimeout = 0
                val input = client.getInputStream()
                while (input.read() >= 0) {}
            } catch (_: IOException) {
            }
            closed(key)
        }
    }

    @ReactMethod
    fun send(id: Double, text: String) {
        val key = id.toInt()
        val client = streams[key] ?: return
        writer.execute {
            try {
                client.getOutputStream().apply {
                    write(text.toByteArray(Charsets.UTF_8))
                    flush()
                }
            } catch (_: IOException) {
                closed(key)
            }
        }
    }

    private fun closed(key: Int) {
        val client = streams.remove(key) ?: return
        try { client.close() } catch (_: IOException) {}
        emit("PlayerServerClosed", Arguments.createMap().apply { putInt("id", key) })
    }

    @ReactMethod
    fun stop() {
        try { server?.close() } catch (_: IOException) {}
        server = null
        for (key in streams.keys.toList()) closed(key)
        for (client in pending.values) try { client.close() } catch (_: IOException) {}
        pending.clear()
    }

    override fun invalidate() {
        stop()
        super.invalidate()
    }
}

class PlayerServerPackage : ReactPackage {
    override fun createNativeModules(context: ReactApplicationContext): List<NativeModule> = listOf(PlayerServerModule(context))

    override fun createViewManagers(context: ReactApplicationContext): List<ViewManager<*, *>> = emptyList()
}
