package com.abhaydharmale.paralleldrive

import android.content.Context
import android.media.AudioAttributes
import android.media.Ringtone
import android.media.RingtoneManager
import android.os.Build
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod

class NotificationSoundModule(reactContext: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactContext) {

    private var activeRingtone: Ringtone? = null

    override fun getName(): String = "NotificationSoundModule"

    /**
     * Plays the system notification chime mapped to the Android Notification volume stream
     * (USAGE_NOTIFICATION), respecting the phone's Notification Volume slider rather than Media volume.
     */
    @ReactMethod
    fun playNotificationSound(soundType: String?, promise: Promise?) {
        try {
            val context = reactApplicationContext
            val uri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION)
            val ringtone = RingtoneManager.getRingtone(context, uri)

            if (ringtone != null) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
                    ringtone.audioAttributes = AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_NOTIFICATION)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                        .build()
                }
                activeRingtone?.stop()
                activeRingtone = ringtone
                ringtone.play()
            }
            promise?.resolve(true)
        } catch (e: Exception) {
            promise?.resolve(false)
        }
    }

    /**
     * Directly triggers physical vibration using Android's Vibrator service.
     * Ensures tactile physical motor feedback even when OS touch-keyboard haptics are disabled.
     */
    @ReactMethod
    fun vibrateDevice(strength: String?, promise: Promise?) {
        try {
            val context = reactApplicationContext
            val vibrator = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                val vibratorManager = context.getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as? VibratorManager
                vibratorManager?.defaultVibrator
            } else {
                @Suppress("DEPRECATION")
                context.getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator
            }

            if (vibrator != null && vibrator.hasVibrator()) {
                val durationMs: Long = when (strength) {
                    "light" -> 70L
                    "medium" -> 140L
                    "strong" -> 250L
                    else -> 120L
                }

                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    val amplitude = when (strength) {
                        "light" -> 120
                        "medium" -> 180
                        "strong" -> 255
                        else -> 160
                    }
                    val effect = VibrationEffect.createOneShot(durationMs, amplitude)
                    vibrator.vibrate(effect)
                } else {
                    @Suppress("DEPRECATION")
                    vibrator.vibrate(durationMs)
                }
            }
            promise?.resolve(true)
        } catch (e: Exception) {
            promise?.resolve(false)
        }
    }
}

