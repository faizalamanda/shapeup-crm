package com.shapeup.crm

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import androidx.core.app.NotificationCompat
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage

class ShapeUpMessagingService : FirebaseMessagingService() {

    companion object {
        const val CHANNEL_ID = "shapeup_default_channel"
        const val CHANNEL_NAME = "ShapeUp CRM Notifikasi"
        const val PREFS_NAME = "shapeup_pos_prefs"
        const val KEY_FCM_TOKEN = "fcm_token"
        const val EXTRA_NOTIFICATION_URL = "notification_url"

        fun ensureNotificationChannel(context: Context) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
                val existing = manager.getNotificationChannel(CHANNEL_ID)
                if (existing == null) {
                    val channel = NotificationChannel(
                        CHANNEL_ID,
                        CHANNEL_NAME,
                        NotificationManager.IMPORTANCE_HIGH
                    ).apply {
                        description = "Notifikasi pesanan, persetujuan kasir, dan pembaruan ShapeUp CRM"
                        enableVibration(true)
                    }
                    manager.createNotificationChannel(channel)
                }
            }
        }

        fun showLocalNotification(
            context: Context,
            title: String,
            body: String,
            targetUrl: String = ""
        ) {
            ensureNotificationChannel(context)
            val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return

            val intent = Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
                if (targetUrl.isNotBlank()) {
                    putExtra(EXTRA_NOTIFICATION_URL, targetUrl.trim())
                }
            }

            val reqCode = (System.currentTimeMillis() and 0x7fffffff).toInt()
            val pendingFlags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            } else {
                PendingIntent.FLAG_UPDATE_CURRENT
            }
            val pendingIntent = PendingIntent.getActivity(context, reqCode, intent, pendingFlags)

            val notification = NotificationCompat.Builder(context, CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_launcher)
                .setContentTitle(title.ifBlank { "ShapeUp CRM" })
                .setContentText(body)
                .setStyle(NotificationCompat.BigTextStyle().bigText(body))
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setAutoCancel(true)
                .setContentIntent(pendingIntent)
                .build()

            manager.notify(reqCode, notification)
        }
    }

    override fun onNewToken(token: String) {
        super.onNewToken(token)
        try {
            val prefs = getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            prefs.edit().putString(KEY_FCM_TOKEN, token).apply()
        } catch (_: Exception) {}
    }

    override fun onMessageReceived(remoteMessage: RemoteMessage) {
        super.onMessageReceived(remoteMessage)
        val data = remoteMessage.data
        val title = remoteMessage.notification?.title ?: data["title"] ?: "ShapeUp CRM"
        val body = remoteMessage.notification?.body ?: data["body"] ?: data["message"] ?: ""
        val url = data["url"] ?: data["link"] ?: ""
        if (title.isNotBlank() || body.isNotBlank()) {
            showLocalNotification(applicationContext, title, body, url)
        }
    }
}

