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

    override fun initialize() {
        super.initialize()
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
        super.invalidate()
    }

    private fun route(device: AudioDeviceInfo?) {
        UiThreadUtil.runOnUiThread { MusicService.preferredOutput = device }
    }

    private fun key(device: AudioDeviceInfo) = "${device.type}:${device.productName}"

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

    // The outputs to choose from, and which plays now: [{id, name, kind, current}]
    @ReactMethod
    fun list(promise: Promise) {
        try {
            val now = playing()?.id
            val result = Arguments.createArray()
            for (device in outputs()) {
                val item = Arguments.createMap()
                item.putInt("id", device.id)
                item.putString("name", label(device))
                item.putString("kind", kind(device))
                item.putBoolean("current", device.id == now)
                result.pushMap(item)
            }
            promise.resolve(result)
        } catch (e: Exception) {
            promise.reject("output", e)
        }
    }

    // One of list()'s outputs for our player (remembered), or 0: Android's choice again
    @ReactMethod
    fun select(id: Int, promise: Promise) {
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

    // The output media plays on now, by name ("Phone speaker", "Headphones", a Bluetooth device's own name)
    @ReactMethod
    fun current(promise: Promise) {
        try {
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

        // what can play music (not the earpiece, SCO, telephony, buses)
        private val MEDIA = setOf(
            AudioDeviceInfo.TYPE_BUILTIN_SPEAKER, AudioDeviceInfo.TYPE_WIRED_HEADPHONES,
            AudioDeviceInfo.TYPE_WIRED_HEADSET, AudioDeviceInfo.TYPE_USB_DEVICE, AudioDeviceInfo.TYPE_USB_HEADSET,
            AudioDeviceInfo.TYPE_USB_ACCESSORY, AudioDeviceInfo.TYPE_DOCK, AudioDeviceInfo.TYPE_HDMI,
            AudioDeviceInfo.TYPE_HDMI_ARC, AudioDeviceInfo.TYPE_HDMI_EARC, AudioDeviceInfo.TYPE_LINE_DIGITAL,
            AudioDeviceInfo.TYPE_LINE_ANALOG, AudioDeviceInfo.TYPE_AUX_LINE, AudioDeviceInfo.TYPE_BLUETOOTH_A2DP,
            AudioDeviceInfo.TYPE_BLE_HEADSET, AudioDeviceInfo.TYPE_BLE_SPEAKER,
        )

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
