package com.agprojects.cutemusic

// The Recorder's microphone (src/recorder.ts): the inputs Android offers (the phone's microphones, a headset's, a USB
// one), one read with AudioRecord as floats, unprocessed where the phone can (no gain control, no noise suppression:
// what a level meter needs), else as for speech recognition (the least processed source otherwise). Every FRAME
// samples (25 ms): the RMS and the peak in dBFS and the spectrum in BANDS bands spaced logarithmically from LOW to
// HIGH Hz, from an FFT of the last FFT_SIZE samples, sent as "NoiseMeterLevels"; "NoiseMeterInputs" when an input
// comes or goes. A session's audio (record(path)): 16 bit mono WAV, written from the same samples; played back with
// MediaPlayer (play, pause, seek, "NoiseMeterPlayback" at its end). Saved (publish): moved into the phone's public
// Recordings folder through MediaStore, where the library finds it (local.ts: the Recordings source).

import android.content.ContentValues
import android.content.Context
import android.media.MediaScannerConnection
import android.os.Environment
import android.provider.MediaStore
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.MediaPlayer
import android.media.MediaRecorder
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Log
import com.facebook.react.ReactPackage
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.WritableMap
import com.facebook.react.modules.core.DeviceEventManagerModule
import com.facebook.react.uimanager.ViewManager
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.log10
import kotlin.math.max
import kotlin.math.pow
import kotlin.math.sin
import java.io.File
import java.io.RandomAccessFile
import java.nio.ByteBuffer
import java.nio.ByteOrder

class NoiseMeterModule(context: ReactApplicationContext) : ReactContextBaseJavaModule(context) {

    companion object {
        const val TAG = "NoiseMeter"
        const val FFT_SIZE = 4096
        const val BANDS = 48
        const val LOW = 25.0
        const val HIGH = 16000.0
        const val FLOOR = -120.0
        val OFFERED = setOf(
            AudioDeviceInfo.TYPE_BUILTIN_MIC, AudioDeviceInfo.TYPE_WIRED_HEADSET, AudioDeviceInfo.TYPE_USB_DEVICE,
            AudioDeviceInfo.TYPE_USB_HEADSET, AudioDeviceInfo.TYPE_BLUETOOTH_SCO, AudioDeviceInfo.TYPE_LINE_ANALOG,
            AudioDeviceInfo.TYPE_LINE_DIGITAL, 26 /* TYPE_BLE_HEADSET */, 22 /* TYPE_USB_ACCESSORY */,
        )
    }

    override fun getName() = "NoiseMeter"

    private val audio = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
    @Volatile private var running = false
    private var thread: Thread? = null
    private var callback: AudioDeviceCallback? = null
    @Volatile private var wav: RandomAccessFile? = null
    @Volatile private var wavBytes = 0L
    private var rate = 48000
    private var player: MediaPlayer? = null

    private fun label(device: AudioDeviceInfo): String {
        val product = device.productName?.toString()?.takeIf { it.isNotBlank() && it != Build.MODEL }
        val address = device.address?.takeIf { it.isNotBlank() && it.length < 16 }
        return when (device.type) {
            AudioDeviceInfo.TYPE_BUILTIN_MIC ->
                "Phone microphone" + (address?.let { " (${it.replaceFirstChar(Char::uppercase)})" } ?: "")
            AudioDeviceInfo.TYPE_WIRED_HEADSET -> "Headset microphone"
            AudioDeviceInfo.TYPE_BLUETOOTH_SCO, 26 -> "Bluetooth: ${product ?: "headset"}"
            AudioDeviceInfo.TYPE_USB_DEVICE, AudioDeviceInfo.TYPE_USB_HEADSET, 22 -> "USB: ${product ?: "microphone"}"
            else -> product ?: "Input ${device.id}"
        }
    }

    private fun kind(device: AudioDeviceInfo) = when (device.type) {
        AudioDeviceInfo.TYPE_BUILTIN_MIC -> "phone"
        AudioDeviceInfo.TYPE_WIRED_HEADSET, AudioDeviceInfo.TYPE_BLUETOOTH_SCO, 26 -> "headset"
        else -> "mic"
    }

    private fun inputList() = Arguments.createArray().apply {
        val seen = mutableSetOf<String>()
        for (device in audio.getDevices(AudioManager.GET_DEVICES_INPUTS)) {
            if (device.type !in OFFERED) continue
            var name = label(device)
            if (!seen.add(name)) name = "$name ${device.id}"
            pushMap(Arguments.createMap().apply {
                putInt("id", device.id)
                putString("name", name)
                putString("kind", kind(device))
            })
        }
    }

