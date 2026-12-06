package com.agprojects.usbaudio

// ExoPlayer's renderers as usual, its audio sink wrapped: Android's (DefaultAudioSink) or a USB device driven
// directly (CuteAudioSink), as the Output menu chose (CuteAudio).

import android.content.Context
import com.google.android.exoplayer2.DefaultRenderersFactory
import com.google.android.exoplayer2.audio.AudioSink

class CuteRenderersFactory(context: Context) : DefaultRenderersFactory(context) {
    override fun buildAudioSink(
        context: Context,
        enableFloatOutput: Boolean,
        enableAudioTrackPlaybackParams: Boolean,
        enableOffload: Boolean,
    ): AudioSink? {
        val android = super.buildAudioSink(context, enableFloatOutput, enableAudioTrackPlaybackParams, enableOffload)
            ?: return null
        return CuteAudioSink(android)
    }
}
