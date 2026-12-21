package com.agprojects.cutemusic

// Full screen as a video call's (src/Amp.tsx, landscape): the status bar and the navigation bar (the Android
// buttons) hidden, back for a moment with a swipe from the edge; shown again when asked.
// Their theme: the app's own (Settings..., dark unless chosen otherwise), not the phone's. Android draws the navigation
// bar, the window before the app is there and the dialogs as its day or night mode says: told ours, and kept for the
// next start (MainActivity, before anything is drawn).

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import androidx.appcompat.app.AppCompatDelegate
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import com.facebook.react.ReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.UiThreadUtil
import com.facebook.react.uimanager.ViewManager

class SystemBarsModule(context: ReactApplicationContext) : ReactContextBaseJavaModule(context) {

    override fun getName() = "SystemBars"

    // This app's page in Android's settings, its Permissions row pointed at (src/LanNotice.tsx): the permission's own page
    // is for system apps only. The row's name is Android's own Settings': another maker's may just show the page.
    @ReactMethod
    fun openPermissions() {
        val row = "permission_settings"
        val intent = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", reactApplicationContext.packageName, null))
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            .putExtra(":settings:fragment_args_key", row)
            .putExtra(":settings:show_fragment_args", Bundle().apply { putString(":settings:fragment_args_key", row) })
        try {
            reactApplicationContext.startActivity(intent)
        } catch (e: Exception) {
            android.util.Log.w("CuteMusic", "app settings", e)
        }
    }

    // theme: dark, light or system; dark: what that is now
    @ReactMethod
    fun setTheme(theme: String, dark: Boolean) {
        val context = reactApplicationContext
        context.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE).edit().putString(THEME, theme).apply()
        UiThreadUtil.runOnUiThread {
            AppCompatDelegate.setDefaultNightMode(nightMode(theme))
            val window = context.currentActivity?.window ?: return@runOnUiThread
            // the bar see-through, the app's own color under it; its buttons light on dark, dark on light
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) window.isNavigationBarContrastEnforced = false
            WindowCompat.getInsetsController(window, window.decorView).isAppearanceLightNavigationBars = !dark
        }
    }

    companion object {
        private const val PREFERENCES = "SystemBars"
        private const val THEME = "theme"

        private fun nightMode(theme: String?) = when (theme) {
            "light" -> AppCompatDelegate.MODE_NIGHT_NO
            "system" -> AppCompatDelegate.MODE_NIGHT_FOLLOW_SYSTEM
            else -> AppCompatDelegate.MODE_NIGHT_YES
        }

        // The theme as it was left
        fun applyKept(context: Context) {
            val kept = context.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE).getString(THEME, "dark")
            AppCompatDelegate.setDefaultNightMode(nightMode(kept))
        }
    }

    @ReactMethod
    fun setImmersive(on: Boolean) {
        val activity = reactApplicationContext.currentActivity ?: return
        UiThreadUtil.runOnUiThread {
            val window = activity.window ?: return@runOnUiThread
            val controller = WindowCompat.getInsetsController(window, window.decorView)
            if (on) {
                controller.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
                controller.hide(WindowInsetsCompat.Type.systemBars())
            } else {
                controller.show(WindowInsetsCompat.Type.systemBars())
            }
        }
    }
}

class SystemBarsPackage : ReactPackage {
    override fun createNativeModules(context: ReactApplicationContext): List<NativeModule> = listOf(SystemBarsModule(context))

    override fun createViewManagers(context: ReactApplicationContext): List<ViewManager<*, *>> = emptyList()
}
