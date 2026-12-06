package com.tkjxak.interpolatorfps;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;

/** Foreground service: keeps the app process alive during export and shows progress in the status bar. */
public class ExportService extends Service {
    static final String CHANNEL = "export";
    static final int ID = 4711;
    static final int DONE_ID = 4712;
    private static PowerManager.WakeLock wakeLock;
    private static volatile boolean running = false;

    static void ensureChannel(Context c) {
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationManager nm = c.getSystemService(NotificationManager.class);
            if (nm != null && nm.getNotificationChannel(CHANNEL) == null) {
                NotificationChannel ch = new NotificationChannel(CHANNEL, "Proses ekspor", NotificationManager.IMPORTANCE_LOW);
                ch.setDescription("Progres ekspor video");
                ch.setShowBadge(false);
                nm.createNotificationChannel(ch);
            }
        }
    }

    static PendingIntent openApp(Context c) {
        Intent open = new Intent(c, MainActivity.class);
        open.setAction(Intent.ACTION_MAIN);
        open.addCategory(Intent.CATEGORY_LAUNCHER);
        open.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_RESET_TASK_IF_NEEDED);
        return PendingIntent.getActivity(c, 0, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    static Notification build(Context c, String title, String text, int progress, int max, boolean ongoing) {
        ensureChannel(c);
        NotificationCompat.Builder b = new NotificationCompat.Builder(c, CHANNEL)
            .setSmallIcon(ongoing ? android.R.drawable.stat_sys_upload : android.R.drawable.stat_sys_upload_done)
            .setContentTitle(title)
            .setContentText(text)
            .setContentIntent(openApp(c))
            .setOnlyAlertOnce(true)
            .setPriority(NotificationCompat.PRIORITY_LOW);
        if (ongoing) {
            b.setOngoing(true).setCategory(NotificationCompat.CATEGORY_PROGRESS).setProgress(Math.max(max, 0), Math.max(progress, 0), max <= 0);
        } else {
            b.setAutoCancel(true);
        }
        return b.build();
    }

    static void update(Context c, String title, String text, int progress, int max) {
        if (!running) return;
        try {
            NotificationManagerCompat.from(c).notify(ID, build(c, title, text, progress, max, true));
        } catch (SecurityException e) {
            // notifications not allowed; the foreground service still keeps the process alive
        }
    }

    static void finish(Context c, String title, String text) {
        c.stopService(new Intent(c, ExportService.class));
        if (title != null && !title.isEmpty()) {
            try {
                NotificationManagerCompat.from(c).notify(DONE_ID, build(c, title, text, 0, 0, false));
            } catch (SecurityException e) {
                // ignore
            }
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String title = intent != null ? intent.getStringExtra("title") : "Interpolator FPS";
        String text = intent != null ? intent.getStringExtra("text") : "";
        Notification n = build(this, title == null ? "Interpolator FPS" : title, text == null ? "" : text, 0, 0, true);
        if (Build.VERSION.SDK_INT >= 29) {
            startForeground(ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
        } else {
            startForeground(ID, n);
        }
        running = true;
        if (wakeLock == null) {
            PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
            if (pm != null) {
                wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "InterpolatorFPS:export");
                wakeLock.setReferenceCounted(false);
            }
        }
        if (wakeLock != null && !wakeLock.isHeld()) wakeLock.acquire(6 * 60 * 60 * 1000L);
        return START_NOT_STICKY;
    }

    @Override
    public void onDestroy() {
        running = false;
        if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        if (Build.VERSION.SDK_INT >= 24) stopForeground(STOP_FOREGROUND_REMOVE);
        else stopForeground(true);
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
