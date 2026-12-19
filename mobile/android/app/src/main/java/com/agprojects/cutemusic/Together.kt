package com.agprojects.cutemusic

// This phone playing along with the player it follows (src/together.ts): the JavaScript side of TogetherEngine (the
// sound and its place in time) and TogetherPlayer (Android's decoder and output). Here: started and stopped, its songs,
// volume and delay, its status told (TogetherStatus); the audio focus (a call: silent meanwhile; another app's music:
// stopped); and TogetherService, the sound going on with the screen off.

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.media.AudioManager
import android.net.Uri
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.media.AudioAttributesCompat
import androidx.media.AudioFocusRequestCompat
import androidx.media.AudioManagerCompat
import com.agprojects.usbaudio.CuteAudio
import com.doublesymmetry.trackplayer.service.MusicService
import com.facebook.react.ReactPackage
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.modules.core.DeviceEventManagerModule
import com.facebook.react.uimanager.ViewManager
import org.json.JSONArray

class TogetherModule(context: ReactApplicationContext) : ReactContextBaseJavaModule(context) {

    override fun getName() = "Together"

    private val handler = Handler(Looper.getMainLooper())
    private var engine: TogetherEngine? = null
    private var player: TogetherPlayer? = null
    private var focus: AudioFocusRequestCompat? = null
    private var gain = 1f
    private var silent = false          // (the audio focus lost for a while)

    private fun emit(status: String, offBy: Double) {
        try {
            reactApplicationContext
                .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
                .emit("TogetherStatus", Arguments.createMap().apply {
                    putString("status", status)
                    putDouble("offBy", offBy * 1000)
                })
        } catch (e: Exception) {
            Log.w(TAG, "status", e)
        }
    }

    @ReactMethod
    fun addListener(eventName: String) {}

    @ReactMethod
    fun removeListeners(count: Double) {}

    // name, address: the player played along with; phone: it is a phone. Answers why not, or null
    @ReactMethod
    fun start(name: String, address: String, phone: Boolean, delay: Double, volume: Double, promise: Promise) {
        handler.post {
            end()
            val uri = Uri.parse(address)
            val host = uri.host
            if (host == null) {
                promise.resolve("no address")
                return@post
            }
            CuteAudio.direct?.let {
                promise.resolve("not on ${it.name} (direct): choose another output")
                return@post
            }
            gain = volume.toFloat()
            silent = false
            if (!askFocus()) {
                promise.resolve("another app holds the sound (a call?)")
                return@post
            }
            TogetherPlayer.route(MusicService.preferredOutput)
            val made = TogetherPlayer(reactApplicationContext, phone, object : TogetherPlayer.Listener {
                override fun told(status: String, off: Double) = emit(status, off)

                override fun log(text: String) {
                    Log.i(TAG, text)
                }
            })
            player = made
            engine = TogetherEngine(made, name, host, uri.port).also {
                it.setDelay(delay / 1000)
                it.setVolume(gain)
                it.start()
            }
            current = this
            TogetherService.start(reactApplicationContext, name)
            promise.resolve(null)
        }
    }

    // [{library, rel, urls}]: the song playing and those after it, as the leader names them
    @ReactMethod
    fun songs(json: String) {
        val list = ArrayList<TogetherEngine.Song>()
        try {
            val all = JSONArray(json)
            for (i in 0 until all.length()) {
                val item = all.getJSONObject(i)
                val urls = item.getJSONArray("urls")
                list.add(TogetherEngine.Song(item.optString("library"), item.optString("rel"), List(urls.length()) { urls.getString(it) }))
            }
        } catch (e: Exception) {
            Log.w(TAG, "songs", e)
        }
        handler.post { engine?.setSongs(list) }
    }

    // The leader told something: asked where it is at once
    @ReactMethod
    fun news() {
        engine?.nudge()
    }

    @ReactMethod
    fun set(delay: Double, volume: Double) {
        handler.post {
            gain = volume.toFloat()
            engine?.setDelay(delay / 1000)
            engine?.setVolume(if (silent) 0f else gain)
        }
    }

    @ReactMethod
    fun stop() {
        handler.post { end() }
    }

    private fun end() {
        val was = engine ?: return
        engine = null
        was.stop()
        player?.let { old -> handler.postDelayed({ old.close() }, 1500) }       // (its threads done with the files)
        player = null
        if (current === this) current = null
        focus?.let { AudioManagerCompat.abandonAudioFocusRequest(audio, it) }
        focus = null
        TogetherService.stop(reactApplicationContext)
    }

    private val audio get() = reactApplicationContext.getSystemService(Context.AUDIO_SERVICE) as AudioManager

