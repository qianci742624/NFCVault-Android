-keep class com.nfcvault.app.VaultWebBridge {
    @android.webkit.JavascriptInterface <methods>;
}
-keep class com.nfcvault.app.NdefHceService { *; }
-keep class com.nfcvault.app.HceKeepAliveService { *; }
-keep class com.nfcvault.app.NfcQuickTileService { *; }
-keep class com.nfcvault.app.WalletWidgetProvider { *; }
-keep class com.nfcvault.app.WidgetTriggerActivity { *; }
-keep class com.nfcvault.app.ShortcutTriggerActivity { *; }
-keep class com.nfcvault.app.NdefDirectTriggerActivity { *; }
