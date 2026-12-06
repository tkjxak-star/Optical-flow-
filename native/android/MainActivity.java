package com.tkjxak.interpolatorfps;

import android.os.Bundle;
import android.webkit.WebView;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    /** True while an export runs: keep the WebView's JavaScript and timers alive when the app is in the background. */
    public static volatile boolean keepAlive = false;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(BackgroundTaskPlugin.class);
        super.onCreate(savedInstanceState);
    }

    private void keepWebViewRunning() {
        if (!keepAlive || bridge == null) return;
        WebView wv = bridge.getWebView();
        if (wv != null) {
            wv.onResume();
            wv.resumeTimers();
        }
    }

    @Override
    public void onPause() {
        super.onPause();
        keepWebViewRunning();
    }

    @Override
    public void onStop() {
        super.onStop();
        keepWebViewRunning();
    }
}