    private fun askFocus(): Boolean {
        val request = AudioFocusRequestCompat.Builder(AudioManagerCompat.AUDIOFOCUS_GAIN)
            .setAudioAttributes(
                AudioAttributesCompat.Builder().setUsage(AudioAttributesCompat.USAGE_MEDIA)
                    .setContentType(AudioAttributesCompat.CONTENT_TYPE_MUSIC).build()
            )
            .setOnAudioFocusChangeListener({ change ->
                when (change) {
                    AudioManager.AUDIOFOCUS_GAIN -> hush(false)
                    AudioManager.AUDIOFOCUS_LOSS_TRANSIENT -> hush(true)
                    AudioManager.AUDIOFOCUS_LOSS -> {
                        Log.i(TAG, "another app plays: stopped")
                        end()
                        emit("stopped", 0.0)
                    }
                }
            }, handler)
            .build()
        focus = request
        return AudioManagerCompat.requestAudioFocus(audio, request) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
    }

    private fun hush(on: Boolean) {
        silent = on
        engine?.setVolume(if (on) 0f else gain)
    }

    override fun invalidate() {
        handler.post { end() }
        super.invalidate()
    }

    companion object {
        private const val TAG = "Together"

        @Volatile
        private var current: TogetherModule? = null

        // (the notification's Stop)
        fun stopped() {
            val module = current ?: return
            module.handler.post {
                module.end()
                module.emit("stopped", 0.0)
            }
        }
    }
}

// The sound going on with the screen off or the app in the background: a foreground service (its notification names
// the player played along with, and stops it), the CPU and the Wi-Fi held.
class TogetherService : Service() {

    private var cpu: PowerManager.WakeLock? = null
    private var wifi: WifiManager.WifiLock? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == STOP) {
            TogetherModule.stopped()        // (which stops this service)
            return START_NOT_STICKY
        }
        val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (Build.VERSION.SDK_INT >= 26) {
            manager.createNotificationChannel(NotificationChannel(CHANNEL, "Play together", NotificationManager.IMPORTANCE_LOW))
        }
        val open = packageManager.getLaunchIntentForPackage(packageName)?.let {
            PendingIntent.getActivity(this, 0, it, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        }
        val end = PendingIntent.getService(
            this, 1, Intent(this, TogetherService::class.java).setAction(STOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        val notification: Notification = NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(android.R.drawable.ic_media_play)
            .setContentTitle("Playing together with ${intent?.getStringExtra(NAME) ?: "another player"}")
            .setOngoing(true)
            .setContentIntent(open)
            .addAction(0, "Stop here", end)
            .build()
        if (Build.VERSION.SDK_INT >= 29) {
            startForeground(ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK)
        } else {
            startForeground(ID, notification)
        }
        hold()
        return START_NOT_STICKY
    }

    private fun hold() {
        if (cpu != null) return
        try {
            cpu = (getSystemService(Context.POWER_SERVICE) as PowerManager)
                .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "AGCuteMusic:together").apply { acquire() }
            @Suppress("DEPRECATION")
            wifi = (applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager)
                .createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "AGCuteMusic:together").apply { acquire() }
        } catch (e: Exception) {
            Log.w("Together", "not kept awake", e)
        }
    }

    override fun onDestroy() {
        try {
            cpu?.release()
            wifi?.release()
        } catch (e: Exception) {
            Log.w("Together", "kept awake", e)
        }
        cpu = null
        wifi = null
        super.onDestroy()
    }

    companion object {
        private const val CHANNEL = "together"
        private const val ID = 4712
        private const val NAME = "name"
        private const val STOP = "com.agprojects.cutemusic.TOGETHER_STOP"

        // (stopped a little later, not if started again meanwhile: a service stopped before it has shown its
        // notification is an error that ends the app)
        private val handler = Handler(Looper.getMainLooper())
        private var stopping: Runnable? = null

        fun start(context: Context, name: String) {
            stopping?.let { handler.removeCallbacks(it) }
            stopping = null
            try {
                val intent = Intent(context, TogetherService::class.java).putExtra(NAME, name)
                if (Build.VERSION.SDK_INT >= 26) context.startForegroundService(intent) else context.startService(intent)
            } catch (e: Exception) {
                // (asked by another player while the app is in the background: Android may not allow it; it plays as
                // long as Android lets the app run)
                Log.w("Together", "its service does not start: $e")
            }
        }

        fun stop(context: Context) {
            stopping?.let { handler.removeCallbacks(it) }
            stopping = Runnable { context.stopService(Intent(context, TogetherService::class.java)) }
                .also { handler.postDelayed(it, 3000) }
        }
    }
}

class TogetherPackage : ReactPackage {
    override fun createNativeModules(context: ReactApplicationContext): List<NativeModule> = listOf(TogetherModule(context))

    override fun createViewManagers(context: ReactApplicationContext): List<ViewManager<*, *>> = emptyList()
}
