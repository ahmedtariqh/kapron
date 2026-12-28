package dev.kapron.app.whispr

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.Uri
import android.os.Build
import android.provider.Settings
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin

/**
 * Capacitor Bridge Plugin exposing Kapron's native Android floating dictation
 * bubble service to the Kapron React WebView.
 */
@CapacitorPlugin(name = "KapronFloatingBubble")
class FloatingBubblePlugin : Plugin() {

    private val transcriptReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            val text = intent?.getStringExtra(FloatingBubbleService.EXTRA_TEXT) ?: return
            val payload = JSObject().apply { put("text", text) }
            notifyListeners("transcript", payload)
        }
    }

    override fun load() {
        val filter = IntentFilter(FloatingBubbleService.BROADCAST_TRANSCRIPT)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            context.registerReceiver(transcriptReceiver, filter, Context.RECEIVER_NOT_EXPORTED)
        } else {
            context.registerReceiver(transcriptReceiver, filter)
        }
    }

    override fun handleOnDestroy() {
        try { context.unregisterReceiver(transcriptReceiver) } catch (_: Exception) {}
        super.handleOnDestroy()
    }

    @PluginMethod
    fun checkOverlayPermission(call: PluginCall) {
        val granted = Settings.canDrawOverlays(context)
        call.resolve(JSObject().apply { put("granted", granted) })
    }

    @PluginMethod
    fun requestOverlayPermission(call: PluginCall) {
        if (!Settings.canDrawOverlays(context)) {
            val intent = Intent(
                Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                Uri.parse("package:${context.packageName}")
            ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            context.startActivity(intent)
        }
        call.resolve(JSObject().apply { put("requested", true) })
    }

    @PluginMethod
    fun startOverlay(call: PluginCall) {
        if (!Settings.canDrawOverlays(context)) {
            call.reject("SYSTEM_ALERT_WINDOW permission not granted.")
            return
        }
        val intent = Intent(context, FloatingBubbleService::class.java).apply {
            action = FloatingBubbleService.ACTION_START
            putExtra("language", call.getString("language", "auto"))
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            context.startForegroundService(intent)
        } else {
            context.startService(intent)
        }
        call.resolve(JSObject().apply { put("running", true) })
    }

    @PluginMethod
    fun stopOverlay(call: PluginCall) {
        val intent = Intent(context, FloatingBubbleService::class.java).apply {
            action = FloatingBubbleService.ACTION_STOP
        }
        context.startService(intent)
        call.resolve(JSObject().apply { put("running", false) })
    }
}