    @ReactMethod
    fun inputs(promise: Promise) {
        promise.resolve(inputList())
        if (callback == null) {
            val cb = object : AudioDeviceCallback() {
                override fun onAudioDevicesAdded(added: Array<out AudioDeviceInfo>) = changed()
                override fun onAudioDevicesRemoved(removed: Array<out AudioDeviceInfo>) = changed()
            }
            audio.registerAudioDeviceCallback(cb, Handler(Looper.getMainLooper()))
            callback = cb
        }
    }

    private fun changed() = emit("NoiseMeterInputs", Arguments.createMap().apply { putArray("inputs", inputList()) })

    private fun emit(event: String, data: WritableMap) {
        if (reactApplicationContext.hasActiveReactInstance()) {
            reactApplicationContext.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java).emit(event, data)
        }
    }

    // id: an input's (inputs()), -1: the system's choice
    @ReactMethod
    fun start(id: Double, promise: Promise) {
        stop()
        val unprocessed = audio.getProperty(AudioManager.PROPERTY_SUPPORT_AUDIO_SOURCE_UNPROCESSED) == "true"
        val source = if (unprocessed) MediaRecorder.AudioSource.UNPROCESSED else MediaRecorder.AudioSource.VOICE_RECOGNITION
        var record: AudioRecord? = null
        var rate = 0
        for (candidate in intArrayOf(48000, 44100)) {
            val minimum = AudioRecord.getMinBufferSize(candidate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_FLOAT)
            if (minimum <= 0) continue
            try {
                val made = AudioRecord(source, candidate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_FLOAT, max(minimum, candidate / 5 * 4))
                if (made.state == AudioRecord.STATE_INITIALIZED) {
                    record = made; rate = candidate; break
                }
                made.release()
            } catch (e: SecurityException) {
                promise.reject("permission", "no microphone permission"); return
            } catch (e: Exception) {
                Log.w(TAG, "AudioRecord at $candidate Hz: $e")
            }
        }
        if (record == null) {
            promise.reject("unavailable", "the microphone cannot be opened"); return
        }
        val wanted = audio.getDevices(AudioManager.GET_DEVICES_INPUTS).firstOrNull { it.id == id.toInt() }
        if (wanted != null) {
            if (wanted.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO && Build.VERSION.SDK_INT >= 31) {
                // a Bluetooth headset's microphone: its SCO link up, as a call's (the music profile has no mic)
                audio.availableCommunicationDevices.firstOrNull { it.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO }
                    ?.let { audio.setCommunicationDevice(it) }
            }
            record.preferredDevice = wanted
        }
        try {
            record.startRecording()
        } catch (e: Exception) {
            record.release()
            promise.reject("unavailable", "the microphone does not start: $e"); return
        }
        val routed = record.routedDevice
        Log.i(TAG, "measuring ${routed?.let { label(it) } ?: "the default input"} at $rate Hz, ${if (unprocessed) "unprocessed" else "voice recognition"} source")
        running = true
        val reading = record
        this.rate = rate
        thread = Thread({ loop(reading, rate) }, "NoiseMeter").apply { start() }
        promise.resolve(Arguments.createMap().apply {
            putInt("rate", rate)
            putBoolean("unprocessed", unprocessed)
            routed?.let { putInt("id", it.id); putString("name", label(it)) }
        })
    }

    @ReactMethod
    fun stop() {
        finishRecording()
        running = false
        thread?.join(500)
        thread = null
        if (Build.VERSION.SDK_INT >= 31) {
            try { audio.clearCommunicationDevice() } catch (e: Exception) {}
        }
    }

    // A WAV file of what is measured from now on (the measuring started: start())
    @ReactMethod
    fun record(path: String, promise: Promise) {
        finishRecording()
        try {
            File(path).parentFile?.mkdirs()
            val file = RandomAccessFile(path, "rw")
            file.setLength(0)
            file.write(ByteArray(44))
            wavBytes = 0
            wav = file
            promise.resolve(rate)
        } catch (e: Exception) {
            promise.reject("io", "cannot write $path: $e")
        }
    }

    // The WAV closed: its length (s)
    @ReactMethod
    fun stopRecording(promise: Promise) {
        promise.resolve(finishRecording())
    }

    @Synchronized
    private fun finishRecording(): Double {
        val file = wav ?: return 0.0
        wav = null
        val header = ByteBuffer.allocate(44).order(ByteOrder.LITTLE_ENDIAN).apply {
            put("RIFF".toByteArray()); putInt((36 + wavBytes).toInt()); put("WAVE".toByteArray())
            put("fmt ".toByteArray()); putInt(16); putShort(1); putShort(1); putInt(rate); putInt(rate * 2)
            putShort(2); putShort(16)
            put("data".toByteArray()); putInt(wavBytes.toInt())
        }
        try {
            file.seek(0)
            file.write(header.array())
            file.close()
        } catch (e: Exception) {
            Log.w(TAG, "closing the recording: $e")
        }
        return wavBytes / 2.0 / rate
    }

    @Synchronized
    private fun write(samples: FloatArray, count: Int) {
        val file = wav ?: return
        val bytes = ByteBuffer.allocate(count * 2).order(ByteOrder.LITTLE_ENDIAN)
        for (i in 0 until count) bytes.putShort((samples[i].coerceIn(-1f, 1f) * 32767).toInt().toShort())
        try {
            file.write(bytes.array())
            wavBytes += count * 2
        } catch (e: Exception) {
            Log.w(TAG, "recording: $e")
            wav = null
        }
    }

    @ReactMethod
    fun play(path: String, from: Double, promise: Promise) {
        Handler(Looper.getMainLooper()).post {
            try {
                if (player?.let { it.isPlaying || it.currentPosition > 0 } != true || playing != path) {
                    player?.release()
                    player = MediaPlayer().apply {
                        setDataSource(path)
                        prepare()
                        setOnCompletionListener { emit("NoiseMeterPlayback", Arguments.createMap().apply { putString("state", "ended") }) }
                    }
                    playing = path
                }
                player!!.seekTo((from * 1000).toInt())
                player!!.start()
                promise.resolve(player!!.duration / 1000.0)
            } catch (e: Exception) {
                promise.reject("play", "cannot play $path: $e")
            }
        }
    }

    private var playing: String? = null

    @ReactMethod
    fun pause() {
        Handler(Looper.getMainLooper()).post { player?.takeIf { it.isPlaying }?.pause() }
    }

    @ReactMethod
    fun stopPlayback() {
        Handler(Looper.getMainLooper()).post { player?.release(); player = null; playing = null }
    }

    // (s) where the playback is, -1 not playing
    @ReactMethod
    fun position(promise: Promise) {
        Handler(Looper.getMainLooper()).post {
            promise.resolve(player?.takeIf { it.isPlaying }?.let { it.currentPosition / 1000.0 } ?: -1.0)
        }
    }

    // The WAV at source moved to the public recordings, as name (with its extension) in their AG CuteMusic folder:
    // Recordings/AG CuteMusic/ (Android 12+), Music/Voice Recordings/AG CuteMusic/ before. Its id and path (as
    // MediaLibrary.tracks gives them: the folder from the storage's root, then the name)
    @ReactMethod
    fun publish(source: String, name: String, promise: Promise) {
        Thread {
            try {
                val folder = if (Build.VERSION.SDK_INT >= 31) "Recordings/AG CuteMusic/" else "Music/Voice Recordings/AG CuteMusic/"
                val input = File(source)
                if (Build.VERSION.SDK_INT >= 29) {
                    val resolver = reactApplicationContext.contentResolver
                    val values = ContentValues().apply {
                        put(MediaStore.Audio.Media.DISPLAY_NAME, name)
                        put(MediaStore.Audio.Media.MIME_TYPE, "audio/x-wav")
                        put(MediaStore.Audio.Media.RELATIVE_PATH, folder)
                        put(MediaStore.Audio.Media.IS_PENDING, 1)
                        if (Build.VERSION.SDK_INT >= 31) put(MediaStore.Audio.Media.IS_RECORDING, 1)
                    }
                    val uri = resolver.insert(MediaStore.Audio.Media.EXTERNAL_CONTENT_URI, values)
                        ?: throw Exception("MediaStore refused $folder$name")
                    resolver.openOutputStream(uri)!!.use { out -> input.inputStream().use { it.copyTo(out) } }
                    resolver.update(uri, ContentValues().apply { put(MediaStore.Audio.Media.IS_PENDING, 0) }, null, null)
                    // its name as MediaStore made it (" (1)" added when taken)
                    var shown = name
                    resolver.query(uri, arrayOf(MediaStore.Audio.Media.DISPLAY_NAME), null, null, null)?.use {
                        if (it.moveToFirst()) shown = it.getString(0) ?: name
                    }
                    input.delete()
                    promise.resolve(Arguments.createMap().apply {
                        putDouble("id", uri.lastPathSegment?.toDoubleOrNull() ?: 0.0)
                        putString("path", folder + shown)
                    })
                } else {
                    @Suppress("DEPRECATION")
                    val dir = File(Environment.getExternalStorageDirectory(), folder)
                    dir.mkdirs()
                    val target = File(dir, name)
                    input.copyTo(target, overwrite = false)
                    input.delete()
                    MediaScannerConnection.scanFile(reactApplicationContext, arrayOf(target.path), arrayOf("audio/x-wav")) { _, uri ->
                        promise.resolve(Arguments.createMap().apply {
                            putDouble("id", uri?.lastPathSegment?.toDoubleOrNull() ?: 0.0)
                            putString("path", folder + name)
                        })
                    }
                }
            } catch (e: Exception) {
                Log.w(TAG, "publishing $name: $e")
                promise.reject("publish", "cannot save $name: ${e.message}")
            }
        }.start()
    }

    // (NativeEventEmitter's)
    @ReactMethod fun addListener(eventName: String) {}
    @ReactMethod fun removeListeners(count: Double) {}

    override fun invalidate() {
        stop()
        stopPlayback()
        callback?.let { audio.unregisterAudioDeviceCallback(it) }
        callback = null
        super.invalidate()
    }

    private fun loop(record: AudioRecord, rate: Int) {
        val frame = rate / 40
        val buffer = FloatArray(frame)
        val ring = FloatArray(FFT_SIZE)
        var at = 0
        val window = FloatArray(FFT_SIZE) { (0.5 - 0.5 * cos(2 * PI * it / (FFT_SIZE - 1))).toFloat() }
        val re = DoubleArray(FFT_SIZE)
        val im = DoubleArray(FFT_SIZE)
        val edges = DoubleArray(BANDS + 1) { LOW * (HIGH / LOW).pow(it.toDouble() / BANDS) }
        val binWidth = rate.toDouble() / FFT_SIZE
        val norm = 16.0 / (1.5 * FFT_SIZE.toDouble() * FFT_SIZE)    // a full scale sine: 0 dB in its band (Hann)
        try {
            while (running) {
                val read = record.read(buffer, 0, frame, AudioRecord.READ_BLOCKING)
                if (read <= 0) continue
                write(buffer, read)
                var sum = 0.0
                var peak = 0.0
                for (i in 0 until read) {
                    val v = buffer[i].toDouble()
                    sum += v * v
                    peak = max(peak, abs(v))
                    ring[at] = buffer[i]
                    at = (at + 1) % FFT_SIZE
                }
                for (i in 0 until FFT_SIZE) {
                    re[i] = (ring[(at + i) % FFT_SIZE] * window[i]).toDouble()
                    im[i] = 0.0
                }
                fft(re, im)
                val bands = Arguments.createArray()
                for (b in 0 until BANDS) {
                    val first = (edges[b] / binWidth).toInt()
                    val last = max(first, (edges[b + 1] / binWidth).toInt() - 1)
                    var power = 0.0
                    for (k in first..minOf(last, FFT_SIZE / 2 - 1)) power += re[k] * re[k] + im[k] * im[k]
                    bands.pushDouble(db(power * norm, 10.0))
                }
                emit("NoiseMeterLevels", Arguments.createMap().apply {
                    putDouble("rms", db(sum / read, 10.0))
                    putDouble("peak", db(peak, 20.0))
                    putArray("bands", bands)
                    putDouble("low", LOW)
                    putDouble("high", HIGH)
                })
            }
        } finally {
            record.stop()
            record.release()
        }
    }

    private fun db(value: Double, factor: Double) = if (value > 0) max(FLOOR, factor * log10(value)) else FLOOR

    // in place, radix 2
    private fun fft(re: DoubleArray, im: DoubleArray) {
        val n = re.size
        var j = 0
        for (i in 1 until n) {
            var bit = n shr 1
            while (j and bit != 0) { j = j xor bit; bit = bit shr 1 }
            j = j xor bit
            if (i < j) {
                var t = re[i]; re[i] = re[j]; re[j] = t
                t = im[i]; im[i] = im[j]; im[j] = t
            }
        }
        var size = 2
        while (size <= n) {
            val angle = -2 * PI / size
            val wr = cos(angle); val wi = sin(angle)
            var start = 0
            while (start < n) {
                var cr = 1.0; var ci = 0.0
                for (k in 0 until size / 2) {
                    val a = start + k; val b = a + size / 2
                    val tr = re[b] * cr - im[b] * ci
                    val ti = re[b] * ci + im[b] * cr
                    re[b] = re[a] - tr; im[b] = im[a] - ti
                    re[a] += tr; im[a] += ti
                    val next = cr * wr - ci * wi
                    ci = cr * wi + ci * wr; cr = next
                }
                start += size
            }
            size = size shl 1
        }
    }
}

class NoiseMeterPackage : ReactPackage {
    override fun createNativeModules(context: ReactApplicationContext): List<NativeModule> = listOf(NoiseMeterModule(context))

    override fun createViewManagers(context: ReactApplicationContext): List<ViewManager<*, *>> = emptyList()
}
