package com.agprojects.cutemusic

// The knob's detents (src/haptics.ts, src/KnobApplet.tsx): a short tick per notch, a firmer one at its ends. The
// view's own haptic feedback (no VIBRATE permission), so it follows the system's touch feedback setting.

import android.os.Build
import android.view.HapticFeedbackConstants
import com.facebook.react.ReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.UiThreadUtil
import com.facebook.react.uimanager.ViewManager

class HapticsModule(context: ReactApplicationContext) : ReactContextBaseJavaModule(context) {

    override fun getName() = "Haptics"

    private fun feel(constant: Int) {
        val activity = reactApplicationContext.currentActivity ?: return
        UiThreadUtil.runOnUiThread {
            activity.window?.decorView?.performHapticFeedback(constant)
        }
    }

    @ReactMethod
    fun prepare() {} // (iOS's generators only)

    @ReactMethod
    fun tick() = feel(HapticFeedbackConstants.CLOCK_TICK)

    @ReactMethod
    fun stop() = feel(
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) HapticFeedbackConstants.CONFIRM
        else HapticFeedbackConstants.VIRTUAL_KEY
    )
}

class HapticsPackage : ReactPackage {
    override fun createNativeModules(context: ReactApplicationContext): List<NativeModule> = listOf(HapticsModule(context))

    override fun createViewManagers(context: ReactApplicationContext): List<ViewManager<*, *>> = emptyList()
}
