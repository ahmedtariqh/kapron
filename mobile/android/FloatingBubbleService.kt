package dev.kapron.app.whispr

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.graphics.PixelFormat
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.Bundle
import android.os.IBinder
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.WindowManager
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import kotlin.math.abs

/**
 * Kapron System-Wide Floating Dictation Bubble Service (Android)
 *
 * Renders an OpenWhispr-style draggable floating pill over any Android app
 * using SYSTEM_ALERT_WINDOW (TYPE_APPLICATION_OVERLAY). Tap to dictate via
 * on-device/cloud SpeechRecognizer, auto-copies cleaned transcript to clipboard,
 * and broadcasts the result back to Kapron WebView for history/snippets/AI cleanup.
 */
class FloatingBubbleService : Service() {

    companion object {
        const val ACTION_START = "dev.kapron.app.whispr.START_OVERLAY"
        const val ACTION_STOP = "dev.kapron.app.whispr.STOP_OVERLAY"
        const val BROADCAST_TRANSCRIPT = "dev.kapron.app.whispr.TRANSCRIPT"
        const val EXTRA_TEXT = "text"
        private const val CHANNEL_ID = "kapron_whispr_overlay"
        private const val NOTIFICATION_ID = 4208
    }

    private lateinit var windowManager: WindowManager
    private var bubbleView: LinearLayout? = null
    private var labelView: TextView? = null
    private var speechRecognizer: SpeechRecognizer? = null
    private var isListening = false
    private var languageTag: String = "en-US"

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        windowManager = getSystemService(Context.WINDOW_SERVICE) as WindowManager
        createNotificationChannel()
        startForeground(NOTIFICATION_ID, buildNotification())
        mountFloatingPill()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            stopSelf()
            return START_NOT_STICKY
        }
        intent?.getStringExtra("language")?.takeIf { it.isNotBlank() && it != "auto" }?.let {
            languageTag = it
        }
        return START_STICKY
    }

    override fun onDestroy() {
        stopListening()
        bubbleView?.let {
            try { windowManager.removeView(it) } catch (_: Exception) {}
        }
        bubbleView = null
        super.onDestroy()
    }

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                CHANNEL_ID,
                "Kapron Whispr Dictation",
                NotificationManager.IMPORTANCE_LOW
            )
            val manager = getSystemService(NotificationManager::class.java)
            manager.createNotificationChannel(channel)
        }
    }

    private fun buildNotification(): Notification {
        val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Notification.Builder(this, CHANNEL_ID)
        } else {
            @Suppress("DEPRECATION")
            Notification.Builder(this)
        }
        return builder
            .setContentTitle("Kapron Whispr active")
            .setContentText("Tap the floating bubble to dictate anywhere.")
            .setSmallIcon(android.R.drawable.ic_btn_speak_now)
            .setOngoing(true)
            .build()
    }

    private fun mountFloatingPill() {
        val pill = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(30, 18, 30, 18)
            background = makePillDrawable(Color.parseColor("#1C1B22"), Color.parseColor("#A78BFA"))
            elevation = 14f
        }

        val label = TextView(this).apply {
            text = "● Whispr"
            setTextColor(Color.WHITE)
            textSize = 13f
        }
        labelView = label
        pill.addView(label)

        val overlayType = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
        } else {
            @Suppress("DEPRECATION")
            WindowManager.LayoutParams.TYPE_PHONE
        }

        val params = WindowManager.LayoutParams(
            WindowManager.LayoutParams.WRAP_CONTENT,
            WindowManager.LayoutParams.WRAP_CONTENT,
            overlayType,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
            PixelFormat.TRANSLUCENT
        ).apply {
            gravity = Gravity.TOP or Gravity.START
            x = 40
            y = 420
        }

        var startX = 0
        var startY = 0
        var touchX = 0f
        var touchY = 0f
        var moved = false

        pill.setOnTouchListener { _: View, event: MotionEvent ->
            when (event.action) {
                MotionEvent.ACTION_DOWN -> {
                    startX = params.x
                    startY = params.y
                    touchX = event.rawX
                    touchY = event.rawY
                    moved = false
                    true
                }
                MotionEvent.ACTION_MOVE -> {
                    val dx = (event.rawX - touchX).toInt()
                    val dy = (event.rawY - touchY).toInt()
                    if (abs(dx) > 10 || abs(dy) > 10) moved = true
                    if (moved) {
                        params.x = startX + dx
                        params.y = startY + dy
                        windowManager.updateViewLayout(pill, params)
                    }
                    true
                }
                MotionEvent.ACTION_UP -> {
                    if (!moved) toggleListening()
                    true
                }
                else -> false
            }
        }

        bubbleView = pill
        windowManager.addView(pill, params)
    }

    private fun makePillDrawable(fillColor: Int, strokeColor: Int): GradientDrawable {
        return GradientDrawable().apply {
            shape = GradientDrawable.RECTANGLE
            cornerRadius = 999f
            setColor(fillColor)
            setStroke(3, strokeColor)
        }
    }

    private fun toggleListening() {
        if (isListening) stopListening() else startListening()
    }

    private fun startListening() {
        if (!SpeechRecognizer.isRecognitionAvailable(this)) {
            Toast.makeText(this, "On-device SpeechRecognizer unavailable", Toast.LENGTH_SHORT).show()
            return
        }
        isListening = true
        updatePillVisual(true)

        speechRecognizer?.destroy()
        speechRecognizer = SpeechRecognizer.createSpeechRecognizer(this).apply {
            setRecognitionListener(object : RecognitionListener {
                override fun onReadyForSpeech(params: Bundle?) {}
                override fun onBeginningOfSpeech() {}
                override fun onRmsChanged(rmsdB: Float) {}
                override fun onBufferReceived(buffer: ByteArray?) {}
                override fun onEndOfSpeech() { updatePillVisual(false) }
                override fun onError(error: Int) {
                    isListening = false
                    updatePillVisual(false)
                }
                override fun onResults(results: Bundle?) {
                    isListening = false
                    updatePillVisual(false)
                    val text = results
                        ?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
                        ?.firstOrNull()
                        ?.trim()
                    if (!text.isNullOrEmpty()) deliverTranscript(text)
                }
                override fun onPartialResults(partialResults: Bundle?) {}
                override fun onEvent(eventType: Int, params: Bundle?) {}
            })
        }

        val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
            putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            putExtra(RecognizerIntent.EXTRA_LANGUAGE, languageTag)
            putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
        }
        speechRecognizer?.startListening(intent)
    }

    private fun stopListening() {
        isListening = false
        updatePillVisual(false)
        try {
            speechRecognizer?.stopListening()
            speechRecognizer?.destroy()
        } catch (_: Exception) {}
        speechRecognizer = null
    }

    private fun updatePillVisual(recording: Boolean) {
        bubbleView?.post {
            labelView?.text = if (recording) "■ Listening…" else "● Whispr"
            bubbleView?.background = if (recording) {
                makePillDrawable(Color.parseColor("#2A161A"), Color.parseColor("#EF4444"))
            } else {
                makePillDrawable(Color.parseColor("#1C1B22"), Color.parseColor("#A78BFA"))
            }
        }
    }

    private fun deliverTranscript(text: String) {
        val clipboard = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        clipboard.setPrimaryClip(ClipData.newPlainText("Kapron Whispr", text))
        Toast.makeText(this, "Copied: ${text.take(48)}", Toast.LENGTH_SHORT).show()

        val broadcast = Intent(BROADCAST_TRANSCRIPT).apply {
            setPackage(packageName)
            putExtra(EXTRA_TEXT, text)
        }
        sendBroadcast(broadcast)
    }
}
