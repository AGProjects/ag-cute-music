package com.agprojects.usbaudio

// ExoPlayer's audio sink: Android's (DefaultAudioSink, everything forwarded to it) or, while the Output menu chose a
// USB device (CuteAudio.direct), our own driver: the decoded PCM written untouched into the device's stream
// (UsbStream), at the song's own rate when the device has it (else resampled: Sonic), at the song's own sample size
// or padded to the device's (bit-perfect: no volume, no mixing). The switch happens at the next buffer, both ways;
// a device that fails (unplugged) hands back to Android's audio.

import android.media.AudioDeviceInfo
import android.media.AudioTrack
import android.util.Log
import com.google.android.exoplayer2.C
import com.google.android.exoplayer2.Format
import com.google.android.exoplayer2.PlaybackParameters
import com.google.android.exoplayer2.analytics.PlayerId
import com.google.android.exoplayer2.audio.AudioAttributes
import com.google.android.exoplayer2.audio.AudioProcessor
import com.google.android.exoplayer2.audio.AudioSink
import com.google.android.exoplayer2.audio.AuxEffectInfo
import com.google.android.exoplayer2.audio.SonicAudioProcessor
import com.google.android.exoplayer2.util.MimeTypes
import java.nio.ByteBuffer
import java.nio.ByteOrder

class CuteAudioSink(private val android: AudioSink) : AudioSink {

    private class Configuration(val format: Format, val bufferSize: Int, val outputChannels: IntArray?)

    // the song's PCM as it comes, and the stream it goes to
    private class UsbSetup(
        val device: UsbAudioDevice,
        val alternate: UsbAudioDevice.Alternate,
        val rate: Int,
        val inRate: Int,
        val inChannels: Int,
        val inEncoding: Int,
    )

    private var configuration: Configuration? = null
    private var listener: AudioSink.Listener? = null
    private var playing = false

    // USB: the device and stream used, what was asked for next, the timeline
    private var usbDevice: UsbAudioDevice? = null
    private var setup: UsbSetup? = null
    private var pendingSetup: UsbSetup? = null
    private var stream: UsbStream? = null
    private var resampler: SonicAudioProcessor? = null
    private var startMediaTimeUs = C.TIME_UNSET
    private var framesWritten = 0L      // in the stream's frames
    private var playedBase = 0L         // stream.framesPlayed when the timeline started
    private var endOfStream = false
    private var leftover: ByteArray? = null
    private var leftoverOffset = 0
    private var leftoverLength = 0
    private var scratch = ByteArray(0)

    /** Whether the music goes to the USB device directly now */
    val onUsb: Boolean get() = usbDevice != null

    init {
        CuteAudio.sink = this
    }

    // ---- choosing

    /** The output followed: the device the Output menu chose (or none); true when on USB afterwards */
    private fun follow(): Boolean {
        val wanted = CuteAudio.direct
        if (wanted === usbDevice) return usbDevice != null
        val config = configuration
        if (wanted != null && config != null && usbSetupFor(wanted, config.format) != null) {
            toUsb(wanted)
        } else if (usbDevice != null) {
            toAndroid()
        }
        return usbDevice != null
    }

    private fun toUsb(device: UsbAudioDevice) {
        val config = configuration ?: return
        Log.i(TAG, "output: ${device.name} (direct)")
        stopStream()          // (the device used before, if any)
        android.flush()
        usbDevice = device
        setup = null
        pendingSetup = usbSetupFor(device, config.format)
        resetTimeline()
    }

    private fun toAndroid() {
        Log.i(TAG, "output: Android's audio")
        val ended = endOfStream
        stopStream()
        usbDevice = null
        setup = null
        pendingSetup = null
        resetTimeline()
        configuration?.let {
            try {
                android.configure(it.format, it.bufferSize, it.outputChannels)
            } catch (e: Exception) {
                Log.w(TAG, "Android's audio: $e")
            }
        }
        if (playing) android.play()
        if (ended) {
            try {
                android.playToEndOfStream()     // (the song had all come: Android's sink told so too)
            } catch (e: Exception) {
            }
        }
    }

