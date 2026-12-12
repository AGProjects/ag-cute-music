package com.agprojects.cutemusic

// Audio shared to AG CuteMusic from another app (Telegram's Share: a podcast, a voice note, a song): each file
// copied at once (the other app's grant does not last) into the phone's music, Music/AG CuteMusic/Shared/, where
// the media index reads its tags and the app's own library shows it (src/local.ts: This phone); then played
// (src/shared.ts). A video (Telegram posts podcasts as MP4 videos): its sound track taken out as it is (no new
// encoding: MediaExtractor into MediaMuxer) into an .m4a, the picture left. Results to JavaScript: take() for those received before it listened, SharedAudio events after.

import android.content.ContentUris
import android.content.ContentValues
import android.content.Intent
import android.media.MediaCodec
import android.media.MediaExtractor
import android.media.MediaFormat
import android.media.MediaMuxer
import android.media.MediaScannerConnection
import java.nio.ByteBuffer
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.provider.OpenableColumns
import android.util.Log
import com.facebook.react.ReactPackage
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.WritableArray
import com.facebook.react.modules.core.DeviceEventManagerModule
import com.facebook.react.uimanager.ViewManager
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

class SharedAudioModule(context: ReactApplicationContext) : ReactContextBaseJavaModule(context) {

    override fun getName() = "SharedAudio"

    init {
        instance = this
    }

    @Volatile var listening = false     // (JavaScript's listener added: emitted, else kept for take())

    @ReactMethod
    fun addListener(eventName: String) {
        listening = true
    }

    @ReactMethod
    fun removeListeners(count: Double) {}

    // Those copied before JavaScript listened (the app opened by the share)
    @ReactMethod
    fun take(promise: Promise) {
        val items: List<Map<String, Any>>
        synchronized(waiting) {
            items = waiting.toList()
            waiting.clear()
        }
        promise.resolve(writable(items))
    }

    fun emit(results: List<Map<String, Any>>) {
        reactApplicationContext
            .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
            .emit("SharedAudio", writable(results))
    }

