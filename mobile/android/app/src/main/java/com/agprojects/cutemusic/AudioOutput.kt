package com.agprojects.cutemusic

// Where the music plays (src/output.ts): the outputs Android has (the speaker, headphones, USB DACs and S/PDIF
// adapters, HDMI, Bluetooth), one of them chosen for our player only (ExoPlayer's preferred device, set through
// the patched MusicService) and remembered, applied again whenever it is plugged back in; a newly plugged USB/HDMI
// output announced to JS (AudioOutputAdded), which offers it; the system's output switcher for the rest (cast).
// Android's switcher alone does not list a USB S/PDIF adapter, nor send media to it when wired headphones are in.

import android.content.Context
import android.content.Intent
import android.media.AudioDeviceCallback
import android.media.AudioAttributes
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.media.MediaRouter2
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import com.facebook.react.ReactPackage
import com.facebook.react.bridge.NativeModule
import com.doublesymmetry.trackplayer.service.MusicService
import com.agprojects.usbaudio.CuteAudio
import android.content.BroadcastReceiver
import android.content.IntentFilter
import android.hardware.usb.UsbDevice
import android.hardware.usb.UsbManager
import android.util.Log
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.UiThreadUtil
import com.facebook.react.modules.core.DeviceEventManagerModule
import com.facebook.react.uimanager.ViewManager

class AudioOutputModule(context: ReactApplicationContext) : ReactContextBaseJavaModule(context) {

    override fun getName() = "AudioOutput"

    private val audio get() = reactApplicationContext.getSystemService(AudioManager::class.java)!!
    private val prefs get() = reactApplicationContext.getSharedPreferences("audio-output", Context.MODE_PRIVATE)
    private var callback: AudioDeviceCallback? = null
    private var usbReceiver: BroadcastReceiver? = null

    override fun initialize() {
        super.initialize()
        instance = this
        // a USB audio device driven directly (usbaudio): its events in the log and to JS; the one used last opened
        // again when it is there (now, or once plugged in)
        CuteAudio.listener = { event, name ->
            Log.i("AudioOutput", "direct: $event $name")
            val data = Arguments.createMap()
            data.putString("event", event)
            data.putString("name", name)
            try {
                reactApplicationContext
                    .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
                    .emit("AudioOutputDirect", data)
            } catch (e: Exception) {
            }
        }
        reopenDirect(CuteAudio.devices(reactApplicationContext))
        val receiver = object : BroadcastReceiver() {
            override fun onReceive(context: Context, intent: Intent) {
                val device: UsbDevice? = if (Build.VERSION.SDK_INT >= 33) {
                    intent.getParcelableExtra(UsbManager.EXTRA_DEVICE, UsbDevice::class.java)
                } else {
                    @Suppress("DEPRECATION") intent.getParcelableExtra(UsbManager.EXTRA_DEVICE)
                }
                if (device != null) reopenDirect(listOf(device))
            }
        }
        val filter = IntentFilter(UsbManager.ACTION_USB_DEVICE_ATTACHED)
        if (Build.VERSION.SDK_INT >= 33) {
            reactApplicationContext.registerReceiver(receiver, filter, Context.RECEIVER_NOT_EXPORTED)
        } else {
            reactApplicationContext.registerReceiver(receiver, filter)
        }
        usbReceiver = receiver
        var initial = true  // (the callback is first called with the outputs there already: not new)
        val cb = object : AudioDeviceCallback() {
            override fun onAudioDevicesAdded(added: Array<out AudioDeviceInfo>) {
                val outputs = added.filter { it.isSink && it.type in MEDIA }
                val wanted = prefs.getString(PREFERRED, null)
                outputs.firstOrNull { key(it) == wanted }?.let { route(it) }
                if (!initial) {
                    outputs.filter { it.type in OFFERED && key(it) != wanted }.forEach { emit("AudioOutputAdded", it) }
                }
                initial = false
            }

            override fun onAudioDevicesRemoved(removed: Array<out AudioDeviceInfo>) {
                // (the remembered one stays remembered, for when it is back; meanwhile Android's choice)
                if (removed.any { it.id == MusicService.preferredOutput?.id }) route(null)
            }
        }
        callback = cb
        audio.registerAudioDeviceCallback(cb, Handler(Looper.getMainLooper()))
    }

