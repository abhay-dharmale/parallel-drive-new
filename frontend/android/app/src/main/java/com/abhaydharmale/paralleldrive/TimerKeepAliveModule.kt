package com.abhaydharmale.paralleldrive

import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.UiThreadUtil
import com.facebook.react.jstasks.HeadlessJsTaskConfig
import com.facebook.react.jstasks.HeadlessJsTaskContext

/**
 * Opens a headless JS task, during which React Native keeps JS timers
 * running with the app minimised. JS closes it by finishing the task
 * (see src/services/backgroundTimers.ts).
 */
class TimerKeepAliveModule(reactContext: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactContext) {

    override fun getName(): String = "TimerKeepAliveModule"

    @ReactMethod
    fun start(taskKey: String) {
        UiThreadUtil.runOnUiThread {
            try {
                HeadlessJsTaskContext.getInstance(reactApplicationContext)
                    .startTask(HeadlessJsTaskConfig(taskKey, Arguments.createMap(), 0, true))
            } catch (e: Exception) {
                // The app is closing: timers no longer matter.
            }
        }
    }
}
