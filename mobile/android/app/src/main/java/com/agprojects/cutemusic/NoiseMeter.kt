package com.agprojects.cutemusic

// The Recorder's microphone (src/recorder.ts). The inputs Android offers (the phone's microphones, a headset's, a USB
// one); one read with AudioRecord as floats, as the Recorder's profile wants it (start's options):
//   voice     Android's microphone source: its gain control and noise suppression, for speech
//   loudest, quietest, nature
//             unprocessed where the phone can (no gain control, no noise suppression: what a level meter and a
//             field recording need), else as for speech recognition (the least processed source otherwise)
//   stereo    two channels where the input has them (nature), else one
// BOTH (an input id of its own, "Both phone microphones"): the phone's built-in microphones together, as one
// stereo stream (unprocessed where it can, else the camcorder's source: the ones that give the two mics apart), each
// channel's level sent; "same" in the levels when the two sides are one microphone twice (the phone gives no stereo)
//   lowCut    a 2nd order high-pass at LOW_CUT Hz (wind, handling), before everything else
// Every 25 ms: the RMS (each channel's) and the peak in dBFS and the spectrum (of their mix) in BANDS bands spaced
// logarithmically from LOW to HIGH Hz, from an FFT of the last FFT_SIZE samples, sent as "NoiseMeterLevels";
// "NoiseMeterInputs" when an input comes or goes.
// Silenced (record's silence): Do Not Disturb on, alarms only, while it records (calls, notifications and vibration
// not in the recording), the phone's own setting back when it stops; once the user has given the app Do Not Disturb
// access (askDnd: Android's page for it). Android 15+: an automatic rule of the app's, not the user's own setting.
// Recording (record(path, format)): the same samples written as 16 bit WAV ("wav"), 24 bit WAV ("wav24": nature,
// what a quiet microphone gives below 16 bits' -96 dBFS kept), or AAC in an MP4 (.m4a: voice), the
// last PREROLL seconds measured before it first (what was heard before Record was pressed), while
// RecorderService keeps the app running with the screen off. Every CHECKPOINT seconds what is recorded so far is made
// good on the storage, should the app crash or the phone go off: a WAV's header told its length; AAC also written as
// it comes as ADTS (audio.aac beside the .m4a, which has no index until it is closed: useless before), removed once
// the .m4a is whole. recover(path): the file made whole again from those, at the next start. Saved (publish): moved into the phone's public
// Recordings folder through MediaStore, where the library finds it (local.ts: the Recordings source). Played back
// (play: a path or a content:// URI) with MediaPlayer, "NoiseMeterPlayback" at its end.
// Monitor (monitor(id)): what is measured also played, as it comes, on an output (a headset: wired, USB, Bluetooth),
// an AudioTrack in low latency mode fed from the reading loop in MONITOR_READ ms reads (the levels still every 25
// ms); never the phone's speaker or earpiece (the microphone would howl). An input that monitors itself in hardware
// (a USB mic's headphone jack: a Yeti) needs none.

import android.app.NotificationManager
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.media.AudioAttributes
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.AudioTrack
import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaExtractor
import android.media.MediaFormat
import android.media.MediaMuxer
import android.media.MediaPlayer
import android.media.MediaRecorder
import android.media.MediaScannerConnection
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.provider.MediaStore
import android.provider.Settings
import android.util.Log
import com.facebook.react.ReactPackage
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableMap
import com.facebook.react.bridge.WritableMap
import com.facebook.react.modules.core.DeviceEventManagerModule
import com.facebook.react.uimanager.ViewManager
import java.io.File
import java.io.FileOutputStream
import java.io.RandomAccessFile
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.log10
import kotlin.math.max
import kotlin.math.min
import kotlin.math.pow
import kotlin.math.sin
import kotlin.math.sqrt

class NoiseMeterModule(context: ReactApplicationContext) : ReactContextBaseJavaModule(context) {

