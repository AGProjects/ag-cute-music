package com.agprojects.cutemusic

// Where this phone's player is, for those playing along with it (GET /player/position: doc/player-sync.md part 3),
// answered from here without JavaScript (late, and stopped in the background). ExoPlayer's position is read on the
// main thread every 40 ms while somebody asks; which song it is: told by JavaScript (src/server.ts leading), by its URL.

import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import com.doublesymmetry.kotlinaudio.models.AudioPlayerState
import com.doublesymmetry.kotlinaudio.players.BaseAudioPlayer
import org.json.JSONArray
import org.json.JSONObject

object LeaderPosition {

    private class Sample(val state: String, val url: String, val position: Double, val at: Double)

    private val handler = Handler(Looper.getMainLooper())
    private val lock = Object()
    private var sample: Sample? = null      // (guarded by lock)
    private var asked = 0L
    private var looking = false

    // {by: ms this output is told to be later, sonos: it plays on a room, songs: {url: [library, path there]}}
    @Volatile
    private var told = JSONObject()

    fun tell(json: String) {
        told = JSONObject(json)
    }

    private val look = object : Runnable {
        override fun run() {
            val made = read()
            synchronized(lock) {
                sample = made
                lock.notifyAll()
                if (SystemClock.elapsedRealtime() - asked > 5000) {
                    looking = false
                    return
                }
            }
            handler.postDelayed(this, 40)
        }
    }

    private fun read(): Sample {
        val player = BaseAudioPlayer.current ?: return Sample("stopped", "", 0.0, time())
        return try {
            val url = player.currentItem?.audioUrl ?: ""
            // (a whole ms, cut: the middle of it)
            val position = player.position / 1000.0 + 0.0005
            val at = time()
            val state = when {
                player.isPlaying -> "playing"
                player.playWhenReady && (player.playerState == AudioPlayerState.LOADING ||
                    player.playerState == AudioPlayerState.BUFFERING || player.playerState == AudioPlayerState.READY) -> "starting"
                url.isEmpty() -> "stopped"
                else -> "paused"
            }
            Sample(state, url, position, at)
        } catch (e: Exception) {
            Sample("stopped", "", 0.0, time())      // (the player released)
        }
    }

    private fun time() = System.nanoTime() / 1e9

    fun answer(): String {
        val now = synchronized(lock) {
            val idle = SystemClock.elapsedRealtime() - asked > 1000
            asked = SystemClock.elapsedRealtime()
            if (idle) sample = null
            if (!looking) {
                looking = true
                handler.post(look)
            }
            if (sample == null) lock.wait(500)
            sample
        }
        val told = told
        val answer = JSONObject()
        answer.put("by", told.optDouble("by", 0.0))
        if (told.optBoolean("sonos")) answer.put("sonos", true)
        val song: JSONArray? = now?.let { told.optJSONObject("songs")?.optJSONArray(it.url) }
        val mono = time()
        answer.put("song", song ?: JSONObject.NULL)
        // (a song not told yet: a moment)
        answer.put("state", if (now == null || (song == null && now.state == "playing")) "starting" else now.state)
        answer.put("pos", if (now == null) 0.0 else if (now.state == "playing") now.position + mono - now.at else now.position)
        answer.put("mono", mono)
        return answer.toString()
    }
}
