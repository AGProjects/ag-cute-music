package com.agprojects.cutemusic

import android.app.Application
import com.facebook.react.PackageList
import com.facebook.react.ReactApplication
import com.facebook.react.ReactHost
import com.facebook.react.ReactNativeApplicationEntryPoint.loadReactNative
import com.facebook.react.defaults.DefaultReactHost.getDefaultReactHost

class MainApplication : Application(), ReactApplication {

  override val reactHost: ReactHost by lazy {
    getDefaultReactHost(
      context = applicationContext,
      packageList =
        PackageList(this).packages.apply {
          add(MediaLibraryPackage())      // the phone's own music (MediaLibrary.kt)
          add(SystemBarsPackage())        // full screen in landscape (SystemBars.kt)
          add(LanRoutePackage())          // a VPN taking the LAN too (LanRoute.kt)
          add(AudioOutputPackage())       // where the music plays (AudioOutput.kt)
          add(UpdaterPackage())           // updating itself from the download server (Updater.kt)
          add(NoiseMeterPackage())        // the Recorder's microphone (NoiseMeter.kt)
          add(PlayerServerPackage())      // the player on the LAN, followed by others (PlayerServer.kt)
          add(TogetherPackage())          // playing along with another player, in time (Together.kt)
          add(SharedAudioPackage())       // audio shared from other apps (SharedAudio.kt)
          add(HapticsPackage())           // the volume knob's notches (Haptics.kt)
        },
    )
  }

  override fun onCreate() {
    super.onCreate()
    loadReactNative(this)
  }
}
