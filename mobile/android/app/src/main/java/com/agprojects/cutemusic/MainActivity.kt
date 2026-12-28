package com.agprojects.cutemusic

import android.content.Intent
import android.os.Bundle
import android.view.KeyEvent
import com.facebook.react.ReactActivity
import com.facebook.react.ReactActivityDelegate
import com.facebook.react.defaults.DefaultNewArchitectureEntryPoint.fabricEnabled
import com.facebook.react.defaults.DefaultReactActivityDelegate

class MainActivity : ReactActivity() {

  /**
   * Returns the name of the main component registered from JavaScript. This is used to schedule
   * rendering of the component.
   */
  override fun getMainComponentName(): String = "AGCuteMusic"

  // audio shared to the app (Telegram's Share...): copied into the phone's music and played (SharedAudio.kt)
  override fun onCreate(savedInstanceState: Bundle?) {
    SystemBarsModule.applyKept(this)      // (before the window is made: SystemBars.kt)
    super.onCreate(savedInstanceState)
    SharedAudioModule.received(this, intent)
  }

  // the volume keys, while the music plays elsewhere (a player followed, a Sonos room): its volume (AudioOutput.kt);
  // a keyboard's space: pause or resume (App.tsx SpaceKey), not a press of the view focused; typed as usual in a field
  override fun dispatchKeyEvent(event: KeyEvent): Boolean {
    val direction = when (event.keyCode) {
      KeyEvent.KEYCODE_VOLUME_UP -> 1
      KeyEvent.KEYCODE_VOLUME_DOWN -> -1
      else -> 0
    }
    if (direction != 0 && AudioOutputModule.volumeKey(event.action == KeyEvent.ACTION_DOWN, direction)) {
      return true
    }
    if (event.keyCode == KeyEvent.KEYCODE_SPACE && event.hasNoModifiers() &&
        currentFocus?.onCheckIsTextEditor() != true) {
      // (held down: once; its release kept too)
      if (event.action != KeyEvent.ACTION_DOWN || event.repeatCount > 0 || AudioOutputModule.spaceKey()) {
        return true
      }
    }
    return super.dispatchKeyEvent(event)
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    SharedAudioModule.received(this, intent)
  }

  /**
   * Returns the instance of the [ReactActivityDelegate]. We use [DefaultReactActivityDelegate]
   * which allows you to enable New Architecture with a single boolean flags [fabricEnabled]
   */
  override fun createReactActivityDelegate(): ReactActivityDelegate =
      DefaultReactActivityDelegate(this, mainComponentName, fabricEnabled)
}