    private fun fallBack(device: UsbAudioDevice) {
        Log.w(TAG, "${device.name}: failed, back to Android's audio")
        CuteAudio.failed(device)
        toAndroid()
    }

    private fun usbSetupFor(device: UsbAudioDevice, format: Format): UsbSetup? {
        if (format.sampleMimeType != MimeTypes.AUDIO_RAW) return null
        val bits = when (format.pcmEncoding) {
            C.ENCODING_PCM_8BIT, C.ENCODING_PCM_16BIT -> 16
            C.ENCODING_PCM_24BIT -> 24
            C.ENCODING_PCM_32BIT -> 32
            C.ENCODING_PCM_FLOAT -> 24
            else -> return null
        }
        if (format.channelCount < 1 || format.sampleRate <= 0) return null
        val (alternate, rate) = device.choose(format.sampleRate, bits, format.channelCount) ?: return null
        return UsbSetup(device, alternate, rate, format.sampleRate, format.channelCount, format.pcmEncoding)
    }

    // ---- the USB stream

    private fun stopStream() {
        stream = null
        usbDevice?.stopStream()
        resampler?.reset()
        resampler = null
    }

    private fun resetTimeline() {
        lastPlayed = 0
        startMediaTimeUs = C.TIME_UNSET
        framesWritten = 0
        playedBase = stream?.framesPlayed ?: 0L
        endOfStream = false
        leftover = null
        leftoverLength = 0
        resampler?.flush()
    }

    private var lastPlayed = 0L

    // (a stream stopped under us, the device closed: its last count)
    private fun played(): Long {
        val s = stream
        if (s != null && !s.stopped) lastPlayed = s.framesPlayed - playedBase
        return lastPlayed
    }

    private fun usbPending(): Boolean {
        val s = stream ?: return false
        if (s.failed) return false
        return leftoverLength > 0 || framesWritten > played() || s.queuedBytes > 0
    }

    /** The setup asked for applied: the stream started (or kept when it is the same); false while the previous one
     *  still plays out */
    private fun applySetup(): Boolean {
        if (stream?.failed == true) {
            usbDevice?.let { fallBack(it) }
            return false
        }
        val next = pendingSetup ?: return stream != null
        val current = setup
        if (current != null && stream != null && current.alternate == next.alternate && current.rate == next.rate &&
            current.inRate == next.inRate && current.inChannels == next.inChannels && current.inEncoding == next.inEncoding
        ) {
            pendingSetup = null       // gapless: the same stream goes on
            return true
        }
        if (stream != null && usbPending()) return false     // the last song plays out first
        stream = null
        val started = next.device.start(next.alternate, next.rate) ?: return false.also { fallBack(next.device) }
        stream = started
        setup = next
        pendingSetup = null
        resampler = if (next.rate != next.inRate) {
            SonicAudioProcessor().apply {
                setOutputSampleRateHz(next.rate)
                configure(AudioProcessor.AudioFormat(next.inRate, 2, C.ENCODING_PCM_16BIT))
                flush()
            }
        } else null
        startMediaTimeUs = C.TIME_UNSET
        framesWritten = 0
        playedBase = started.framesPlayed
        started.pause(!playing)
        return true
    }

    /** What is left of the last conversion written first; true when nothing is left */
    private fun drainLeftover(): Boolean {
        val data = leftover ?: return true
        val s = stream ?: return true
        val n = s.write(data, leftoverOffset, leftoverLength)
        if (n < 0) {
            usbDevice?.let { fallBack(it) }
            return true
        }
        framesWritten += n / s.format.frameBytes
        leftoverOffset += n
        leftoverLength -= n
        if (leftoverLength > 0) return false
        leftover = null
        return true
    }

