package com.agprojects.cutemusic

// Which way this app's connections to the LAN go (src/network.ts): a VPN over the Wi-Fi may take them too, the LAN then
// found (Bonjour's multicast goes by the Wi-Fi itself) but never reached. NetInfo calls that network just "wifi".
// Nothing is sent: a UDP socket connected only has its route looked up, by the rules for this very app (a VPN letting
// the LAN by, or this app excluded from it, is thus seen as it is). The default network's changes are told to JS
// ("LanRouteChanged"): a VPN coming up over the same Wi-Fi is no change for NetInfo.

import android.content.Context
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import android.net.NetworkCapabilities
import com.facebook.react.ReactPackage
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.modules.core.DeviceEventManagerModule
import com.facebook.react.uimanager.ViewManager
import java.net.DatagramSocket
import java.net.InetAddress
import java.net.InetSocketAddress

class LanRouteModule(private val context: ReactApplicationContext) : ReactContextBaseJavaModule(context) {

    override fun getName() = "LanRoute"

    private val connectivity = context.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager

    private val callback = object : ConnectivityManager.NetworkCallback() {
        override fun onLinkPropertiesChanged(network: Network, properties: LinkProperties) = changed()
        override fun onLost(network: Network) = changed()
    }
    private var watching = false

    override fun initialize() {
        super.initialize()
        try {
            connectivity.registerDefaultNetworkCallback(callback)
            watching = true
        } catch (e: Exception) {
            android.util.Log.w("CuteMusic", "network changes not told", e)
        }
    }

    override fun invalidate() {
        if (watching) {
            watching = false
            try {
                connectivity.unregisterNetworkCallback(callback)
            } catch (e: Exception) {
                // (not registered any more)
            }
        }
        super.invalidate()
    }

    private fun changed() {
        if (context.hasActiveReactInstance()) {
            context.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java).emit("LanRouteChanged", null)
        }
    }

    // target: an IPv4 address on the LAN. vpn: this app is behind one; from: this phone's address the connection would
    // have (the Wi-Fi's own: straight to the LAN)
    @ReactMethod
    fun to(target: String, promise: Promise) {
        try {
            val vpn = connectivity.getNetworkCapabilities(connectivity.activeNetwork)
                ?.hasTransport(NetworkCapabilities.TRANSPORT_VPN) ?: false
            val from = DatagramSocket().use { socket ->
                socket.connect(InetSocketAddress(InetAddress.getByName(target), 9))
                socket.localAddress.hostAddress
            }
            promise.resolve(Arguments.createMap().apply {
                putBoolean("vpn", vpn)
                putString("from", from)
            })
        } catch (e: Exception) {
            promise.reject("route", e.message, e)
        }
    }

    // Needed by NativeEventEmitter, nothing to do
    @ReactMethod
    fun addListener(name: String) {}

    @ReactMethod
    fun removeListeners(count: Int) {}
}

class LanRoutePackage : ReactPackage {
    override fun createNativeModules(context: ReactApplicationContext): List<NativeModule> = listOf(LanRouteModule(context))

    override fun createViewManagers(context: ReactApplicationContext): List<ViewManager<*, *>> = emptyList()
}
