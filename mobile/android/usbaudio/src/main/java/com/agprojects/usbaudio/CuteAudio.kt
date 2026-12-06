package com.agprojects.usbaudio

// Which output the player uses: Android's audio (null), or a USB audio device the app drives itself (direct). Opened
// here once the user allowed it (Android's USB permission dialog), closed when unplugged or given back. The player's
// sink (CuteAudioSink) follows it at its next buffer.

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.hardware.usb.UsbDevice
import android.hardware.usb.UsbManager
import android.media.AudioDeviceInfo
import android.os.Build
import android.util.Log

object CuteAudio {
    private const val TAG = "UsbAudio"
    private const val PERMISSION = "com.agprojects.usbaudio.USB_PERMISSION"

    /** The USB device the music goes to directly, or null: Android's audio */
    @Volatile
    var direct: UsbAudioDevice? = null
        private set

    /** What happened, for the app (log, the Output menu's name): "opened", "closed", "failed", "denied" */
    var listener: ((event: String, name: String) -> Unit)? = null

    @Volatile
    internal var sink: CuteAudioSink? = null

    private var receiver: BroadcastReceiver? = null

    /** The USB devices with audio playback, for the Output menu */
    fun devices(context: Context): List<UsbDevice> {
        val manager = context.getSystemService(UsbManager::class.java) ?: return emptyList()
        return manager.deviceList.values.filter { UsbAudioDevice.isAudio(it) }
    }

    /** The device used directly from the next buffer on: asked for first when the app may not use it yet */
    fun select(context: Context, device: UsbDevice, done: (Boolean) -> Unit) {
        val app = context.applicationContext
        val manager = app.getSystemService(UsbManager::class.java) ?: return done(false)
        register(app)
        if (direct?.device?.deviceName == device.deviceName) return done(true)
        if (manager.hasPermission(device)) {
            done(open(manager, device))
            return
        }
        pending = device to done
        val flags = if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0
        val intent = Intent(PERMISSION).setPackage(app.packageName)
        manager.requestPermission(device, PendingIntent.getBroadcast(app, 0, intent, flags))
    }

    private var pending: Pair<UsbDevice, (Boolean) -> Unit>? = null

    /** Back to Android's audio */
    fun release() {
        val device = direct ?: return
        direct = null
        // the sink lets go of its stream at its next buffer; the device closed after it (a moment later)
        Thread {
            Thread.sleep(500)
            device.close()
        }.start()
        listener?.invoke("closed", device.name)
    }

    /** The name of where the music really goes: the USB device (direct) when the sink plays on it, else null (ask
     *  routedAndroid()) */
    fun routedDirect(): String? = sink?.takeIf { it.onUsb }?.let { direct?.name }

    /** Where Android sends the player's audio track, when the sink uses Android's audio */
    fun routedAndroid(): AudioDeviceInfo? = sink?.androidRoutedDevice()

    internal fun failed(device: UsbAudioDevice) {
        if (direct === device) {
            direct = null
            Thread { device.close() }.start()
            listener?.invoke("failed", device.name)
        }
    }

    private fun open(manager: UsbManager, device: UsbDevice): Boolean {
        val connection = try {
            manager.openDevice(device)
        } catch (e: Exception) {
            Log.w(TAG, "${device.productName}: cannot open: $e")
            null
        } ?: return false
        val audio = try {
            UsbAudioDevice.open(device, connection)
        } catch (e: Exception) {
            Log.w(TAG, "${device.productName}: cannot read: $e")
            connection.close()
            null
        } ?: return false
        direct?.let { old -> Thread { old.close() }.start() }
        direct = audio
        Log.i(TAG, "${audio.name}: ${audio.alternates.joinToString { "${it.bits}/${it.channels}ch ${audio.ratesOf(it)}" }}")
        listener?.invoke("opened", audio.name)
        return true
    }

    private fun register(context: Context) {
        if (receiver != null) return
        val r = object : BroadcastReceiver() {
            override fun onReceive(context: Context, intent: Intent) {
                val device: UsbDevice? = if (Build.VERSION.SDK_INT >= 33) {
                    intent.getParcelableExtra(UsbManager.EXTRA_DEVICE, UsbDevice::class.java)
                } else {
                    @Suppress("DEPRECATION") intent.getParcelableExtra(UsbManager.EXTRA_DEVICE)
                }
                when (intent.action) {
                    PERMISSION -> {
                        val (wanted, done) = pending ?: return
                        pending = null
                        val granted = intent.getBooleanExtra(UsbManager.EXTRA_PERMISSION_GRANTED, false)
                        val manager = context.getSystemService(UsbManager::class.java)
                        if (granted && manager != null) {
                            done(open(manager, device ?: wanted))
                        } else {
                            listener?.invoke("denied", wanted.productName ?: "USB audio")
                            done(false)
                        }
                    }
                    UsbManager.ACTION_USB_DEVICE_DETACHED -> {
                        val gone = direct
                        if (gone != null && device != null && gone.device.deviceName == device.deviceName) {
                            direct = null
                            Thread { gone.close() }.start()
                            listener?.invoke("closed", gone.name)
                        }
                    }
                }
            }
        }
        val filter = IntentFilter().apply {
            addAction(PERMISSION)
            addAction(UsbManager.ACTION_USB_DEVICE_DETACHED)
        }
        if (Build.VERSION.SDK_INT >= 33) {
            // (our own PendingIntent and the system's DETACHED still come; other apps' broadcasts do not)
            context.registerReceiver(r, filter, Context.RECEIVER_NOT_EXPORTED)
        } else {
            context.registerReceiver(r, filter)
        }
        receiver = r
    }
}
