package com.agprojects.cutemusic

// A cover picture written into an MP4/M4A file: moov/udta/meta/ilst/covr, as iTunes does (what MediaStore, mutagen
// and GStreamer read). The file rewritten: its moov with the cover added; when the moov comes before the media data
// (mdat), every chunk offset (stco, co64) moved by what the moov grew. Any udta the moov had is replaced.

import java.io.ByteArrayOutputStream
import java.io.DataOutputStream
import java.io.File
import java.io.RandomAccessFile
import java.nio.ByteBuffer

object Mp4Cover {

    private class Box(val type: String, val start: Long, val size: Long, val header: Int)

    private fun boxes(data: ByteBuffer, from: Int, to: Int): List<Box> {
        val found = mutableListOf<Box>()
        var at = from
        while (at + 8 <= to) {
            var size = data.getInt(at).toLong() and 0xffffffffL
            val type = String(ByteArray(4) { data.get(at + 4 + it) }, Charsets.ISO_8859_1)
            var header = 8
            if (size == 1L) {
                size = data.getLong(at + 8)
                header = 16
            } else if (size == 0L) {
                size = (to - at).toLong()
            }
            if (size < header || at + size > to) break
            found.add(Box(type, at.toLong(), size, header))
            at += size.toInt()
        }
        return found
    }

    private fun topLevel(file: RandomAccessFile): List<Box> {
        val found = mutableListOf<Box>()
        var at = 0L
        val length = file.length()
        val head = ByteArray(16)
        while (at + 8 <= length) {
            file.seek(at)
            file.readFully(head, 0, 8)
            var size = ByteBuffer.wrap(head, 0, 8).int.toLong() and 0xffffffffL
            val type = String(head, 4, 4, Charsets.ISO_8859_1)
            var header = 8
            if (size == 1L) {
                file.readFully(head, 8, 8)
                size = ByteBuffer.wrap(head, 8, 8).long
                header = 16
            } else if (size == 0L) {
                size = length - at
            }
            if (size < header) break
            found.add(Box(type, at, size, header))
            at += size
        }
        return found
    }

    private fun box(type: String, body: ByteArray): ByteArray {
        val out = ByteArrayOutputStream()
        DataOutputStream(out).apply {
            writeInt(8 + body.size)
            write(type.toByteArray(Charsets.ISO_8859_1))
            write(body)
        }
        return out.toByteArray()
    }

    private fun udta(jpeg: ByteArray): ByteArray {
        val data = box("data", ByteBuffer.allocate(8 + jpeg.size).putInt(13).putInt(0).put(jpeg).array())     // 13: JPEG
        val ilst = box("ilst", box("covr", data))
        val hdlr = box("hdlr", ByteBuffer.allocate(25).putInt(0).putInt(0).put("mdir".toByteArray(Charsets.ISO_8859_1))
            .put("appl".toByteArray(Charsets.ISO_8859_1)).putInt(0).putInt(0).put(0.toByte()).array())
        val meta = box("meta", ByteBuffer.allocate(4 + hdlr.size + ilst.size).putInt(0).put(hdlr).put(ilst).array())
        return box("udta", meta)
    }

    // Every stco / co64 entry under trak/mdia/minf/stbl moved by delta
    private fun shift(moov: ByteBuffer, from: Int, to: Int, delta: Long) {
        for (b in boxes(moov, from, to)) {
            val start = b.start.toInt() + b.header
            val end = (b.start + b.size).toInt()
            when (b.type) {
                "trak", "mdia", "minf", "stbl" -> shift(moov, start, end, delta)
                "stco" -> {
                    val count = moov.getInt(start + 4)
                    for (i in 0 until count) {
                        val at = start + 8 + i * 4
                        moov.putInt(at, ((moov.getInt(at).toLong() and 0xffffffffL) + delta).toInt())
                    }
                }
                "co64" -> {
                    val count = moov.getInt(start + 4)
                    for (i in 0 until count) {
                        val at = start + 8 + i * 8
                        moov.putLong(at, moov.getLong(at) + delta)
                    }
                }
            }
        }
    }

    fun embed(file: File, jpeg: ByteArray) {
        val out = File(file.parentFile, file.name + ".cover")
        RandomAccessFile(file, "r").use { input ->
            val top = topLevel(input)
            val moov = top.firstOrNull { it.type == "moov" } ?: throw IllegalStateException("no moov")
            val mdat = top.firstOrNull { it.type == "mdat" } ?: throw IllegalStateException("no mdat")
            if (moov.header != 8) throw IllegalStateException("a 64-bit moov")
            val old = ByteArray(moov.size.toInt())
            input.seek(moov.start)
            input.readFully(old)
            val buffer = ByteBuffer.wrap(old)
            // its children, without an udta of its own, then ours
            val children = boxes(buffer, 8, old.size).filter { it.type != "udta" }
            val body = ByteArrayOutputStream()
            for (c in children) body.write(old, c.start.toInt(), c.size.toInt())
            body.write(udta(jpeg))
            val built = box("moov", body.toByteArray())
            val grown = built.size.toLong() - moov.size
            val rebuilt = ByteBuffer.wrap(built)
            if (moov.start < mdat.start && grown != 0L) {
                shift(rebuilt, 8, built.size, grown)
            }
            RandomAccessFile(out, "rw").use { output ->
                output.setLength(0)
                val copy = ByteArray(256 * 1024)
                for (b in top) {
                    if (b.type == "moov") {
                        output.write(built)
                        continue
                    }
                    input.seek(b.start)
                    var left = b.size
                    while (left > 0) {
                        val n = input.read(copy, 0, minOf(copy.size.toLong(), left).toInt())
                        if (n < 0) break
                        output.write(copy, 0, n)
                        left -= n
                    }
                }
            }
        }
        if (!out.renameTo(file)) {
            out.delete()
            throw IllegalStateException("not replaced")
        }
    }
}
