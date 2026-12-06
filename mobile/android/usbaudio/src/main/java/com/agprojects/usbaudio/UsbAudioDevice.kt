package com.agprojects.usbaudio

// A USB audio device (USB Audio Class 1 or 2) opened by the app: its playback formats read from its descriptors, a
// stream started at a sample rate and sample size (the alternate setting chosen, the rate set on its endpoint or its
// clock), stopped again. Its interfaces claimed from the kernel's own driver while it is ours (force), given back
// when closed.

import android.hardware.usb.UsbConstants
import android.hardware.usb.UsbDevice
import android.hardware.usb.UsbDeviceConnection
import android.hardware.usb.UsbInterface
import android.util.Log

class UsbAudioDevice private constructor(
    val device: UsbDevice,
    private val connection: UsbDeviceConnection,
    val alternates: List<Alternate>,
    private val controlInterface: Int,
    private val clocks: Map<Int, Clock>,
    private val terminalClocks: Map<Int, Int>,   // input terminal id -> clock id (UAC2)
) {
    // A playback alternate setting: PCM, its frame, its rates, its endpoints
    data class Alternate(
        val interfaceNumber: Int,
        val alternateSetting: Int,
        val uac2: Boolean,
        val channels: Int,
        val subframeBytes: Int,
        val bits: Int,
        val rates: List<Int>,              // UAC1 discrete rates (empty: continuous, rateMin..rateMax); UAC2: from the clock
        val rateMin: Int,
        val rateMax: Int,
        val terminalLink: Int,
        val endpoint: Int,
        val maxPacket: Int,
        val interval: Int,
        val synchronization: Int,          // 1 asynchronous, 2 adaptive, 3 synchronous
        val feedbackEndpoint: Int,         // 0: none
        val feedbackMaxPacket: Int,
        val rateControl: Boolean,          // UAC1: a sampling frequency control on the endpoint
    )

    data class Clock(val id: Int, val kind: Int, val sources: List<Int>)   // kind: 0x0A source, 0x0B selector, 0x0C multiplier

    val name: String = device.productName?.takeIf { it.isNotBlank() } ?: "USB audio"
    // high speed (or more): 8000 packets a second; asked from the kernel, else told by the descriptors (a USB 2
    // device with UAC2, high-bandwidth or large packets, or a UAC2 bInterval over 1)
    val highSpeed: Boolean = UsbStream.speed(connection.fileDescriptor).let { speed ->
        if (speed >= 0) speed >= 3
        else {
            val raw = connection.rawDescriptors
            val usb2 = raw != null && raw.size > 3 && ((raw[2].toInt() and 0xff) or ((raw[3].toInt() and 0xff) shl 8)) >= 0x0200
            val guess = usb2 && alternates.any { it.uac2 || it.maxPacket > 1023 || (it.uac2 && it.interval > 1) }
            Log.i(TAG, "${device.productName}: speed not told by the kernel, ${if (guess) "high" else "full"} speed guessed")
            guess
        }
    }
    private val claimed = mutableSetOf<Int>()
    private var stream: UsbStream? = null
    private var streaming: Alternate? = null

    /** The rates an alternate setting plays (UAC2: asked from its clock once) */
    @Synchronized
    fun ratesOf(alternate: Alternate): List<Int> {
        if (!alternate.uac2) {
            return alternate.rates.ifEmpty { STANDARD_RATES.filter { it in alternate.rateMin..alternate.rateMax } }
        }
        val clock = clockOf(alternate) ?: return listOf(44100, 48000)
        return uac2Rates.getOrPut(clock) { readUac2Rates(clock) }
    }

    private val uac2Rates = mutableMapOf<Int, List<Int>>()

    /** The alternate setting and rate for a song: its own rate when the device has it, else the nearest above (else
     *  the highest); its bits when the device has them, else more (padded), else the most there are */
    fun choose(sampleRate: Int, bits: Int, channels: Int): Pair<Alternate, Int>? {
        val stereo = alternates.filter { it.channels == maxOf(2, channels) }.ifEmpty { alternates }
        if (stereo.isEmpty()) return null
        val byBits = stereo.filter { it.bits == bits }.ifEmpty {
            stereo.filter { it.bits > bits }.sortedBy { it.bits }.take(1).ifEmpty { listOf(stereo.maxBy { it.bits }) }
        }
        val withRate = byBits.firstOrNull { sampleRate in ratesOf(it) }
        if (withRate != null) return withRate to sampleRate
        val alternate = byBits.first()
        val rates = ratesOf(alternate).sorted()
        val rate = rates.firstOrNull { it >= sampleRate } ?: rates.lastOrNull() ?: return null
        return alternate to rate
    }

    /** A stream started on an alternate setting at a rate; the one running before stopped */
    @Synchronized
    fun start(alternate: Alternate, rate: Int): UsbStream? {
        stopStream()
        try {
            claim(controlInterface)
            claim(alternate.interfaceNumber)
            if (alternate.uac2) {
                clockOf(alternate)?.let { setUac2Rate(it, rate) }
                select(alternate.interfaceNumber, alternate.alternateSetting)
            } else {
                select(alternate.interfaceNumber, alternate.alternateSetting)
                if (alternate.rateControl || alternate.rates.size != 1) setUac1Rate(alternate.endpoint, rate)
            }
            val packetsPerSecond = if (highSpeed) 8000 shr (alternate.interval.coerceIn(1, 4) - 1) else 1000
            val period = if (highSpeed) 1 shl (alternate.interval.coerceIn(1, 4) - 1) else 1
            val feedbackBytes = if (alternate.feedbackEndpoint != 0) alternate.feedbackMaxPacket.coerceIn(3, 4) else 0
            val format = UsbStream.StreamFormat(rate, alternate.channels, alternate.subframeBytes, alternate.bits)
            val started = UsbStream.start(
                connection.fileDescriptor, alternate.endpoint, alternate.maxPacket, format, packetsPerSecond,
                maxOf(1, packetsPerSecond * 4 / 1000), alternate.feedbackEndpoint, feedbackBytes, period,
            ) ?: return null
            stream = started
            streaming = alternate
            Log.i(TAG, "$name: ${alternate.bits} bit, $rate Hz, alternate ${alternate.interfaceNumber}/${alternate.alternateSetting}" +
                " (UAC${if (alternate.uac2) 2 else 1}, ${if (highSpeed) "high" else "full"} speed, " +
                "sync ${alternate.synchronization}, feedback 0x${alternate.feedbackEndpoint.toString(16)})")
            return started
        } catch (e: Exception) {
            Log.w(TAG, "$name: cannot start ${alternate.bits} bit $rate Hz: $e")
            stopStream()
            return null
        }
    }

    @Synchronized
    fun stopStream() {
        stream?.stop()
        stream = null
        streaming?.let {
            try {
                select(it.interfaceNumber, 0)
            } catch (e: Exception) {
            }
        }
        streaming = null
    }

    @Synchronized
    fun close() {
        stopStream()
        for (number in claimed) {
            interfaceOf(number, 0)?.let { connection.releaseInterface(it) }
        }
        claimed.clear()
        connection.close()
    }

    private fun interfaceOf(number: Int, alternate: Int): UsbInterface? =
        (0 until device.interfaceCount).map { device.getInterface(it) }
            .firstOrNull { it.id == number && it.alternateSetting == alternate }

    private fun claim(number: Int) {
        if (number < 0 || number in claimed) return
        val intf = interfaceOf(number, 0) ?: return
        if (!connection.claimInterface(intf, true)) throw Exception("interface $number cannot be claimed")
        claimed += number
    }

    private fun select(number: Int, alternate: Int) {
        val intf = interfaceOf(number, alternate) ?: throw Exception("no interface $number/$alternate")
        if (!connection.setInterface(intf)) throw Exception("interface $number/$alternate cannot be selected")
    }

    private fun setUac1Rate(endpoint: Int, rate: Int) {
        val data = byteArrayOf(rate.toByte(), (rate shr 8).toByte(), (rate shr 16).toByte())
        val n = connection.controlTransfer(0x22, 0x01, 0x0100, endpoint, data, 3, 1000)
        if (n < 0) Log.w(TAG, "$name: SET_CUR $rate Hz on 0x${endpoint.toString(16)} failed")
    }

    private fun clockOf(alternate: Alternate): Int? {
        var id = terminalClocks[alternate.terminalLink] ?: clocks.values.firstOrNull { it.kind == 0x0A }?.id ?: return null
        repeat(8) {      // through selectors and multipliers to a source
            val clock = clocks[id] ?: return id
            if (clock.kind == 0x0A) return id
            id = when (clock.kind) {
                0x0B -> selectedPin(clock)
                else -> clock.sources.firstOrNull() ?: return id
            }
        }
        return id
    }

    private fun selectedPin(selector: Clock): Int {
        val data = ByteArray(1)
        val n = connection.controlTransfer(0xA1, 0x01, 0x0100, (selector.id shl 8) or controlInterface, data, 1, 1000)
        val pin = if (n == 1) data[0].toInt() and 0xff else 1
        return selector.sources.getOrNull(pin - 1) ?: selector.sources.firstOrNull() ?: selector.id
    }

    private fun setUac2Rate(clock: Int, rate: Int) {
        val data = byteArrayOf(rate.toByte(), (rate shr 8).toByte(), (rate shr 16).toByte(), (rate shr 24).toByte())
        val n = connection.controlTransfer(0x21, 0x01, 0x0100, (clock shl 8) or controlInterface, data, 4, 1000)
        if (n < 0) Log.w(TAG, "$name: SET_CUR $rate Hz on clock $clock failed")
    }

    private fun readUac2Rates(clock: Int): List<Int> {
        try {
            claim(controlInterface)
        } catch (e: Exception) {
        }
        val index = (clock shl 8) or controlInterface
        val head = ByteArray(2)
        if (connection.controlTransfer(0xA1, 0x02, 0x0100, index, head, 2, 1000) < 2) return listOf(44100, 48000)
        val count = (head[0].toInt() and 0xff) or ((head[1].toInt() and 0xff) shl 8)
        val size = 2 + count * 12
        val data = ByteArray(size)
        val n = connection.controlTransfer(0xA1, 0x02, 0x0100, index, data, size, 1000)
        if (n < size) return listOf(44100, 48000)
        val rates = mutableListOf<Int>()
        for (i in 0 until count) {
            val min = int32(data, 2 + i * 12)
            val max = int32(data, 6 + i * 12)
            val step = int32(data, 10 + i * 12)
            if (min == max || step == 0) {
                if (min == max) rates += min else rates += STANDARD_RATES.filter { it in min..max }
            } else {
                rates += STANDARD_RATES.filter { it in min..max && (it - min) % step == 0 }
            }
        }
        return rates.distinct().sorted().ifEmpty { listOf(44100, 48000) }
    }

    companion object {
        private const val TAG = "UsbAudio"
        val STANDARD_RATES = listOf(44100, 48000, 88200, 96000, 176400, 192000, 352800, 384000)

        private fun u8(b: ByteArray, i: Int) = if (i < b.size) b[i].toInt() and 0xff else 0
        private fun u16(b: ByteArray, i: Int) = u8(b, i) or (u8(b, i + 1) shl 8)
        private fun u24(b: ByteArray, i: Int) = u16(b, i) or (u8(b, i + 2) shl 16)
        private fun int32(b: ByteArray, i: Int) = u24(b, i) or (u8(b, i + 3) shl 24)

        /** Whether a device has an audio streaming interface (USB Audio Class) */
        fun isAudio(device: UsbDevice): Boolean =
            (0 until device.interfaceCount).any {
                val intf = device.getInterface(it)
                intf.interfaceClass == UsbConstants.USB_CLASS_AUDIO && intf.interfaceSubclass == 2
            }

        /** The device opened and read: its playback alternate settings; null when it has none we can play */
        fun open(device: UsbDevice, connection: UsbDeviceConnection): UsbAudioDevice? {
            val raw = connection.rawDescriptors ?: return null.also { connection.close() }
            val alternates = mutableListOf<Alternate>()
            val clocks = mutableMapOf<Int, Clock>()
            val terminalClocks = mutableMapOf<Int, Int>()
            var controlInterface = -1

            // the interface being read, and what its descriptors said so far
            var number = -1
            var alternate = 0
            var subclass = 0
            var uac2 = false
            var pcm = false
            var link = 0
            var channels = 0
            var subframe = 0
            var bits = 0
            var rates = listOf<Int>()
            var rateMin = 0
            var rateMax = 0
            var outEndpoint: IntArray? = null      // address, max packet, interval, sync, synch address
            var feedback: IntArray? = null         // address, max packet
            var rateControl = false

            fun finish() {
                val out = outEndpoint
                if (subclass == 2 && pcm && out != null && channels > 0 && subframe > 0) {
                    val feedbackAddress = feedback?.get(0)
                        ?: out[4].takeIf { it != 0 && (it and 0x80) != 0 } ?: 0
                    alternates += Alternate(
                        number, alternate, uac2, channels, subframe, if (bits > 0) bits else subframe * 8, rates,
                        rateMin, rateMax, link, out[0], out[1], out[2], out[3], feedbackAddress,
                        feedback?.get(1) ?: 4, rateControl,
                    )
                }
                pcm = false; link = 0; channels = 0; subframe = 0; bits = 0; rates = listOf(); rateMin = 0; rateMax = 0
                outEndpoint = null; feedback = null; rateControl = false
            }

            var i = 0
            while (i + 1 < raw.size) {
                val length = u8(raw, i)
                if (length < 2) break
                val type = u8(raw, i + 1)
                val d = raw.copyOfRange(i, minOf(raw.size, i + length))
                when (type) {
                    0x04 -> {          // interface
                        finish()
                        number = u8(d, 2)
                        alternate = u8(d, 3)
                        val cls = u8(d, 5)
                        subclass = if (cls == UsbConstants.USB_CLASS_AUDIO) u8(d, 6) else 0
                        uac2 = u8(d, 7) == 0x20
                        if (subclass == 1 && controlInterface < 0) controlInterface = number
                    }
                    0x24 -> {          // class-specific interface
                        val subtype = u8(d, 2)
                        if (subclass == 1) {
                            when (subtype) {
                                0x02 -> if (uac2 && d.size >= 8) terminalClocks[u8(d, 3)] = u8(d, 7)
                                0x0A -> if (uac2) clocks[u8(d, 3)] = Clock(u8(d, 3), 0x0A, emptyList())
                                0x0B -> if (uac2) {
                                    val pins = u8(d, 4)
                                    clocks[u8(d, 3)] = Clock(u8(d, 3), 0x0B, (0 until pins).map { u8(d, 5 + it) })
                                }
                                0x0C -> if (uac2) clocks[u8(d, 3)] = Clock(u8(d, 3), 0x0C, listOf(u8(d, 4)))
                            }
                        } else if (subclass == 2) {
                            when (subtype) {
                                0x01 -> {      // AS_GENERAL
                                    link = u8(d, 3)
                                    if (uac2) {
                                        pcm = (u8(d, 6) and 1) != 0 && u8(d, 5) == 1
                                        channels = u8(d, 10)
                                    } else {
                                        pcm = u16(d, 5) == 0x0001
                                    }
                                }
                                0x02 -> if (u8(d, 3) == 1) {      // FORMAT_TYPE I
                                    if (uac2) {
                                        subframe = u8(d, 4)
                                        bits = u8(d, 5)
                                    } else {
                                        channels = u8(d, 4)
                                        subframe = u8(d, 5)
                                        bits = u8(d, 6)
                                        val count = u8(d, 7)
                                        if (count == 0) {
                                            rateMin = u24(d, 8)
                                            rateMax = u24(d, 11)
                                        } else {
                                            rates = (0 until count).map { u24(d, 8 + it * 3) }
                                            rateMin = rates.minOrNull() ?: 0
                                            rateMax = rates.maxOrNull() ?: 0
                                        }
                                    }
                                }
                            }
                        }
                    }
                    0x05 -> if (subclass == 2) {      // endpoint
                        val address = u8(d, 2)
                        val attributes = u8(d, 3)
                        val w = u16(d, 4)
                        val maxPacket = (w and 0x7ff) * (1 + ((w shr 11) and 3))
                        if ((attributes and 3) == 1) {      // isochronous
                            if ((address and 0x80) == 0) {
                                outEndpoint = intArrayOf(address, maxPacket, u8(d, 6), (attributes shr 2) and 3,
                                                         if (length >= 9) u8(d, 8) else 0)
                            } else if (((attributes shr 4) and 3) == 1 || outEndpoint != null) {
                                feedback = intArrayOf(address, maxPacket)
                            }
                        }
                    }
                    0x25 -> if (subclass == 2 && !uac2 && u8(d, 2) == 0x01) {      // CS_ENDPOINT, UAC1
                        rateControl = (u8(d, 3) and 1) != 0
                    }
                }
                i += length
            }
            finish()
            // asynchronous OUT endpoints only work with their feedback; adaptive/synchronous ones need none
            val playable = alternates.filter { it.synchronization != 1 || it.feedbackEndpoint != 0 }
            if (playable.isEmpty()) {
                Log.w(TAG, "${device.productName}: no playback format found (${alternates.size} without feedback)")
                connection.close()
                return null
            }
            return UsbAudioDevice(device, connection, playable, controlInterface, clocks, terminalClocks)
        }
    }
}
