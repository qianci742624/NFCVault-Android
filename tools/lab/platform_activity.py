from pathlib import Path
p=Path('java/com/nfcvault/app/MainActivity.kt')
s=p.read_text()
def sub(start,end,new):
 global s
 a=s.index(start);b=s.index(end,a)
 s=s[:a]+new+s[b:]
sub('import androidx','import org.json','import android.app.Activity\n')
s=s.replace('AppCompatActivity()', 'Activity()').replace('    private lateinit var backCallback: OnBackPressedCallback','''    private var interceptBack = false
    override fun onBackPressed() {
        if (interceptBack) dispatchEvent("onBackPressed", "{}") else super.onBackPressed()
    }''')
sub('    @Deprecated("Platform document picker")','    private fun qrResult','')
sub('    private val imagePickerLauncher','            val target = pendingImageTarget','''    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
            super.onActivityResult(requestCode, resultCode, data)
            if (requestCode == 73) qrResult(resultCode,data)
            if (requestCode == 71 || requestCode == 72) archiveResult(requestCode,resultCode,data)
            if (requestCode != 42) return
            val uri = if (resultCode == RESULT_OK) data?.data else null
''')
s=s.replace('return@registerForActivityResult','return').replace('imagePickerLauncher.launch("image/*")','startActivityForResult(Intent(Intent.ACTION_GET_CONTENT).setType("image/*").addCategory(Intent.CATEGORY_OPENABLE), 42)')
sub('        backCallback = object', '        if (savedInstanceState','')
sub('        ViewCompat.setOnApply','            val density','''        root.setOnApplyWindowInsetsListener { _, insets ->
            val bars = if (Build.VERSION.SDK_INT >= 30) {
                val i = insets.getInsets(android.view.WindowInsets.Type.systemBars() or android.view.WindowInsets.Type.displayCutout())
                android.graphics.Rect(i.left, i.top, i.right, i.bottom)
            } else android.graphics.Rect(insets.systemWindowInsetLeft, insets.systemWindowInsetTop, insets.systemWindowInsetRight, insets.systemWindowInsetBottom)
''')
sub('        val assetLoader =','        webView.settings','''        val assetsHandler = StrictMimeAssetsHandler(applicationContext)
        val backgrounds = CardBgPathHandler(imageStore)
''')
s=s.replace('WebResourceResponse? = assetLoader.shouldInterceptRequest(request.url)','''WebResourceResponse? {
                val uri = request.url
                if (uri.scheme != "https" || uri.host != ASSET_HOST) return null
                val path = uri.path ?: return null
                return when {
                    path.startsWith("/assets/") -> assetsHandler.handle(path.removePrefix("/assets/"))
                    path.startsWith("/card-bg/") -> backgrounds.handle(path.removePrefix("/card-bg/"))
                    else -> null
                }
            }''').replace(' : WebViewAssetLoader.PathHandler','').replace('override fun handle(path:', 'fun handle(path:')
for v in ['view','webView']: s=s.replace('ViewCompat.requestApplyInsets('+v+'.rootView)',v+'.rootView.requestApplyInsets()')
sub('        val style = if (dark)', '        if (::webView','''        val view = android.view.View
        window.decorView.systemUiVisibility = 1792 or (if (dark) 0 else 8208)
'''.replace('        val view = android.view.View\n',''))
sub('                if (::backCallback','            }\n        }\n\n        @JavascriptInterface\n        fun triggerHaptic','                interceptBack = enabled\n')
p.write_text(s)
