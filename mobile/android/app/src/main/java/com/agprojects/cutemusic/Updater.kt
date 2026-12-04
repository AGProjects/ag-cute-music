package com.agprojects.cutemusic

// The app updating itself when installed from its APK (not from a store), as the desktop's updater does
// (cutemusic/updater.py): src/updater.ts reads the feed next to the APK on the download server
// (https://download.ag-projects.com/Cute/AGCuteMusicAndroid.json, made by upload_beta.sh); here the APK is
// downloaded, checked against the feed's sha256, and handed to Android's PackageInstaller, which asks the user to
// confirm (and, the first time, to allow installing apps from AG CuteMusic). Android checks it is signed as this app.

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.content.pm.PackageManager
import android.os.Build
import com.facebook.react.ReactPackage
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.modules.core.DeviceEventManagerModule
import com.facebook.react.uimanager.ViewManager
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.concurrent.Executors

class UpdaterModule(context: ReactApplicationContext) : ReactContextBaseJavaModule(context) {

    override fun getName() = "Updater"

    private val worker = Executors.newSingleThreadExecutor()

    // This app: {version, build, installer, sideloaded}; sideloaded: installed from an APK (adb, a browser, a file
    // manager), not from a store, so ours to update
    @ReactMethod
    fun info(promise: Promise) {
        try {
            val context = reactApplicationContext
            val pm = context.packageManager
            val packageInfo = pm.getPackageInfo(context.packageName, 0)
            val installer = try {
                if (Build.VERSION.SDK_INT >= 30) pm.getInstallSourceInfo(context.packageName).installingPackageName
                else @Suppress("DEPRECATION") pm.getInstallerPackageName(context.packageName)
            } catch (e: Exception) {
                null
            }
            val result = Arguments.createMap()
            result.putString("version", packageInfo.versionName)
            result.putDouble("build", if (Build.VERSION.SDK_INT >= 28) packageInfo.longVersionCode.toDouble()
                              else @Suppress("DEPRECATION") packageInfo.versionCode.toDouble())
            result.putString("installer", installer)
            result.putBoolean("sideloaded", installer !in STORES)
            promise.resolve(result)
        } catch (e: Exception) {
            promise.reject("updater", e)
        }
    }

    // The APK downloaded into the cache and checked (sha256, lower case hex); its path. UpdateProgress events:
    // {done, total} in bytes
    @ReactMethod
    fun download(url: String, sha256: String, promise: Promise) {
        worker.execute {
            val file = File(reactApplicationContext.cacheDir, "update.apk")
            try {
                file.delete()
                val connection = URL(url).openConnection() as HttpURLConnection
                connection.connectTimeout = 20000
                connection.readTimeout = 30000
                connection.instanceFollowRedirects = true
                if (connection.responseCode != 200) throw Exception("HTTP ${connection.responseCode} for $url")
                val total = connection.contentLengthLong
                val digest = MessageDigest.getInstance("SHA-256")
                var done = 0L
                var reported = 0L
                connection.inputStream.use { input ->
                    file.outputStream().use { output ->
                        val buffer = ByteArray(64 * 1024)
                        while (true) {
                            val n = input.read(buffer)
                            if (n < 0) break
                            output.write(buffer, 0, n)
                            digest.update(buffer, 0, n)
                            done += n
                            if (done - reported >= 512 * 1024) {
                                reported = done
                                progress(done, total)
                            }
                        }
                    }
                }
                progress(done, total)
                val actual = digest.digest().joinToString("") { "%02x".format(it) }
                if (!actual.equals(sha256.trim(), ignoreCase = true)) {
                    file.delete()
                    throw Exception("the download does not match the feed's sha256")
                }
                promise.resolve(file.absolutePath)
            } catch (e: Exception) {
                file.delete()
                promise.reject("updater", e.message ?: e.toString(), e)
            }
        }
    }

    private fun progress(done: Long, total: Long) {
        val data = Arguments.createMap()
        data.putDouble("done", done.toDouble())
        data.putDouble("total", total.toDouble())
        try {
            reactApplicationContext.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
                .emit("UpdateProgress", data)
        } catch (e: Exception) {
        }
    }

    // The downloaded APK given to Android's installer: it asks the user, replaces this app (which it stops) and
    // offers to open it again
    @ReactMethod
    fun install(path: String, promise: Promise) {
        worker.execute {
            try {
                val context = reactApplicationContext
                val installer = context.packageManager.packageInstaller
                val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL)
                params.setAppPackageName(context.packageName)
                if (Build.VERSION.SDK_INT >= 31) {
                    params.setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED)
                }
                val apk = File(path)
                val id = installer.createSession(params)
                installer.openSession(id).use { session ->
                    apk.inputStream().use { input ->
                        session.openWrite("update.apk", 0, apk.length()).use { output ->
                            input.copyTo(output)
                            session.fsync(output)
                        }
                    }
                    val intent = Intent(context, UpdateReceiver::class.java).setPackage(context.packageName)
                    val flags = PendingIntent.FLAG_UPDATE_CURRENT or
                        (if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0)
                    session.commit(PendingIntent.getBroadcast(context, id, intent, flags).intentSender)
                }
                promise.resolve(true)
            } catch (e: Exception) {
                promise.reject("updater", e.message ?: e.toString(), e)
            }
        }
    }

    companion object {
        // installed by one of these: the store updates it, not us
        private val STORES = setOf(
            "com.android.vending", "com.amazon.venezia", "com.huawei.appmarket", "com.sec.android.app.samsungapps",
            "org.fdroid.fdroid", "com.aurora.store",
        )
    }
}

// The installer's answers: the confirmation shown (Android asks the user), a failure logged
class UpdateReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        when (val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)) {
            PackageInstaller.STATUS_PENDING_USER_ACTION -> {
                @Suppress("DEPRECATION")
                val confirm = intent.getParcelableExtra<Intent>(Intent.EXTRA_INTENT) ?: return
                confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                try {
                    context.startActivity(confirm)
                } catch (e: Exception) {
                    android.util.Log.w("Updater", "cannot ask to install: $e")
                }
            }
            PackageInstaller.STATUS_SUCCESS -> android.util.Log.i("Updater", "installed")
            else -> android.util.Log.w("Updater", "install failed ($status): " +
                intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE))
        }
    }
}

class UpdaterPackage : ReactPackage {
    override fun createNativeModules(context: ReactApplicationContext): List<NativeModule> = listOf(UpdaterModule(context))

    override fun createViewManagers(context: ReactApplicationContext): List<ViewManager<*, *>> = emptyList()
}
