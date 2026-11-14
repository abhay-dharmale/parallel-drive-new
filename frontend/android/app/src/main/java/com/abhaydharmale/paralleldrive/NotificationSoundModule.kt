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
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    when (strength) {
                        "light" -> {
                            val effect = VibrationEffect.createPredefined(VibrationEffect.EFFECT_TICK)
                            vibrator.vibrate(effect)
                        }
                        "medium" -> {
                            val effect = VibrationEffect.createPredefined(VibrationEffect.EFFECT_HEAVY_CLICK)
                            vibrator.vibrate(effect)
                        }
                        "strong" -> {
                            val timings = longArrayOf(0, 90, 60, 140)
                            val amplitudes = intArrayOf(0, 255, 0, 255)
                            val effect = if (vibrator.hasAmplitudeControl()) {
                                VibrationEffect.createWaveform(timings, amplitudes, -1)
                            } else {
                                VibrationEffect.createWaveform(timings, -1)
                            }
                            vibrator.vibrate(effect)
                        }
                        else -> {
                            val effect = VibrationEffect.createPredefined(VibrationEffect.EFFECT_CLICK)
                            vibrator.vibrate(effect)
                        }
                    }
                } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    when (strength) {
                        "light" -> {
                            val effect = VibrationEffect.createOneShot(25L, 100)
                            vibrator.vibrate(effect)
                        }
                        "medium" -> {
                            val effect = VibrationEffect.createOneShot(60L, 200)
                            vibrator.vibrate(effect)
                        }
                        "strong" -> {
                            val timings = longArrayOf(0, 90, 60, 140)
                            val amplitudes = intArrayOf(0, 255, 0, 255)
                            val effect = if (vibrator.hasAmplitudeControl()) {
                                VibrationEffect.createWaveform(timings, amplitudes, -1)
                            } else {
                                VibrationEffect.createWaveform(timings, -1)
                            }
                            vibrator.vibrate(effect)
                        }
                        else -> {
                            val effect = VibrationEffect.createOneShot(50L, 160)
                            vibrator.vibrate(effect)
                        }
                    }
                } else {
                    @Suppress("DEPRECATION")
                    when (strength) {
                        "light" -> vibrator.vibrate(25L)
                        "medium" -> vibrator.vibrate(60L)
                        "strong" -> vibrator.vibrate(longArrayOf(0, 90, 60, 140), -1)
                        else -> vibrator.vibrate(50L)
                    }
                }
            }
            promise?.resolve(true)
        } catch (e: Exception) {
            promise?.resolve(false)
        }
    }
}

