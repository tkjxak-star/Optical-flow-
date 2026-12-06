package com.tkjxak.interpolatorfps;

import android.Manifest;
import android.content.Intent;
import android.os.Build;
import androidx.core.content.ContextCompat;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

@CapacitorPlugin(
    name = "BackgroundTask",
    permissions = { @Permission(strings = { Manifest.permission.POST_NOTIFICATIONS }, alias = "notifications") }
)
public class BackgroundTaskPlugin extends Plugin {

    @PluginMethod
    public void requestNotifications(PluginCall call) {
        if (Build.VERSION.SDK_INT >= 33 && getPermissionState("notifications") != PermissionState.GRANTED) {
            requestPermissionForAlias("notifications", call, "notificationsCallback");
        } else {
            call.resolve();
        }
    }

    @PermissionCallback
    private void notificationsCallback(PluginCall call) {
        call.resolve();
    }

    @PluginMethod
    public void start(PluginCall call) {
        MainActivity.keepAlive = true;
        Intent i = new Intent(getContext(), ExportService.class);
        i.putExtra("title", call.getString("title", "Interpolator FPS"));
        i.putExtra("text", call.getString("text", "Memproses video…"));
        try {
            ContextCompat.startForegroundService(getContext(), i);
            call.resolve();
        } catch (Exception e) {
            call.reject("Tidak bisa memulai layanan latar belakang: " + e.getMessage());
        }
    }

    @PluginMethod
    public void update(PluginCall call) {
        ExportService.update(getContext(),
            call.getString("title", "Mengekspor video"),
            call.getString("text", ""),
            call.getInt("progress", 0),
            call.getInt("max", 100));
        call.resolve();
    }

    @PluginMethod
    public void stop(PluginCall call) {
        MainActivity.keepAlive = false;
        ExportService.finish(getContext(), call.getString("title", ""), call.getString("text", ""));
        call.resolve();
    }
}
