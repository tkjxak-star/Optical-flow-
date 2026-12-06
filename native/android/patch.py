"""Patch the generated Capacitor Android project (run from repo root in CI).

- copies our Java sources (MainActivity, BackgroundTask plugin, ExportService)
- adds permissions, the foreground service and largeHeap to AndroidManifest.xml
- locks the screen to portrait
"""
import pathlib, re, shutil

root = pathlib.Path(__file__).resolve().parents[2]
pkg_dir = root / "android/app/src/main/java/com/tkjxak/interpolatorfps"
pkg_dir.mkdir(parents=True, exist_ok=True)
for name in ("MainActivity.java", "BackgroundTaskPlugin.java", "ExportService.java"):
    shutil.copy(root / "native/android" / name, pkg_dir / name)

m = root / "android/app/src/main/AndroidManifest.xml"
s = m.read_text()
perms = [
    '<uses-permission android:name="android.permission.FOREGROUND_SERVICE" />',
    '<uses-permission android:name="android.permission.FOREGROUND_SERVICE_DATA_SYNC" />',
    '<uses-permission android:name="android.permission.POST_NOTIFICATIONS" />',
    '<uses-permission android:name="android.permission.WAKE_LOCK" />',
    '<uses-permission android:name="android.permission.WRITE_EXTERNAL_STORAGE" android:maxSdkVersion="29" />',
    '<uses-permission android:name="android.permission.READ_EXTERNAL_STORAGE" android:maxSdkVersion="32" />',
]
add = "\n    ".join(p for p in perms if p.split('"')[1] not in s)
s = s.replace("<application", add + "\n\n    <application", 1)
s = re.sub(r"<application", '<application android:largeHeap="true" android:requestLegacyExternalStorage="true"', s, count=1)
s = s.replace(
    "</application>",
    '    <service android:name=".ExportService" android:exported="false" android:foregroundServiceType="dataSync" />\n    </application>',
    1,
)
s = re.sub(r'(<activity\b)', r'\1 android:screenOrientation="portrait"', s, count=1)
m.write_text(s)
print(s)