    override fun invalidate() {
        callback?.let { audio.unregisterAudioDeviceCallback(it) }
        callback = null
        usbReceiver?.let {
            try {
                reactApplicationContext.unregisterReceiver(it)
            } catch (e: Exception) {
            }
        }
        usbReceiver = null
        super.invalidate()
    }

    private fun route(device: AudioDeviceInfo?) {
        UiThreadUtil.runOnUiThread {
            MusicService.preferredOutput = device
            TogetherPlayer.route(device)        // (and the music played along with another player)
        }
    }

    private fun key(device: AudioDeviceInfo) = "${device.type}:${device.productName}"

    // a USB device driven directly: known again by its ids and name (its device name changes from plug to plug)
    private fun directKey(device: UsbDevice) = "${device.vendorId}:${device.productId}:${device.productName}"

    private fun directLabel(name: String) = "$name (direct)"

    private fun reopenDirect(devices: List<UsbDevice>) {
        val wanted = prefs.getString(DIRECT, null) ?: return
        val device = devices.firstOrNull { directKey(it) == wanted } ?: return
        UiThreadUtil.runOnUiThread {
            CuteAudio.select(reactApplicationContext, device) { ok -> Log.i("AudioOutput", "direct ${device.productName} again: $ok") }
        }
    }

    private fun outputs() = audio.getDevices(AudioManager.GET_DEVICES_OUTPUTS)
        .filter { it.type in MEDIA }
        .distinctBy { key(it) }

    private fun emit(event: String, device: AudioDeviceInfo) {
        val data = Arguments.createMap()
        data.putInt("id", device.id)
        data.putString("name", label(device))
        try {
            reactApplicationContext
                .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
                .emit(event, data)
        } catch (e: Exception) {
        }
    }

    // The outputs to choose from, and which plays now: [{id, name, kind, current}]; the USB audio devices also as
    // driven directly (kind "direct", a negative id: minus the USB device id)
    @ReactMethod
    fun list(promise: Promise) {
        try {
            val direct = CuteAudio.direct
            val now = if (direct == null) playing()?.id else null
            val result = Arguments.createArray()
            for (device in outputs()) {
                val item = Arguments.createMap()
                item.putInt("id", device.id)
                item.putString("name", label(device))
                item.putString("kind", kind(device))
                item.putBoolean("current", device.id == now)
                result.pushMap(item)
            }
            for (device in CuteAudio.devices(reactApplicationContext)) {
                val item = Arguments.createMap()
                item.putInt("id", -device.deviceId)
                item.putString("name", directLabel(device.productName?.takeIf { it.isNotBlank() } ?: "USB audio"))
                item.putString("kind", "direct")
                item.putBoolean("current", direct?.device?.deviceName == device.deviceName)
                result.pushMap(item)
            }
            promise.resolve(result)
        } catch (e: Exception) {
            promise.reject("output", e)
        }
    }

    // Every USB device the phone sees, for the log: "name vid:pid classes" (the direct outputs are those with audio)
    @ReactMethod
    fun usbDevices(promise: Promise) {
        try {
            val manager = reactApplicationContext.getSystemService(UsbManager::class.java)
            val result = Arguments.createArray()
            manager?.deviceList?.values?.forEach { d ->
                val classes = (0 until d.interfaceCount).map { d.getInterface(it) }
                    .joinToString("/") { "${it.interfaceClass}.${it.interfaceSubclass}" }
                result.pushString("${d.productName} ${"%04x:%04x".format(d.vendorId, d.productId)} [$classes]")
            }
            promise.resolve(result)
        } catch (e: Exception) {
            promise.resolve(null)
        }
    }