    companion object {
        const val TAG = "NoiseMeter"
        const val FFT_SIZE = 4096
        const val BANDS = 48
        const val LOW = 25.0
        const val HIGH = 16000.0
        const val LOW_CUT = 90.0
        const val PREROLL = 30.0     // s heard before Record is pressed, kept and written first
        const val FLOOR = -120.0
        const val CHECKPOINT = 10.0  // s of recording between two
        const val GOOD_PLACE = 25f       // m: a fix good enough to stop at
        const val FRESH_PLACE = 60000L   // ms: a fix this old is where the phone is
        const val WAIT_PLACE = 30000L    // ms
        const val BOTH = -2             // the input id of the built-in microphones together
        const val MONITOR_READ = 5      // ms a read while monitoring (25 otherwise): what the monitor adds, at least
        val MONITORS = setOf(
            AudioDeviceInfo.TYPE_WIRED_HEADSET, AudioDeviceInfo.TYPE_WIRED_HEADPHONES, AudioDeviceInfo.TYPE_USB_DEVICE,
            AudioDeviceInfo.TYPE_USB_HEADSET, 22 /* TYPE_USB_ACCESSORY */, AudioDeviceInfo.TYPE_BLUETOOTH_A2DP,
            26 /* TYPE_BLE_HEADSET */, AudioDeviceInfo.TYPE_LINE_ANALOG, AudioDeviceInfo.TYPE_LINE_DIGITAL,
        )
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
    private var rate = 48000
    private var channels = 1
    private val main = Handler(Looper.getMainLooper())

    // Inputs

    private fun label(device: AudioDeviceInfo): String {
        val product = device.productName?.toString()?.takeIf { it.isNotBlank() && it != Build.MODEL }
        val address = device.address?.takeIf { it.isNotBlank() && it.length < 16 }
        return when (device.type) {
            // where it is on the phone, as Android tells it ("bottom", "back"): "Bottom microphone"
            AudioDeviceInfo.TYPE_BUILTIN_MIC ->
                address?.let { "${it.replaceFirstChar(Char::uppercase)} microphone" } ?: "Phone microphone"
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
        val devices = audio.getDevices(AudioManager.GET_DEVICES_INPUTS)
        if (devices.count { it.type == AudioDeviceInfo.TYPE_BUILTIN_MIC } >= 2 ||
                devices.any { it.type == AudioDeviceInfo.TYPE_BUILTIN_MIC && (it.channelCounts.maxOrNull() ?: 1) >= 2 }) {
            pushMap(Arguments.createMap().apply {
                putInt("id", BOTH)
                putString("name", "Both phone microphones")
                putString("kind", "phone")
                putInt("channels", 2)
            })
        }
        for (device in devices) {
            if (device.type !in OFFERED) continue
            var name = label(device)
            if (!seen.add(name)) name = "$name ${device.id}"
            pushMap(Arguments.createMap().apply {
                putInt("id", device.id)
                putString("name", name)
                putString("kind", kind(device))
                putInt("channels", device.channelCounts.maxOrNull() ?: 1)
            })
        }
    }

    private fun outputLabel(device: AudioDeviceInfo): String {
        val product = device.productName?.toString()?.takeIf { it.isNotBlank() && it != Build.MODEL }
        return when (device.type) {
            AudioDeviceInfo.TYPE_WIRED_HEADSET, AudioDeviceInfo.TYPE_WIRED_HEADPHONES -> "Wired headphones"
            AudioDeviceInfo.TYPE_BLUETOOTH_A2DP, 26 -> "Bluetooth: ${product ?: "headphones"}"
            AudioDeviceInfo.TYPE_USB_DEVICE, AudioDeviceInfo.TYPE_USB_HEADSET, 22 -> "USB: ${product ?: "headphones"}"
            AudioDeviceInfo.TYPE_LINE_ANALOG -> "Line out"
            AudioDeviceInfo.TYPE_LINE_DIGITAL -> "Digital out"
            else -> product ?: "Output ${device.id}"
        }
    }

    private fun outputList() = Arguments.createArray().apply {
        val seen = mutableSetOf<String>()
        for (device in audio.getDevices(AudioManager.GET_DEVICES_OUTPUTS)) {
            if (device.type !in MONITORS) continue
            var name = outputLabel(device)
            if (!seen.add(name)) name = "$name ${device.id}"
            pushMap(Arguments.createMap().apply {
                putInt("id", device.id)
                putString("name", name)
                putBoolean("delayed", device.type == AudioDeviceInfo.TYPE_BLUETOOTH_A2DP || device.type == 26)
            })
        }
    }

    @ReactMethod
    fun outputs(promise: Promise) {
        promise.resolve(outputList())
    }

    // Monitor

    @Volatile private var monitorId = -1        // the output monitored on (an outputs() id), -1: none
    @Volatile private var monitorVolume = 1.0f

    // what is measured played on the output id (outputs()), -1: not; at volume (0 to 1)
    @ReactMethod
    fun monitor(id: Double, volume: Double) {
        monitorVolume = volume.toFloat().coerceIn(0f, 1f)
        if (monitorId != id.toInt()) {
            monitorId = id.toInt()
            Log.i(TAG, if (monitorId < 0) "monitor off" else "monitor on output $monitorId")
        }
    }

    private class Monitor(val id: Int, val track: AudioTrack)

    private fun openMonitor(id: Int, rate: Int, channels: Int): Monitor? {
        val device = audio.getDevices(AudioManager.GET_DEVICES_OUTPUTS).firstOrNull { it.id == id && it.type in MONITORS }
        if (device == null) {
            Log.w(TAG, "monitor: no output $id (unplugged?)")
            return null
        }
        return try {
            val mask = if (channels == 2) AudioFormat.CHANNEL_OUT_STEREO else AudioFormat.CHANNEL_OUT_MONO
            val minimum = AudioTrack.getMinBufferSize(rate, mask, AudioFormat.ENCODING_PCM_FLOAT)
            val track = AudioTrack.Builder()
                .setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA)
                    .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC).build())
                .setAudioFormat(AudioFormat.Builder().setEncoding(AudioFormat.ENCODING_PCM_FLOAT).setSampleRate(rate)
                    .setChannelMask(mask).build())
                .setBufferSizeInBytes(max(minimum, 0))
                .setTransferMode(AudioTrack.MODE_STREAM)
                .apply { if (Build.VERSION.SDK_INT >= 26) setPerformanceMode(AudioTrack.PERFORMANCE_MODE_LOW_LATENCY) }
                .build()
            track.preferredDevice = device
            track.setVolume(monitorVolume)
            track.play()
            Log.i(TAG, "monitoring on ${outputLabel(device)} at $rate Hz, $channels channel(s), track buffer " +
                "${track.bufferSizeInFrames * 1000 / rate} ms")
            Monitor(id, track)
        } catch (e: Exception) {
            Log.w(TAG, "monitor on output $id: $e")
            null
        }
    }

    private fun closeMonitor(monitor: Monitor?) {
        monitor ?: return
        try { monitor.track.pause(); monitor.track.flush(); monitor.track.release() } catch (e: Exception) {}
    }

    @ReactMethod
    fun inputs(promise: Promise) {
        promise.resolve(inputList())
        if (callback == null) {
            val cb = object : AudioDeviceCallback() {
                override fun onAudioDevicesAdded(added: Array<out AudioDeviceInfo>) = changed()
                override fun onAudioDevicesRemoved(removed: Array<out AudioDeviceInfo>) = changed()
            }
            audio.registerAudioDeviceCallback(cb, main)
            callback = cb
        }
    }

    private fun changed() = emit("NoiseMeterInputs", Arguments.createMap().apply {
        putArray("inputs", inputList())
        putArray("outputs", outputList())
    })

    private fun emit(event: String, data: WritableMap) {
        if (reactApplicationContext.hasActiveReactInstance()) {
            reactApplicationContext.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java).emit(event, data)
        }
    }

    // Measuring

    // id: an input's (inputs()), -1: the system's choice; options: profile, stereo, lowCut
    @ReactMethod
    fun start(id: Double, options: ReadableMap?, promise: Promise) {
        stop()
        val profile = options?.takeIf { it.hasKey("profile") }?.getString("profile") ?: "loudest"
        val both = id.toInt() == BOTH
        val stereo = both || (options?.takeIf { it.hasKey("stereo") }?.getBoolean("stereo") ?: false)
        val lowCut = options?.takeIf { it.hasKey("lowCut") }?.getBoolean("lowCut") ?: false
        val canUnprocessed = audio.getProperty(AudioManager.PROPERTY_SUPPORT_AUDIO_SOURCE_UNPROCESSED) == "true"
        val unprocessed = (both || profile != "voice") && canUnprocessed
        val source = when {
            both && unprocessed -> MediaRecorder.AudioSource.UNPROCESSED
            both -> MediaRecorder.AudioSource.CAMCORDER        // the two mics apart (MIC, voice: processed to one)
            profile == "voice" -> MediaRecorder.AudioSource.MIC
            unprocessed -> MediaRecorder.AudioSource.UNPROCESSED
            else -> MediaRecorder.AudioSource.VOICE_RECOGNITION
        }
        var record: AudioRecord? = null
        var opened = 0
        var count = 1
        loop@ for (wanted in if (stereo) intArrayOf(2, 1) else intArrayOf(1)) {
            val mask = if (wanted == 2) AudioFormat.CHANNEL_IN_STEREO else AudioFormat.CHANNEL_IN_MONO
            for (candidate in intArrayOf(48000, 44100)) {
                val minimum = AudioRecord.getMinBufferSize(candidate, mask, AudioFormat.ENCODING_PCM_FLOAT)
                if (minimum <= 0) continue
                try {
                    val made = AudioRecord(source, candidate, mask, AudioFormat.ENCODING_PCM_FLOAT, max(minimum, candidate / 5 * 4 * wanted))
                    if (made.state == AudioRecord.STATE_INITIALIZED) {
                        record = made; opened = candidate; count = wanted; break@loop
                    }
                    made.release()
                } catch (e: SecurityException) {
                    promise.reject("permission", "no microphone permission"); return
                } catch (e: Exception) {
                    Log.w(TAG, "AudioRecord at $candidate Hz, $wanted channel(s): $e")
                }
            }
        }
        if (record == null) {
            promise.reject("unavailable", "the microphone cannot be opened"); return
        }
        // both: kept on the phone's own mics (a USB or wired one plugged in would be Android's choice otherwise)
        val wanted = audio.getDevices(AudioManager.GET_DEVICES_INPUTS).firstOrNull {
            if (both) it.type == AudioDeviceInfo.TYPE_BUILTIN_MIC else it.id == id.toInt()
        }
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
        Log.i(TAG, "measuring ${routed?.let { label(it) } ?: "the default input"} at $opened Hz, $count channel(s), " +
            "$profile: ${if (profile == "voice") "processed" else if (unprocessed) "unprocessed" else "voice recognition"} source" +
            if (lowCut) ", low cut" else "")
        rate = opened
        channels = count
        synchronized(this) {
            preroll = FloatArray((PREROLL * opened).toInt() * count)
            prerollAt = 0
            prerollFilled = 0
        }
        running = true
        val reading = record
        thread = Thread({ loop(reading, opened, count, lowCut) }, "NoiseMeter").apply { start() }
        promise.resolve(Arguments.createMap().apply {
            putInt("rate", opened)
            putInt("channels", count)
            putBoolean("unprocessed", unprocessed)
            putBoolean("both", both)
            if (both) {
                putString("name", if (count == 2) "Both phone microphones" else "Phone microphone (no stereo here)")
            } else {
                routed?.let { putInt("id", it.id); putString("name", label(it)) }
            }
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

    // A high-pass biquad (RBJ), one state a channel
    private class HighPass(rate: Int, frequency: Double, channels: Int) {
        private val b0: Double; private val b1: Double; private val b2: Double
        private val a1: Double; private val a2: Double
        private val x1 = DoubleArray(channels); private val x2 = DoubleArray(channels)
        private val y1 = DoubleArray(channels); private val y2 = DoubleArray(channels)
        init {
            val w = 2 * PI * frequency / rate
            val alpha = sin(w) / (2 * sqrt(0.5))
            val a0 = 1 + alpha
            b0 = (1 + cos(w)) / 2 / a0; b1 = -(1 + cos(w)) / a0; b2 = b0
            a1 = -2 * cos(w) / a0; a2 = (1 - alpha) / a0
        }
        fun apply(x: Double, c: Int): Double {
            val y = b0 * x + b1 * x1[c] + b2 * x2[c] - a1 * y1[c] - a2 * y2[c]
            x2[c] = x1[c]; x1[c] = x; y2[c] = y1[c]; y1[c] = y
            return y
        }
    }

    private fun loop(record: AudioRecord, rate: Int, channels: Int, lowCut: Boolean) {
        val frames = rate / 40      // a level frame (25 ms)
        val small = rate * MONITOR_READ / 1000      // a read while monitoring
        val buffer = FloatArray(frames * channels)
        var monitor: Monitor? = null
        var failedId = -1       // an output that would not open: not tried again until another is chosen
        var accumulated = 0     // samples a channel in this level frame so far
        val ring = FloatArray(FFT_SIZE)
        var at = 0
        val window = DoubleArray(FFT_SIZE) { 0.5 - 0.5 * cos(2 * PI * it / (FFT_SIZE - 1)) }
        val re = DoubleArray(FFT_SIZE)
        val im = DoubleArray(FFT_SIZE)
        val edges = DoubleArray(BANDS + 1) { LOW * (HIGH / LOW).pow(it.toDouble() / BANDS) }
        val binWidth = rate.toDouble() / FFT_SIZE
        val norm = 16.0 / (1.5 * FFT_SIZE.toDouble() * FFT_SIZE)    // a full scale sine: 0 dB in its band (Hann)
        val filter = if (lowCut) HighPass(rate, LOW_CUT, channels) else null
        val sums = DoubleArray(channels)
        try {
            var peak = 0.0
            var apart = 0.0     // two channels: their difference's energy (none: one microphone twice)
            while (running) {
                val wantedMonitor = monitorId
                if (monitor?.id != wantedMonitor) {
                    closeMonitor(monitor)
                    monitor = if (wantedMonitor >= 0 && wantedMonitor != failedId) openMonitor(wantedMonitor, rate, channels) else null
                    failedId = if (wantedMonitor >= 0 && monitor == null) wantedMonitor else -1
                    if (wantedMonitor < 0) failedId = -1
                }
                val asked = (if (monitor != null) small else frames) * channels
                val read = record.read(buffer, 0, asked, AudioRecord.READ_BLOCKING)
                if (read <= 0) continue
                val count = read / channels
                if (accumulated == 0) {
                    sums.fill(0.0)
                    peak = 0.0
                    apart = 0.0
                }
                for (i in 0 until count) {
                    var mix = 0.0
                    for (c in 0 until channels) {
                        var v = buffer[i * channels + c].toDouble()
                        if (filter != null) {
                            v = filter.apply(v, c)
                            buffer[i * channels + c] = v.toFloat()
                        }
                        sums[c] += v * v
                        peak = max(peak, abs(v))
                        mix += v
                    }
                    if (channels == 2) {
                        val d = buffer[i * 2].toDouble() - buffer[i * 2 + 1].toDouble()
                        apart += d * d
                    }
                    ring[at] = (mix / channels).toFloat()
                    at = (at + 1) % FFT_SIZE
                }
                write(buffer, count * channels)
                monitor?.let { m ->
                    // written without waiting into a track of the smallest buffer: what does not fit (a hiccup piled
                    // up) is dropped, never heard later and later
                    m.track.setVolume(monitorVolume)
                    val wrote = m.track.write(buffer, 0, count * channels, AudioTrack.WRITE_NON_BLOCKING)
                    if (wrote < 0) {
                        Log.w(TAG, "monitor: write $wrote, closed")
                        closeMonitor(m)
                        monitor = null
                        failedId = m.id
                    }
                }
                accumulated += count
                if (accumulated < frames) continue
                val levelCount = accumulated
                accumulated = 0
                for (i in 0 until FFT_SIZE) {
                    re[i] = ring[(at + i) % FFT_SIZE] * window[i]
                    im[i] = 0.0
                }
                fft(re, im)
                val bands = Arguments.createArray()
                for (b in 0 until BANDS) {
                    val first = (edges[b] / binWidth).toInt()
                    val last = max(first, (edges[b + 1] / binWidth).toInt() - 1)
                    var power = 0.0
                    for (k in first..min(last, FFT_SIZE / 2 - 1)) power += re[k] * re[k] + im[k] * im[k]
                    bands.pushDouble(db(power * norm, 10.0))
                }
                val each = Arguments.createArray()
                var total = 0.0
                for (c in 0 until channels) {
                    each.pushDouble(db(sums[c] / levelCount, 10.0))
                    total += sums[c] / levelCount
                }
                emit("NoiseMeterLevels", Arguments.createMap().apply {
                    putDouble("rms", db(total / channels, 10.0))
                    putArray("channels", each)
                    if (channels == 2) putBoolean("same", apart <= 1e-9 * (sums[0] + sums[1]) + 1e-20)
                    putDouble("peak", db(peak, 20.0))
                    putArray("bands", bands)
                    putDouble("low", LOW)
                    putDouble("high", HIGH)
                })
            }
        } finally {
            closeMonitor(monitor)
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

    // Recording

    @Volatile private var wav: RandomAccessFile? = null
    @Volatile private var aac: Aac? = null
    @Volatile private var written = 0L      // samples a channel
    // the last PREROLL seconds measured, as measured (floats, interleaved), a ring (prerollAt: the next written)
    private var preroll = FloatArray(0)
    @Volatile private var sampleBytes = 2       // the WAV's: 2 (16 bit), 3 (24 bit)

    // samples as little-endian PCM of bytes (2: 16 bit, 3: 24 bit) a sample
    private fun pcm(count: Int, bytes: Int, sample: (Int) -> Float): ByteArray {
        val out = ByteArray(count * bytes)
        var at = 0
        for (i in 0 until count) {
            val v = sample(i).coerceIn(-1f, 1f)
            if (bytes == 3) {
                val x = (v * 8388607f).toInt()
                out[at] = x.toByte(); out[at + 1] = (x shr 8).toByte(); out[at + 2] = (x shr 16).toByte()
            } else {
                val x = (v * 32767f).toInt()
                out[at] = x.toByte(); out[at + 1] = (x shr 8).toByte()
            }
            at += bytes
        }
        return out
    }
    private var prerollAt = 0
    private var prerollFilled = 0

    // Do Not Disturb

    private val notifications = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    private var silencedFrom: Int? = null       // the interruption filter before it was silenced

    @ReactMethod
    fun dndAllowed(promise: Promise) {
        promise.resolve(notifications.isNotificationPolicyAccessGranted)
    }

    @ReactMethod
    fun askDnd() {
        try {
            reactApplicationContext.startActivity(
                Intent(Settings.ACTION_NOTIFICATION_POLICY_ACCESS_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        } catch (e: Exception) {
            Log.w(TAG, "Do Not Disturb access settings: $e")
        }
    }

    private fun silence() {
        if (silencedFrom != null) return
        if (!notifications.isNotificationPolicyAccessGranted) {
            Log.i(TAG, "not silenced: no Do Not Disturb access")
            return
        }
        try {
            silencedFrom = notifications.currentInterruptionFilter
            notifications.setInterruptionFilter(NotificationManager.INTERRUPTION_FILTER_ALARMS)
            Log.i(TAG, "silenced: Do Not Disturb (alarms only), was filter $silencedFrom")
        } catch (e: Exception) {
            silencedFrom = null
            Log.w(TAG, "silencing: $e")
        }
    }

    private fun unsilence() {
        val was = silencedFrom ?: return
        silencedFrom = null
        try {
            notifications.setInterruptionFilter(was)
            Log.i(TAG, "Do Not Disturb back to filter $was")
        } catch (e: Exception) {
            Log.w(TAG, "unsilencing: $e")
        }
    }

    // What is measured from now on into path: format "wav", "wav24" or "aac" (an MP4: .m4a); the app kept running
    // (RecorderService) until it stops; silent: the phone in Do Not Disturb meanwhile
    @ReactMethod
    fun record(path: String, format: String, silent: Boolean, promise: Promise) {
        finishRecording()
        try {
            File(path).parentFile?.mkdirs()
            var before = 0.0
            synchronized(this) {
                written = 0
                checked = 0
                sampleBytes = if (format == "wav24") 3 else 2
                if (format == "aac") {
                    aac = Aac(path, File(adtsOf(path)), rate, channels)
                } else {
                    val file = RandomAccessFile(path, "rw")
                    file.setLength(0)
                    file.write(wavHeader(0, sampleBytes, channels, rate))
                    wav = file
                }
                // what was heard just before, first
                if (prerollFilled > 0) {
                    val size = preroll.size
                    val start = (prerollAt - prerollFilled + size) % size
                    val ring = preroll
                    wav?.write(pcm(prerollFilled, sampleBytes) { ring[(start + it) % size] })
                    aac?.encode(pcm(prerollFilled, 2) { ring[(start + it) % size] })
                    written += prerollFilled / channels
                    before = (prerollFilled / channels).toDouble() / rate
                }
            }
            RecorderService.start(reactApplicationContext)
            if (silent) silence()
            promise.resolve(Arguments.createMap().apply {
                putInt("rate", rate)
                putInt("channels", channels)
                putDouble("preroll", before)
            })
        } catch (e: Exception) {
            promise.reject("io", "cannot write $path: $e")
        }
    }

    // The recording closed: its length (s)
    @ReactMethod
    fun stopRecording(promise: Promise) {
        promise.resolve(finishRecording())
    }

    @Synchronized
    private fun finishRecording(): Double {
        val file = wav
        val encoder = aac
        if (file == null && encoder == null) return 0.0
        wav = null
        aac = null
        RecorderService.stop(reactApplicationContext)
        unsilence()
        val seconds = written.toDouble() / rate
        try {
            if (file != null) {
                file.seek(0)
                file.write(wavHeader(written * sampleBytes * channels, sampleBytes, channels, rate))
                file.close()
            }
            encoder?.finish()
        } catch (e: Exception) {
            Log.w(TAG, "closing the recording: $e")
            if (encoder != null) {
                try { recoverAac(File(encoder.path)) } catch (e: Exception) { Log.w(TAG, "not recovered: $e") }
            }
        }
        return seconds
    }

    private fun wavHeader(bytes: Long, sampleBytes: Int, channels: Int, rate: Int): ByteArray {
        val block = sampleBytes * channels
        return ByteBuffer.allocate(44).order(ByteOrder.LITTLE_ENDIAN).apply {
            put("RIFF".toByteArray()); putInt((36 + bytes).toInt()); put("WAVE".toByteArray())
            put("fmt ".toByteArray()); putInt(16); putShort(1); putShort(channels.toShort()); putInt(rate)
            putInt(rate * block); putShort(block.toShort()); putShort((sampleBytes * 8).toShort())
            put("data".toByteArray()); putInt(bytes.toInt())
        }.array()
    }

    @Volatile private var checked = 0L      // samples a channel at the last checkpoint

    // What is recorded so far, good on the storage (@Synchronized held; the storage waited for in a thread of its own:
    // the microphone's samples do not wait)
    private fun checkpoint() {
        if (written - checked < CHECKPOINT * rate) return
        checked = written
        val file = wav
        val encoder = aac
        if (file != null) {
            file.seek(0)
            file.write(wavHeader(written * sampleBytes * channels, sampleBytes, channels, rate))
            file.seek(file.length())
        }
        Thread {
            try {
                file?.fd?.sync()
                encoder?.sync()
            } catch (e: Exception) {
                // (closed meanwhile)
            }
        }.start()
    }

    // A recording the app did not close (a crash) made whole at path: a WAV's header after its real length, an .m4a
    // from the ADTS beside it. Its length (s); 0: nothing in it. Rejected: not readable, left as it is
    @ReactMethod
    fun recover(path: String, promise: Promise) {
        Thread {
            try {
                val file = File(path)
                promise.resolve(if (path.endsWith(".m4a")) recoverAac(file) else recoverWav(file))
            } catch (e: Exception) {
                Log.w(TAG, "recovering $path: $e")
                promise.reject("recover", "cannot recover $path: $e")
            }
        }.start()
    }

    private fun recoverWav(file: File): Double {
        if (file.length() <= 44) return 0.0
        return RandomAccessFile(file, "rw").use {
            val header = ByteArray(44)
            it.readFully(header)
            if (String(header, 0, 4) != "RIFF") throw Exception("no header")
            val format = ByteBuffer.wrap(header).order(ByteOrder.LITTLE_ENDIAN)
            val channels = format.getShort(22).toInt()
            val rate = format.getInt(24)
            val block = format.getShort(32).toInt()
            val frames = (it.length() - 44) / block
            it.setLength(44 + frames * block)
            it.seek(0)
            it.write(wavHeader(frames * block, block / channels, channels, rate))
            frames.toDouble() / rate
        }
    }

    private fun recoverAac(file: File): Double {
        val safe = File(adtsOf(file.path))
        if (!safe.exists()) return if (file.exists()) lengthOf(file) else 0.0      // (closed as it should)
        if (safe.length() == 0L) return 0.0
        val out = File(file.path + ".recovered")
        val extractor = MediaExtractor()
        var last = 0L
        try {
            extractor.setDataSource(safe.path)
            extractor.selectTrack(0)
            val muxer = MediaMuxer(out.path, MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4)
            val track = muxer.addTrack(extractor.getTrackFormat(0))
            muxer.start()
            val buffer = ByteBuffer.allocate(256 * 1024)
            val info = MediaCodec.BufferInfo()
            while (true) {
                val size = extractor.readSampleData(buffer, 0)
                if (size < 0) break
                last = extractor.sampleTime
                info.set(0, size, last, MediaCodec.BUFFER_FLAG_KEY_FRAME)
                muxer.writeSampleData(track, buffer, info)
                extractor.advance()
            }
            muxer.stop()
            muxer.release()
        } finally {
            extractor.release()
        }
        file.delete()
        if (!out.renameTo(file)) throw Exception("cannot replace ${file.name}")
        safe.delete()
        return last / 1_000_000.0
    }

    private fun lengthOf(file: File): Double {
        val extractor = MediaExtractor()
        try {
            extractor.setDataSource(file.path)
            return extractor.getTrackFormat(0).getLong(MediaFormat.KEY_DURATION) / 1_000_000.0
        } finally {
            extractor.release()
        }
    }

    @Synchronized
    private fun write(samples: FloatArray, count: Int) {
        val size = preroll.size
        if (wav == null && aac == null) {
            // not recording: kept for the next recording's start
            for (i in 0 until count) {
                if (size == 0) break
                preroll[prerollAt] = samples[i]
                prerollAt = (prerollAt + 1) % size
            }
            prerollFilled = min(size, prerollFilled + count)
            return
        }
        prerollFilled = 0       // (recording: the next one starts from what comes after it)
        try {
            wav?.write(pcm(count, sampleBytes) { samples[it] })
            aac?.encode(pcm(count, 2) { samples[it] })
            written += count / channels
            checkpoint()
        } catch (e: Exception) {
            Log.w(TAG, "recording: $e")
            wav = null
            aac = null
        }
    }

    private fun adtsOf(path: String) = path.removeSuffix(".m4a") + ".aac"

    // AAC LC in an MP4, from 16 bit PCM; each of its frames in safe too, as ADTS (whole at any moment), until finished
    private class Aac(val path: String, private val safe: File, private val rate: Int, private val channels: Int) {
        private val codec: MediaCodec = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_AUDIO_AAC)
        private val muxer = MediaMuxer(path, MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4)
        private var track = -1
        private var started = false
        private var samples = 0L
        private val info = MediaCodec.BufferInfo()
        private val adts = FileOutputStream(safe)
        private val rateIndex = when (rate) { 48000 -> 3; 44100 -> 4; else -> throw Exception("$rate Hz: not an ADTS rate of ours") }

        fun sync() = adts.fd.sync()

        // a frame's ADTS header (7 bytes: AAC LC, its rate and channels, its size), then the frame
        private fun keep(output: ByteBuffer) {
            val size = output.remaining() + 7
            val frame = ByteArray(size)
            frame[0] = 0xff.toByte()
            frame[1] = 0xf1.toByte()
            frame[2] = ((1 shl 6) or (rateIndex shl 2) or (channels shr 2)).toByte()
            frame[3] = (((channels and 3) shl 6) or (size shr 11)).toByte()
            frame[4] = ((size shr 3) and 0xff).toByte()
            frame[5] = (((size and 7) shl 5) or 0x1f).toByte()
            frame[6] = 0xfc.toByte()
            output.get(frame, 7, size - 7)
            adts.write(frame)
        }

        init {
            val format = MediaFormat.createAudioFormat(MediaFormat.MIMETYPE_AUDIO_AAC, rate, channels).apply {
                setInteger(MediaFormat.KEY_AAC_PROFILE, MediaCodecInfo.CodecProfileLevel.AACObjectLC)
                setInteger(MediaFormat.KEY_BIT_RATE, 96000 * channels)
                setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, 16384)
            }
            codec.configure(format, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
            codec.start()
        }

        fun encode(pcm: ByteArray) {
            var offset = 0
            while (offset < pcm.size) {
                val index = codec.dequeueInputBuffer(10000)
                if (index >= 0) {
                    val input = codec.getInputBuffer(index)!!
                    input.clear()
                    val n = min(input.remaining(), pcm.size - offset)
                    input.put(pcm, offset, n)
                    codec.queueInputBuffer(index, 0, n, samples * 1_000_000L / rate, 0)
                    samples += n / (2 * channels)
                    offset += n
                }
                drain(false)
            }
        }

        fun finish() {
            var index = -1
            for (attempt in 0 until 50) {
                index = codec.dequeueInputBuffer(10000)
                if (index >= 0) break
                drain(false)
            }
            if (index >= 0) {
                codec.queueInputBuffer(index, 0, 0, samples * 1_000_000L / rate, MediaCodec.BUFFER_FLAG_END_OF_STREAM)
                drain(true)
            }
            codec.stop()
            codec.release()
            if (started) muxer.stop()
            muxer.release()
            adts.close()
            safe.delete()
        }

        private fun drain(end: Boolean) {
            while (true) {
                val index = codec.dequeueOutputBuffer(info, if (end) 10000 else 0)
                when {
                    index == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED -> {
                        track = muxer.addTrack(codec.outputFormat)
                        muxer.start()
                        started = true
                    }
                    index >= 0 -> {
                        val output = codec.getOutputBuffer(index)!!
                        if (info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG != 0) info.size = 0
                        if (info.size > 0 && started) {
                            output.position(info.offset)
                            output.limit(info.offset + info.size)
                            keep(output.duplicate())
                            muxer.writeSampleData(track, output, info)
                        }
                        codec.releaseOutputBuffer(index, false)
                        if (info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM != 0) return
                    }
                    index == MediaCodec.INFO_TRY_AGAIN_LATER && !end -> return
                    index == MediaCodec.INFO_TRY_AGAIN_LATER -> {}     // (the end: waited for)
                }
            }
        }
    }

    // The recording at source without its first trim seconds (the pre-roll left out): a WAV cut, an MP4's AAC
    // samples copied from there (not encoded again); source replaced
    private fun trim(source: File, trim: Double) {
        if (trim <= 0) return
        val out = File(source.path + ".trimmed")
        if (source.name.endsWith(".m4a")) {
            val extractor = MediaExtractor()
            extractor.setDataSource(source.path)
            extractor.selectTrack(0)
            val muxer = MediaMuxer(out.path, MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4)
            val track = muxer.addTrack(extractor.getTrackFormat(0))
            muxer.start()
            val buffer = ByteBuffer.allocate(256 * 1024)
            val info = MediaCodec.BufferInfo()
            val cut = (trim * 1_000_000).toLong()
            while (true) {
                val size = extractor.readSampleData(buffer, 0)
                if (size < 0) break
                val time = extractor.sampleTime
                if (time >= cut) {
                    info.set(0, size, time - cut, extractor.sampleFlags)
                    muxer.writeSampleData(track, buffer, info)
                }
                extractor.advance()
            }
            muxer.stop()
            muxer.release()
            extractor.release()
        } else {
            RandomAccessFile(source, "r").use { input ->
                val header = ByteArray(44)
                input.readFully(header)
                val format = ByteBuffer.wrap(header).order(ByteOrder.LITTLE_ENDIAN)
                val channels = format.getShort(22).toInt()
                val rate = format.getInt(24)
                val block = format.getShort(32).toInt().takeIf { it > 0 } ?: (2 * channels)    // 16 or 24 bit
                val skip = (trim * rate).toLong() * block
                val data = max(0L, input.length() - 44 - skip)
                format.putInt(4, (36 + data).toInt())
                format.putInt(40, data.toInt())
                RandomAccessFile(out, "rw").use { output ->
                    output.setLength(0)
                    output.write(header)
                    input.seek(44 + skip)
                    val chunk = ByteArray(64 * 1024)
                    while (true) {
                        val n = input.read(chunk)
                        if (n <= 0) break
                        output.write(chunk, 0, n)
                    }
                }
            }
        }
        source.delete()
        out.renameTo(source)
    }

    // The recording at source (without its first trim seconds: 0, all of it) moved to the public recordings, as
    // name (with its extension) in their AG CuteMusic folder: Recordings/AG CuteMusic/ (Android 12+), Music/Voice
    // Recordings/AG CuteMusic/ before. Its id and path (as MediaLibrary.tracks gives them: the folder from the
    // storage's root, then the name)
    @ReactMethod
    fun publish(source: String, name: String, trimmed: Double, promise: Promise) {
        Thread {
            try {
                val folder = if (Build.VERSION.SDK_INT >= 31) "Recordings/AG CuteMusic/" else "Music/Voice Recordings/AG CuteMusic/"
                val mime = if (name.endsWith(".m4a")) "audio/mp4" else "audio/x-wav"
                val input = File(source)
                trim(input, trimmed)
                if (Build.VERSION.SDK_INT >= 29) {
                    val resolver = reactApplicationContext.contentResolver
                    val values = ContentValues().apply {
                        put(MediaStore.Audio.Media.DISPLAY_NAME, name)
                        put(MediaStore.Audio.Media.MIME_TYPE, mime)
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
                    MediaScannerConnection.scanFile(reactApplicationContext, arrayOf(target.path), arrayOf(mime)) { _, uri ->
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

    // Where the phone is (a memo's place), from Android's own location service: the last fix when it is fresh, else the
    // best one in WAIT_PLACE ms, at once when it is good; null: none (off, no permission, no fix)
    @ReactMethod
    fun location(promise: Promise) {
        main.post {
            val manager = reactApplicationContext.getSystemService(Context.LOCATION_SERVICE) as LocationManager
            var best: Location? = null
            var answered = false
            val listeners = mutableListOf<LocationListener>()
            fun answer() {
                if (answered) return
                answered = true
                for (listener in listeners) manager.removeUpdates(listener)
                val at = best
                promise.resolve(if (at == null) null else Arguments.createMap().apply {
                    putDouble("latitude", at.latitude)
                    putDouble("longitude", at.longitude)
                    putDouble("accuracy", at.accuracy.toDouble())
                    if (at.hasAltitude()) putDouble("altitude", at.altitude)
                })
            }
            fun take(fix: Location) {
                val now = best
                if (now == null || fix.accuracy <= now.accuracy) best = fix
                if (fix.accuracy <= GOOD_PLACE) answer()
            }
            try {
                val providers = manager.getProviders(true).filter { it != LocationManager.PASSIVE_PROVIDER }
                for (provider in providers) {
                    val last = manager.getLastKnownLocation(provider) ?: continue
                    if (System.currentTimeMillis() - last.time < FRESH_PLACE) take(last)
                    if (answered) return@post
                }
                for (provider in providers) {
                    val listener = object : LocationListener {
                        override fun onLocationChanged(location: Location) = take(location)
                        override fun onProviderEnabled(provider: String) {}
                        override fun onProviderDisabled(provider: String) {}
                        @Deprecated("Deprecated in Java")
                        override fun onStatusChanged(provider: String?, status: Int, extras: Bundle?) {}
                    }
                    listeners.add(listener)
                    manager.requestLocationUpdates(provider, 0L, 0f, listener, Looper.getMainLooper())
                }
                if (listeners.isEmpty()) answer() else main.postDelayed({ answer() }, WAIT_PLACE)
            } catch (e: Exception) {
                Log.i(TAG, "no location: $e")
                answer()
            }
        }
    }

    // Free room where recordings are made (bytes)
    @ReactMethod
    fun freeSpace(promise: Promise) {
        promise.resolve(reactApplicationContext.filesDir.usableSpace.toDouble())
    }

    // Playing back

    private var player: MediaPlayer? = null
    private var playing: String? = null

    // path: a file, or a content:// URI (a recording in the library)
    @ReactMethod
    fun play(path: String, from: Double, promise: Promise) {
        main.post {
            try {
                if (player == null || playing != path) {
                    player?.release()
                    player = MediaPlayer().apply {
                        if (path.startsWith("content://")) setDataSource(reactApplicationContext, Uri.parse(path))
                        else setDataSource(path)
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

    @ReactMethod
    fun pause() {
        main.post { player?.takeIf { it.isPlaying }?.pause() }
    }

    @ReactMethod
    fun stopPlayback() {
        main.post { player?.release(); player = null; playing = null }
    }

    // (s) where the playback is, -1 not playing
    @ReactMethod
    fun position(promise: Promise) {
        main.post { promise.resolve(player?.takeIf { it.isPlaying }?.let { it.currentPosition / 1000.0 } ?: -1.0) }
    }

    // (NativeEventEmitter's)
    @ReactMethod fun addListener(eventName: String) {}
    @ReactMethod fun removeListeners(count: Double) {}

    override fun invalidate() {
        stop()
        unsilence()
        stopPlayback()
        callback?.let { audio.unregisterAudioDeviceCallback(it) }
        callback = null
        super.invalidate()
    }
}

class NoiseMeterPackage : ReactPackage {
    override fun createNativeModules(context: ReactApplicationContext): List<NativeModule> = listOf(NoiseMeterModule(context))

    override fun createViewManagers(context: ReactApplicationContext): List<ViewManager<*, *>> = emptyList()
}
