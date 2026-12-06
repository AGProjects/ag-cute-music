package com.agprojects.usbaudio

// The native stream (cpp/usbstream.c): PCM written into its ring, sent to the device's isochronous endpoint.
// Stopped (by the device closed: unplugged, another output chosen) it answers as a failed stream.

class UsbStream private constructor(private val handle: Long, val format: StreamFormat) {

    // what a stream is opened with: the alternate setting's endpoint, the frame, the rate
    data class StreamFormat(
        val sampleRate: Int,
        val channels: Int,
        val subframeBytes: Int,     // 2, 3 or 4
        val bits: Int,              // the bits that count (16, 24, 32)
    ) {
        val frameBytes get() = channels * subframeBytes
    }

    // (every call synchronized with stop(): the native stream is freed there, from another thread maybe)
    @Volatile
    var stopped = false
        private set

    /** As much of data[offset, offset + length) as fits, whole frames; the bytes taken, -1 when the stream failed */
    @Synchronized
    fun write(data: ByteArray, offset: Int, length: Int): Int =
        if (stopped) -1 else nativeWrite(handle, data, offset, length)

    val queuedBytes: Int @Synchronized get() = if (stopped) 0 else nativeQueued(handle)

    /** Frames of real audio the device has taken */
    val framesPlayed: Long @Synchronized get() = if (stopped) 0 else nativeFramesPlayed(handle)

    val failed: Boolean @Synchronized get() = stopped || nativeFailed(handle)

    @Synchronized
    fun pause(paused: Boolean) {
        if (!stopped) nativePause(handle, paused)
    }

    @Synchronized
    fun flush() {
        if (!stopped) nativeFlush(handle)
    }

    @Synchronized
    fun stop() {
        if (stopped) return
        stopped = true
        nativeStop(handle)
    }

    companion object {
        init {
            System.loadLibrary("usbaudio")
        }

        fun start(
            fd: Int, endpoint: Int, maxPacket: Int, format: StreamFormat, packetsPerSecond: Int,
            packetsPerUrb: Int, feedbackEndpoint: Int, feedbackBytes: Int, feedbackPeriod: Int,
        ): UsbStream? {
            val ring = maxOf(format.sampleRate * format.frameBytes / 2, 64 * 1024)   // half a second
            val handle = nativeStart(
                fd, endpoint, maxPacket, format.frameBytes, format.sampleRate, packetsPerSecond, packetsPerUrb,
                feedbackEndpoint, feedbackBytes, feedbackPeriod, ring,
            )
            return if (handle == 0L) null else UsbStream(handle, format)
        }

        fun speed(fd: Int): Int = nativeSpeed(fd)

        @JvmStatic private external fun nativeStart(
            fd: Int, epOut: Int, maxPacket: Int, frameBytes: Int, sampleRate: Int, packetsPerSecond: Int,
            packetsPerUrb: Int, epFeedback: Int, feedbackBytes: Int, feedbackPeriod: Int, ringBytes: Int,
        ): Long
        @JvmStatic private external fun nativeWrite(handle: Long, data: ByteArray, offset: Int, length: Int): Int
        @JvmStatic private external fun nativeQueued(handle: Long): Int
        @JvmStatic private external fun nativeFramesPlayed(handle: Long): Long
        @JvmStatic private external fun nativePause(handle: Long, paused: Boolean)
        @JvmStatic private external fun nativeFlush(handle: Long)
        @JvmStatic private external fun nativeFailed(handle: Long): Boolean
        @JvmStatic private external fun nativeStop(handle: Long)
        @JvmStatic private external fun nativeSpeed(fd: Int): Int
    }
}