    // One of list()'s outputs for our player (remembered), or 0: Android's choice again; a negative id: a USB device
    // driven directly (asking for the permission first, the first time)
    @ReactMethod
    fun select(id: Int, promise: Promise) {
        if (id < 0) {
            val usb = CuteAudio.devices(reactApplicationContext).firstOrNull { it.deviceId == -id }
            if (usb == null) {
                promise.resolve(false)
                return
            }
            UiThreadUtil.runOnUiThread {
                CuteAudio.select(reactApplicationContext, usb) { ok ->
                    if (ok) prefs.edit().putString(DIRECT, directKey(usb)).apply()
                    promise.resolve(ok)
                }
            }
            return
        }
        // an output of Android's: the direct one let go
        CuteAudio.release()
        prefs.edit().remove(DIRECT).apply()
        val device = if (id == 0) null else outputs().firstOrNull { it.id == id }
        if (id != 0 && device == null) {
            promise.resolve(false)
            return
        }
        val edit = prefs.edit()
        if (device == null) edit.remove(PREFERRED) else edit.putString(PREFERRED, key(device))
        edit.apply()
        route(device)
        promise.resolve(true)
    }

    @ReactMethod
    fun showPicker() {
        val context = reactApplicationContext
        UiThreadUtil.runOnUiThread {
            if (Build.VERSION.SDK_INT >= 34) {
                try {
                    if (MediaRouter2.getInstance(context).showSystemOutputSwitcher()) return@runOnUiThread
                } catch (e: Exception) {
                }
            }
            // Android 11-13: the media output panel; before: the Bluetooth settings
            val intent = if (Build.VERSION.SDK_INT >= 30) {
                Intent("android.settings.panel.action.MEDIA_OUTPUT")
                    .putExtra("com.android.settings.panel.extra.PACKAGE_NAME", context.packageName)
            } else {
                Intent(Settings.ACTION_BLUETOOTH_SETTINGS)
            }
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            try {
                (context.currentActivity ?: context).startActivity(intent)
            } catch (e: Exception) {
                try {
                    context.startActivity(Intent(Settings.ACTION_SOUND_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                } catch (e: Exception) {
                }
            }
        }
    }

    // Where Android really sends our music now: the player's AudioTrack's routed device (MusicService), by name;
    // null when not playing or not known. Shown beside the chosen output: a firmware that ignores the choice (a FiiO
    // player on Android 10) shows here
    @ReactMethod
    fun routed(promise: Promise) {
        try {
            val direct = CuteAudio.routedDirect()
            promise.resolve(direct?.let { directLabel(it) } ?: CuteAudio.routedAndroid()?.let { label(it) })
        } catch (e: Exception) {
            promise.resolve(null)
        }
    }

    // The output media plays on now, by name ("Phone speaker", "Headphones", a Bluetooth device's own name)
    // The music on a Sonos room (src/sonos.ts): the volume keys set the room's volume (0..100), told to JS
    // (RemoteVolume) which sends it there; volume < 0: the phone's own volume again. Called again with the room's
    // volume when it changes there.
    private var remote: androidx.media.VolumeProviderCompat? = null

    // The phone a remote (following a player on the LAN, or a Sonos room: src/volume.ts): the volume keys, while the
    // app is in front, told to JS (VolumeKey: direction +1 / -1) instead of setting the phone's own volume
    @ReactMethod
    fun captureVolumeKeys(on: Boolean) {
        capturing = on
        Log.i("AudioOutput", "volume keys ${if (on) "to the music played elsewhere" else "the phone's"}")
    }

    private fun volumeKey(direction: Int): Boolean {
        if (!capturing || !reactApplicationContext.hasActiveReactInstance()) {
            return false
        }
        val data = Arguments.createMap()
        data.putInt("direction", direction)
        reactApplicationContext
            .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
            .emit("VolumeKey", data)
        return true
    }

    // A keyboard's space (MainActivity), told to JS (SpaceKey)
    private fun spaceKey(): Boolean {
        if (!reactApplicationContext.hasActiveReactInstance()) {
            return false
        }
        reactApplicationContext
            .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
            .emit("SpaceKey", null)
        return true
    }

    @ReactMethod
    fun remoteVolume(volume: Int) {
        UiThreadUtil.runOnUiThread {
            val player = com.doublesymmetry.kotlinaudio.players.BaseAudioPlayer.current
            if (volume < 0) {
                if (remote != null) {
                    remote = null
                    player?.setRemoteVolume(null)
                    Log.i("AudioOutput", "volume keys: the phone's")
                }
                return@runOnUiThread
            }
            val provider = remote
            if (provider != null) {
                provider.currentVolume = volume.coerceIn(0, 100)
                return@runOnUiThread
            }
            val made = object : androidx.media.VolumeProviderCompat(VOLUME_CONTROL_ABSOLUTE, 100, volume.coerceIn(0, 100)) {
                override fun onSetVolumeTo(volume: Int) = told(volume)
                override fun onAdjustVolume(direction: Int) = told(currentVolume + direction * 2)

                private fun told(value: Int) {
                    val v = value.coerceIn(0, 100)
                    currentVolume = v
                    val data = Arguments.createMap()
                    data.putInt("volume", v)
                    try {
                        reactApplicationContext
                            .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
                            .emit("RemoteVolume", data)
                    } catch (e: Exception) {
                        Log.w("AudioOutput", "remote volume: $e")
                    }
                }
            }
            remote = made
            player?.setRemoteVolume(made)
            Log.i("AudioOutput", "volume keys: a remote volume (${player != null})")
        }
    }

    @ReactMethod
    fun current(promise: Promise) {
        try {
            CuteAudio.direct?.let {
                promise.resolve(directLabel(it.name))
                return
            }
            promise.resolve(playing()?.let { label(it) } ?: "Phone speaker")
        } catch (e: Exception) {
            promise.resolve(null)
        }
    }

    // ours if one was chosen (and is there), else where Android sends media
    private fun playing(): AudioDeviceInfo? {
        MusicService.preferredOutput?.let { chosen ->
            if (outputs().any { it.id == chosen.id }) return chosen
        }
        return if (Build.VERSION.SDK_INT >= 33) {
            val media = AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA).build()
            audio.getAudioDevicesForAttributes(media).firstOrNull()?.let { attributes ->
                audio.getDevices(AudioManager.GET_DEVICES_OUTPUTS).firstOrNull {
                    it.type == attributes.type && (attributes.address.isEmpty() || it.address == attributes.address)
                }
            } ?: likeliest(audio)
        } else {
            likeliest(audio)
        }
    }

    // (before Android 13: no asking where media goes) what Android routes to when it is connected
    private fun likeliest(audio: AudioManager): AudioDeviceInfo? {
        val rank = listOf(
            AudioDeviceInfo.TYPE_BLUETOOTH_A2DP, AudioDeviceInfo.TYPE_BLE_HEADSET, AudioDeviceInfo.TYPE_BLE_SPEAKER,
            AudioDeviceInfo.TYPE_USB_HEADSET, AudioDeviceInfo.TYPE_USB_DEVICE, AudioDeviceInfo.TYPE_WIRED_HEADPHONES,
            AudioDeviceInfo.TYPE_WIRED_HEADSET, AudioDeviceInfo.TYPE_HDMI, AudioDeviceInfo.TYPE_BUILTIN_SPEAKER,
        )
        return audio.getDevices(AudioManager.GET_DEVICES_OUTPUTS)
            .filter { it.type in rank }
            .minByOrNull { rank.indexOf(it.type) }
    }

    private fun label(device: AudioDeviceInfo): String {
        val name = device.productName?.toString()?.takeIf { it.isNotBlank() && it != Build.MODEL }
        return when (device.type) {
            AudioDeviceInfo.TYPE_BUILTIN_SPEAKER, AudioDeviceInfo.TYPE_BUILTIN_EARPIECE -> "Phone speaker"
            AudioDeviceInfo.TYPE_WIRED_HEADPHONES, AudioDeviceInfo.TYPE_WIRED_HEADSET -> "Headphones"
            AudioDeviceInfo.TYPE_USB_DEVICE, AudioDeviceInfo.TYPE_USB_HEADSET -> name ?: "USB audio"
            AudioDeviceInfo.TYPE_HDMI, AudioDeviceInfo.TYPE_HDMI_ARC, AudioDeviceInfo.TYPE_HDMI_EARC -> name ?: "HDMI"
            AudioDeviceInfo.TYPE_LINE_DIGITAL -> name ?: "Digital out"
            AudioDeviceInfo.TYPE_LINE_ANALOG, AudioDeviceInfo.TYPE_AUX_LINE -> name ?: "Line out"
            AudioDeviceInfo.TYPE_DOCK, AudioDeviceInfo.TYPE_USB_ACCESSORY -> name ?: "Dock"
            else -> name ?: "Bluetooth"
        }
    }

    private fun kind(device: AudioDeviceInfo) = when (device.type) {
        AudioDeviceInfo.TYPE_BUILTIN_SPEAKER -> "speaker"
        AudioDeviceInfo.TYPE_WIRED_HEADPHONES, AudioDeviceInfo.TYPE_WIRED_HEADSET -> "headphones"
        AudioDeviceInfo.TYPE_USB_DEVICE, AudioDeviceInfo.TYPE_USB_HEADSET, AudioDeviceInfo.TYPE_USB_ACCESSORY,
        AudioDeviceInfo.TYPE_DOCK -> "usb"
        AudioDeviceInfo.TYPE_HDMI, AudioDeviceInfo.TYPE_HDMI_ARC, AudioDeviceInfo.TYPE_HDMI_EARC -> "hdmi"
        AudioDeviceInfo.TYPE_LINE_DIGITAL, AudioDeviceInfo.TYPE_LINE_ANALOG, AudioDeviceInfo.TYPE_AUX_LINE -> "line"
        else -> "bluetooth"
    }

    companion object {
        private const val PREFERRED = "preferred"
        private const val DIRECT = "direct"

        // what can play music (not the earpiece, SCO, telephony, buses)
        private val MEDIA = setOf(
            AudioDeviceInfo.TYPE_BUILTIN_SPEAKER, AudioDeviceInfo.TYPE_WIRED_HEADPHONES,
            AudioDeviceInfo.TYPE_WIRED_HEADSET, AudioDeviceInfo.TYPE_USB_DEVICE, AudioDeviceInfo.TYPE_USB_HEADSET,
            AudioDeviceInfo.TYPE_USB_ACCESSORY, AudioDeviceInfo.TYPE_DOCK, AudioDeviceInfo.TYPE_HDMI,
            AudioDeviceInfo.TYPE_HDMI_ARC, AudioDeviceInfo.TYPE_HDMI_EARC, AudioDeviceInfo.TYPE_LINE_DIGITAL,
            AudioDeviceInfo.TYPE_LINE_ANALOG, AudioDeviceInfo.TYPE_AUX_LINE, AudioDeviceInfo.TYPE_BLUETOOTH_A2DP,
            AudioDeviceInfo.TYPE_BLE_HEADSET, AudioDeviceInfo.TYPE_BLE_SPEAKER,
        )

        @Volatile
        private var instance: AudioOutputModule? = null
        @Volatile
        private var capturing = false

        // A volume key pressed (MainActivity): true when it goes to the music played elsewhere (taken)
        fun volumeKey(down: Boolean, direction: Int): Boolean {
            val module = instance ?: return false
            if (!capturing) {
                return false
            }
            return if (down) module.volumeKey(direction) else true
        }

        // A keyboard's space pressed (MainActivity): true when JS was told
        fun spaceKey(): Boolean = instance?.spaceKey() ?: false

        // plugged in: offered at once (a DAC, an S/PDIF adapter, a TV), as FiiO's player does
        private val OFFERED = setOf(
            AudioDeviceInfo.TYPE_USB_DEVICE, AudioDeviceInfo.TYPE_USB_HEADSET, AudioDeviceInfo.TYPE_USB_ACCESSORY,
            AudioDeviceInfo.TYPE_DOCK, AudioDeviceInfo.TYPE_HDMI, AudioDeviceInfo.TYPE_LINE_DIGITAL,
        )
    }
}

class AudioOutputPackage : ReactPackage {
    override fun createNativeModules(context: ReactApplicationContext): List<NativeModule> = listOf(AudioOutputModule(context))

    override fun createViewManagers(context: ReactApplicationContext): List<ViewManager<*, *>> = emptyList()
}