    companion object {
        private const val FOLDER = "AG CuteMusic/Shared"
        @Volatile var instance: SharedAudioModule? = null
        private val waiting = mutableListOf<Map<String, Any>>()

        private fun writable(items: List<Map<String, Any>>): WritableArray {
            val array = Arguments.createArray()
            for (item in items) {
                array.pushMap(Arguments.createMap().apply {
                    for ((key, value) in item) {
                        when (value) {
                            is Number -> putDouble(key, value.toDouble())
                            else -> putString(key, value.toString())
                        }
                    }
                })
            }
            return array
        }

        // MainActivity: an intent that may be a share (ACTION_SEND, ACTION_SEND_MULTIPLE)
        fun received(activity: android.app.Activity, intent: Intent?) {
            if (intent == null) return
            val uris = mutableListOf<Uri>()
            when (intent.action) {
                Intent.ACTION_SEND -> stream(intent)?.let { uris.add(it) }
                Intent.ACTION_SEND_MULTIPLE -> streams(intent)?.let { uris.addAll(it) }
                else -> return
            }
            intent.action = null        // (not taken again when the activity is recreated)
            if (uris.isEmpty()) return
            val resolver = activity.applicationContext.contentResolver
            val context = activity.applicationContext
            thread(name = "shared audio") {
                val results = mutableListOf<Map<String, Any>>()
                for (uri in uris) {
                    try {
                        results.add(copy(context, resolver, uri))
                    } catch (e: Exception) {
                        Log.w("SharedAudio", "cannot copy $uri: $e")
                        results.add(mapOf("error" to reason(e), "name" to name(resolver, uri)))
                    }
                }
                val module = instance
                if (module != null && module.listening && module.reactApplicationContext.hasActiveReactInstance()) {
                    module.emit(results)
                } else {
                    synchronized(waiting) { waiting.addAll(results) }
                }
            }
        }

        // What to tell: a file the sharing app gave but does not have (Telegram shares a video it only streamed,
        // not downloaded: "open failed: ENOENT")
        private fun reason(e: Exception): String {
            val text = e.message ?: e.toString()
            var cause: Throwable? = e
            while (cause != null) {
                if (cause is java.io.FileNotFoundException || (cause.message ?: "").contains("ENOENT")) {
                    return "the app sharing it does not have the file yet (Telegram: let it download first, then share again)"
                }
                cause = cause.cause
            }
            return text
        }

        @Suppress("DEPRECATION")
        private fun stream(intent: Intent): Uri? =
            if (Build.VERSION.SDK_INT >= 33) intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
            else intent.getParcelableExtra(Intent.EXTRA_STREAM)

        @Suppress("DEPRECATION")
        private fun streams(intent: Intent): List<Uri>? =
            if (Build.VERSION.SDK_INT >= 33) intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri::class.java)
            else intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM)

        private fun name(resolver: android.content.ContentResolver, uri: Uri): String {
            try {
                resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
                    if (cursor.moveToFirst()) cursor.getString(0)?.let { if (it.isNotBlank()) return it }
                }
            } catch (_: Exception) {
            }
            return uri.lastPathSegment?.substringAfterLast('/') ?: "shared audio"
        }

        // {id (the media index's), path (as local.ts has it: Music/AG CuteMusic/Shared/<name>), name}
        // A video's sound track as an .m4a in the app's cache (the same samples, another container), else an error.
        // The video copied into the cache first: MediaExtractor needs a file it can seek in (Telegram's content://
        // stream it cannot open: "Failed to instantiate extractor")
        private fun soundOf(context: android.content.Context, uri: Uri): File {
            val video = File.createTempFile("shared", ".video", context.cacheDir)
            try {
                context.contentResolver.openInputStream(uri).use { input ->
                    video.outputStream().use { output ->
                        (input ?: throw IllegalStateException("cannot open the video")).copyTo(output, 256 * 1024)
                    }
                }
                val sound = soundOfFile(video)
                // a frame of the video as its cover, in the file (the phone's library and the players it is handed
                // over to read it there)
                try {
                    frameOf(video)?.let { Mp4Cover.embed(sound, it) }
                } catch (e: Exception) {
                    Log.w("SharedAudio", "no cover from the video: ${e.message}")
                }
                return sound
            } finally {
                video.delete()
            }
        }

        // A frame a little into the video (its own picture when it has one), square, as JPEG
        private fun frameOf(video: File): ByteArray? {
            val retriever = android.media.MediaMetadataRetriever()
            try {
                retriever.setDataSource(video.absolutePath)
                retriever.embeddedPicture?.let { return it }
                val length = retriever.extractMetadata(android.media.MediaMetadataRetriever.METADATA_KEY_DURATION)?.toLongOrNull() ?: 0L
                val at = minOf(length / 10, 5000L) * 1000L      // 10% in, 5 s at most (past a black start)
                val frame = retriever.getFrameAtTime(at, android.media.MediaMetadataRetriever.OPTION_CLOSEST_SYNC)
                    ?: return null
                val side = minOf(frame.width, frame.height)
                var square = android.graphics.Bitmap.createBitmap(frame, (frame.width - side) / 2, (frame.height - side) / 2, side, side)
                if (side > 800) square = android.graphics.Bitmap.createScaledBitmap(square, 800, 800, true)
                val out = java.io.ByteArrayOutputStream()
                square.compress(android.graphics.Bitmap.CompressFormat.JPEG, 88, out)
                return out.toByteArray()
            } finally {
                retriever.release()
            }
        }

        private fun soundOfFile(video: File): File {
            val extractor = MediaExtractor()
            try {
                extractor.setDataSource(video.absolutePath)
            } catch (e: Exception) {
                extractor.release()
                throw IllegalStateException("not a video Android can read (${e.message})")
            }
            try {
                val track = (0 until extractor.trackCount).firstOrNull {
                    extractor.getTrackFormat(it).getString(MediaFormat.KEY_MIME)?.startsWith("audio/") == true
                } ?: throw IllegalStateException("the video has no sound")
                extractor.selectTrack(track)
                val format = extractor.getTrackFormat(track)
                val out = File(video.parentFile, video.nameWithoutExtension + ".m4a")
                val muxer = MediaMuxer(out.absolutePath, MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4)
                try {
                    val index = muxer.addTrack(format)
                    muxer.start()
                    val size = if (format.containsKey(MediaFormat.KEY_MAX_INPUT_SIZE)) format.getInteger(MediaFormat.KEY_MAX_INPUT_SIZE) else 1 shl 20
                    val buffer = ByteBuffer.allocate(maxOf(size, 256 * 1024))
                    val info = MediaCodec.BufferInfo()
                    while (true) {
                        info.size = extractor.readSampleData(buffer, 0)
                        if (info.size < 0) break
                        info.offset = 0
                        info.presentationTimeUs = extractor.sampleTime
                        info.flags = if (extractor.sampleFlags and MediaExtractor.SAMPLE_FLAG_SYNC != 0) MediaCodec.BUFFER_FLAG_KEY_FRAME else 0
                        muxer.writeSampleData(index, buffer, info)
                        extractor.advance()
                    }
                    muxer.stop()
                } catch (e: Exception) {
                    out.delete()
                    throw IllegalStateException("its sound cannot be taken out (${e.message})")
                } finally {
                    try { muxer.release() } catch (_: Exception) {}
                }
                return out
            } finally {
                extractor.release()
            }
        }

        private fun copy(context: android.content.Context, resolver: android.content.ContentResolver, shared: Uri): Map<String, Any> {
            var uri = shared
            var name = name(resolver, uri).replace('/', '_')
            var temporary: File? = null
            var type: String? = null
            if (resolver.getType(uri)?.startsWith("video/") == true) {
                type = "audio/mp4"
                name = name.substringBeforeLast('.') + ".m4a"
                try {
                    temporary = soundOf(context, uri)
                    uri = Uri.fromFile(temporary)
                } catch (e: Exception) {
                    // its sound not taken out: the whole file kept as an .m4a (the player plays its sound track)
                    Log.w("SharedAudio", "$uri: ${e.message}; kept whole")
                }
            }
            try {
                return store(context, resolver, uri, name, type)
            } finally {
                temporary?.delete()
            }
        }

        private fun store(context: android.content.Context, resolver: android.content.ContentResolver, uri: Uri, given: String, type: String?): Map<String, Any> {
            var name = given
            val mime = type ?: resolver.getType(uri)?.takeIf { it.startsWith("audio/") || it == "application/ogg" } ?: "audio/*"
            if (!name.contains('.')) {
                name += when (mime) {
                    "audio/ogg", "application/ogg" -> ".ogg"; "audio/mpeg" -> ".mp3"; "audio/mp4", "audio/x-m4a" -> ".m4a"
                    "audio/aac" -> ".aac"; "audio/flac" -> ".flac"; "audio/wav", "audio/x-wav" -> ".wav"; else -> ""
                }
            }
            val id: Long
            var stored = name
            if (Build.VERSION.SDK_INT >= 29) {
                val values = ContentValues().apply {
                    put(MediaStore.Audio.Media.DISPLAY_NAME, name)
                    if (mime != "audio/*") put(MediaStore.Audio.Media.MIME_TYPE, mime)
                    put(MediaStore.Audio.Media.RELATIVE_PATH, "${Environment.DIRECTORY_MUSIC}/$FOLDER")
                    put(MediaStore.Audio.Media.IS_PENDING, 1)
                }
                val target = resolver.insert(MediaStore.Audio.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY), values)
                    ?: throw IllegalStateException("not added to the music")
                try {
                    resolver.openInputStream(uri).use { input ->
                        resolver.openOutputStream(target).use { output ->
                            if (input == null || output == null) throw IllegalStateException("cannot open")
                            input.copyTo(output, 256 * 1024)
                        }
                    }
                } catch (e: Exception) {
                    resolver.delete(target, null, null)
                    throw e
                }
                values.clear()
                values.put(MediaStore.Audio.Media.IS_PENDING, 0)
                resolver.update(target, values, null, null)
                id = ContentUris.parseId(target)
                // its name as stored (made unique by the media index: "name (1).ogg")
                resolver.query(target, arrayOf(MediaStore.Audio.Media.DISPLAY_NAME), null, null, null)?.use {
                    if (it.moveToFirst()) stored = it.getString(0) ?: name
                }
            } else {
                @Suppress("DEPRECATION")
                val folder = File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_MUSIC), FOLDER)
                folder.mkdirs()
                var file = File(folder, name)
                var n = 1
                while (file.exists()) {
                    file = File(folder, name.substringBeforeLast('.') + " ($n)" + (if (name.contains('.')) "." + name.substringAfterLast('.') else ""))
                    n += 1
                }
                resolver.openInputStream(uri).use { input ->
                    file.outputStream().use { output -> input!!.copyTo(output, 256 * 1024) }
                }
                stored = file.name
                val latch = CountDownLatch(1)
                var scanned: Uri? = null
                MediaScannerConnection.scanFile(context, arrayOf(file.absolutePath), null) { _, found ->
                    scanned = found
                    latch.countDown()
                }
                latch.await(10, TimeUnit.SECONDS)
                id = scanned?.let { ContentUris.parseId(it) } ?: -1L
            }
            Log.i("SharedAudio", "copied $uri into ${Environment.DIRECTORY_MUSIC}/$FOLDER/$stored (media $id)")
            return mapOf("id" to id, "path" to "${Environment.DIRECTORY_MUSIC}/$FOLDER/$stored", "name" to stored)
        }
    }
}

class SharedAudioPackage : ReactPackage {
    override fun createNativeModules(context: ReactApplicationContext): List<NativeModule> = listOf(SharedAudioModule(context))

    override fun createViewManagers(context: ReactApplicationContext): List<ViewManager<*, *>> = emptyList()
}