    /** A chunk of the song's PCM into the device's frame (its sample size, its channels); the bytes written */
    private fun convert(input: ByteBuffer, frames: Int, out: ByteArray, s: UsbSetup, resampled: Boolean): Int {
        val outChannels = s.alternate.channels
        val subframe = s.alternate.subframeBytes
        val inEncoding = if (resampled) C.ENCODING_PCM_16BIT else s.inEncoding
        val inChannels = if (resampled) 2 else s.inChannels
        var o = 0
        input.order(ByteOrder.LITTLE_ENDIAN)
        for (f in 0 until frames) {
            var first = 0
            for (c in 0 until inChannels) {
                val v = readSample(input, inEncoding)          // left-aligned 32 bit
                if (c == 0) first = v
                if (c < outChannels) o = writeSample(out, o, v, subframe)
            }
            for (c in inChannels until outChannels) o = writeSample(out, o, first, subframe)   // mono: on both
        }
        return o
    }

    private fun readSample(b: ByteBuffer, encoding: Int): Int = when (encoding) {
        C.ENCODING_PCM_16BIT -> b.short.toInt() shl 16
        C.ENCODING_PCM_24BIT -> {
            val lo = b.get().toInt() and 0xff
            val mid = b.get().toInt() and 0xff
            val hi = b.get().toInt()
            (hi shl 24) or (mid shl 16) or (lo shl 8)
        }
        C.ENCODING_PCM_32BIT -> b.int
        C.ENCODING_PCM_FLOAT -> (b.float.coerceIn(-1f, 1f) * 2147483647.0).toInt()
        C.ENCODING_PCM_8BIT -> ((b.get().toInt() and 0xff) - 128) shl 24
        else -> 0
    }

    private fun writeSample(out: ByteArray, at: Int, v: Int, subframe: Int): Int {
        var o = at
        when (subframe) {
            2 -> {
                out[o++] = (v shr 16).toByte(); out[o++] = (v shr 24).toByte()
            }
            3 -> {
                out[o++] = (v shr 8).toByte(); out[o++] = (v shr 16).toByte(); out[o++] = (v shr 24).toByte()
            }
            else -> {
                out[o++] = v.toByte(); out[o++] = (v shr 8).toByte(); out[o++] = (v shr 16).toByte(); out[o++] = (v shr 24).toByte()
            }
        }
        return o
    }

    private fun bytesPerInFrame(s: UsbSetup): Int = s.inChannels * when (s.inEncoding) {
        C.ENCODING_PCM_8BIT -> 1
        C.ENCODING_PCM_16BIT -> 2
        C.ENCODING_PCM_24BIT -> 3
        else -> 4
    }

    /** A buffer of the song to the stream, a chunk at a time; true when all of it is taken */
    private fun usbHandleBuffer(buffer: ByteBuffer, presentationTimeUs: Long): Boolean {
        val device = usbDevice ?: return false
        buffer.order(ByteOrder.LITTLE_ENDIAN)
        if (!applySetup()) return false
        val s = setup ?: return false
        val st = stream ?: return false
        if (st.failed) {
            fallBack(device)
            return false
        }
        if (startMediaTimeUs == C.TIME_UNSET) {
            startMediaTimeUs = presentationTimeUs
        }
        if (!drainLeftover()) return false
        if (usbDevice == null || stream == null) return false
        val inFrame = bytesPerInFrame(s)
        val outFrame = st.format.frameBytes
        val sonic = resampler
        while (buffer.hasRemaining()) {
            val produced: Int
            if (sonic != null) {
                // through Sonic: 16-bit stereo first
                val frames = minOf(buffer.remaining() / inFrame, 2048)
                if (frames == 0) {
                    buffer.position(buffer.limit())
                    break
                }
                val pcm = ByteBuffer.allocateDirect(frames * 4).order(ByteOrder.nativeOrder())
                for (f in 0 until frames) {
                    var first = 0
                    var second = 0
                    for (c in 0 until s.inChannels) {
                        val v = readSample(buffer, s.inEncoding)
                        if (c == 0) first = v
                        if (c == 1) second = v
                    }
                    if (s.inChannels == 1) second = first
                    pcm.putShort((first shr 16).toShort())
                    pcm.putShort((second shr 16).toShort())
                }
                pcm.flip()
                sonic.queueInput(pcm)
                produced = takeResampled(sonic, s, outFrame)
            } else {
                val frames = minOf(buffer.remaining() / inFrame, 2048)
                if (frames == 0) {
                    buffer.position(buffer.limit())
                    break
                }
                ensureScratch(frames * outFrame)
                produced = convert(buffer, frames, scratch, s, false)
                leftover = scratch
                leftoverOffset = 0
                leftoverLength = produced
            }
            if (produced > 0 && !drainLeftover()) {
                // the ring is full: the rest of this buffer next time (what was converted is kept)
                return false
            }
            if (usbDevice == null || stream == null) return false      // fell back: Android's audio takes the rest
        }
        return leftoverLength == 0
    }

    /** What Sonic has ready, converted into the leftover to write; its byte count */
    private fun takeResampled(sonic: SonicAudioProcessor, s: UsbSetup, outFrame: Int): Int {
        val output = sonic.output
        val frames = output.remaining() / 4
        if (frames == 0) return 0
        ensureScratch(frames * outFrame)
        val produced = convert(output, frames, scratch, s, true)
        leftover = scratch
        leftoverOffset = 0
        leftoverLength = produced
        return produced
    }

    private fun ensureScratch(size: Int) {
        if (scratch.size < size) scratch = ByteArray(size)
        else if (leftover === scratch && leftoverLength > 0) scratch = ByteArray(size)
    }

    // ---- AudioSink

    override fun setListener(listener: AudioSink.Listener) {
        this.listener = listener
        android.setListener(listener)
    }

    override fun setPlayerId(playerId: PlayerId?) = android.setPlayerId(playerId)

    override fun supportsFormat(format: Format): Boolean = android.supportsFormat(format)

    override fun getFormatSupport(format: Format): Int = android.getFormatSupport(format)

    override fun getCurrentPositionUs(sourceEnded: Boolean): Long {
        if (usbDevice == null) return android.getCurrentPositionUs(sourceEnded)
        val s = setup ?: return AudioSink.CURRENT_POSITION_NOT_SET
        if (startMediaTimeUs == C.TIME_UNSET || stream == null) return AudioSink.CURRENT_POSITION_NOT_SET
        val frames = minOf(played(), framesWritten)
        return startMediaTimeUs + frames * 1_000_000L / s.rate
    }

    override fun configure(inputFormat: Format, specifiedBufferSize: Int, outputChannels: IntArray?) {
        configuration = Configuration(inputFormat, specifiedBufferSize, outputChannels)
        val wanted = CuteAudio.direct
        val next = wanted?.let { usbSetupFor(it, inputFormat) }
        if (next != null) {
            if (usbDevice !== wanted) {
                stopStream()      // (another USB device's)
                setup = null
                android.flush()
                usbDevice = wanted
                resetTimeline()
            }
            pendingSetup = next
            return
        }
        if (usbDevice != null) {
            stopStream()
            usbDevice = null
            setup = null
            pendingSetup = null
            resetTimeline()
            if (playing) android.play()
        }
        android.configure(inputFormat, specifiedBufferSize, outputChannels)
    }

    override fun play() {
        playing = true
        stream?.pause(false)
        if (usbDevice == null) android.play()
    }

    override fun handleDiscontinuity() {
        if (usbDevice == null) android.handleDiscontinuity()
    }

    override fun handleBuffer(buffer: ByteBuffer, presentationTimeUs: Long, encodedAccessUnitCount: Int): Boolean {
        follow()
        if (usbDevice != null) {
            val done = usbHandleBuffer(buffer, presentationTimeUs)
            if (usbDevice != null) return done
            // (fell back to Android's audio on the way: the rest of the buffer there)
        }
        return android.handleBuffer(buffer, presentationTimeUs, encodedAccessUnitCount)
    }

    override fun playToEndOfStream() {
        if (usbDevice == null) return android.playToEndOfStream()
        endOfStream = true
        resampler?.queueEndOfStream()
        playOut()
    }

    override fun isEnded(): Boolean {
        if (usbDevice == null) return android.isEnded()
        playOut()
        if (usbDevice == null) return android.isEnded()
        return endOfStream && !usbPending() && (resampler?.isEnded ?: true)
    }

    override fun hasPendingData(): Boolean {
        if (usbDevice == null) return android.hasPendingData()
        playOut()
        if (usbDevice == null) return android.hasPendingData()
        return usbPending()
    }

    // what is left written as the ring makes room: the leftover, then (at the end) what Sonic still has
    private fun playOut() {
        if (stream?.failed == true) {
            usbDevice?.let { fallBack(it) }
            return
        }
        if (!drainLeftover()) return
        val sonic = resampler ?: return
        val s = setup ?: return
        val st = stream ?: return
        if (endOfStream && !sonic.isEnded && takeResampled(sonic, s, st.format.frameBytes) > 0) drainLeftover()
    }

    override fun setPlaybackParameters(playbackParameters: PlaybackParameters) =
        android.setPlaybackParameters(playbackParameters)

    override fun getPlaybackParameters(): PlaybackParameters =
        if (usbDevice == null) android.playbackParameters else PlaybackParameters.DEFAULT

    override fun setSkipSilenceEnabled(skipSilenceEnabled: Boolean) = android.setSkipSilenceEnabled(skipSilenceEnabled)

    override fun getSkipSilenceEnabled(): Boolean = android.skipSilenceEnabled

    override fun setAudioAttributes(audioAttributes: AudioAttributes) = android.setAudioAttributes(audioAttributes)

    override fun getAudioAttributes(): AudioAttributes? = android.audioAttributes

    override fun setAudioSessionId(audioSessionId: Int) = android.setAudioSessionId(audioSessionId)

    override fun setAuxEffectInfo(auxEffectInfo: AuxEffectInfo) = android.setAuxEffectInfo(auxEffectInfo)

    override fun setPreferredDevice(audioDeviceInfo: AudioDeviceInfo?) = android.setPreferredDevice(audioDeviceInfo)

    override fun setOutputStreamOffsetUs(outputStreamOffsetUs: Long) = android.setOutputStreamOffsetUs(outputStreamOffsetUs)

    override fun enableTunnelingV21() = android.enableTunnelingV21()

    override fun disableTunneling() = android.disableTunneling()

    // (USB: bit-perfect, the volume is the amplifier's)
    override fun setVolume(volume: Float) = android.setVolume(volume)

    override fun pause() {
        playing = false
        stream?.pause(true)
        android.pause()
    }

    override fun flush() {
        stream?.flush()
        resetTimeline()
        playedBase = stream?.framesPlayed ?: 0L
        android.flush()
    }

    override fun experimentalFlushWithoutAudioTrackRelease() {
        stream?.flush()
        resetTimeline()
        android.experimentalFlushWithoutAudioTrackRelease()
    }

    override fun reset() {
        stopStream()
        setup = null
        pendingSetup = configuration?.let { c -> usbDevice?.let { usbSetupFor(it, c.format) } }
        resetTimeline()
        android.reset()
    }

    override fun release() {
        reset()
        android.release()
        if (CuteAudio.sink === this) CuteAudio.sink = null
    }

    /** Where Android sends the audio track (Android's audio only): DefaultAudioSink's track, found by its type */
    fun androidRoutedDevice(): AudioDeviceInfo? {
        if (usbDevice != null) return null
        return try {
            var type: Class<*>? = android.javaClass
            while (type != null && type != Any::class.java) {
                for (field in type.declaredFields) {
                    if (AudioTrack::class.java.isAssignableFrom(field.type)) {
                        field.isAccessible = true
                        return (field.get(android) as? AudioTrack)?.routedDevice
                    }
                }
                type = type.superclass
            }
            null
        } catch (e: Exception) {
            null
        }
    }

    companion object {
        private const val TAG = "UsbAudio"
    }
}
