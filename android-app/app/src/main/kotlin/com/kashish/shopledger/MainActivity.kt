package com.kashish.shopledger

import android.Manifest
import android.annotation.SuppressLint
import android.app.AlertDialog
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.ContactsContract
import android.provider.Settings
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.JsResult
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import com.kashish.shopledger.ui.theme.ShopKhataLedgerTheme
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.atomic.AtomicBoolean

class MainActivity : ComponentActivity() {
  companion object {
    private const val LIVE_SERVER_URL = "https://shop-ledger-qnth.onrender.com/"
    private const val LIVE_SERVER_HOST = "shop-ledger-qnth.onrender.com"
    private const val BUNDLED_FALLBACK_URL = "https://appassets.androidplatform.net/assets/index.html"
  }

  private var webViewRef: WebView? = null
  private var filePathCallback: ValueCallback<Array<Uri>>? = null
  private var fellBackToBundled = false
  private val updateCheckInProgress = AtomicBoolean(false)
  private val updateInFlight = AtomicBoolean(false)
  @Volatile private var lastUpdateCheckMs = 0L
  @Volatile private var webUpdateReady = false
  @Volatile private var pendingWebVersion = ""
  @Volatile private var availableApkUpdate: JSONObject? = null
  @Volatile private var apkDownloading = false
  @Volatile private var apkDownloadProgress = 0
  @Volatile private var apkErrorMessage = ""
  @Volatile private var pendingInstallApkFile: File? = null

  private val fileChooserLauncher =
    registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
      val uris = WebChromeClient.FileChooserParams.parseResult(result.resultCode, result.data)
      filePathCallback?.onReceiveValue(uris)
      filePathCallback = null
    }

  private val contactsPermissionLauncher =
    registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
      runOnUiThread {
        webViewRef?.evaluateJavascript(
          "window.__onAndroidContactsPermission && window.__onAndroidContactsPermission(${if (granted) "true" else "false"});",
          null
        )
      }
    }

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    clearStaleWebOtaIfNeeded()
    enableEdgeToEdge()

    onBackPressedDispatcher.addCallback(
      this,
      object : OnBackPressedCallback(true) {
        override fun handleOnBackPressed() {
          val wv = webViewRef
          if (wv != null && wv.canGoBack()) {
            wv.goBack()
          } else {
            isEnabled = false
            onBackPressedDispatcher.onBackPressed()
          }
        }
      }
    )

    setContent {
      ShopKhataLedgerTheme {
        LedgerWebScreen()
      }
    }
    checkForUpdatesInBackground(force = true)
  }

  override fun onResume() {
    super.onResume()
    val pendingApk = pendingInstallApkFile
    if (pendingApk != null && pendingApk.exists()) {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O || packageManager.canRequestPackageInstalls()) {
        pendingInstallApkFile = null
        launchApkInstaller(pendingApk)
      }
    }
    if (System.currentTimeMillis() - lastUpdateCheckMs > 300_000L) {
      checkForUpdatesInBackground(force = false)
    }
  }

  private fun clearStaleWebOtaIfNeeded() {
    try {
      val otaDir = File(filesDir, "web_ota")
      if (!otaDir.exists()) return
      val verFile = File(otaDir, "bundled_apk_version.txt")
      val recorded = if (verFile.exists()) verFile.readText(Charsets.UTF_8).trim() else ""
      if (recorded != BuildConfig.VERSION_CODE.toString()) {
        otaDir.deleteRecursively()
      }
    } catch (_: Exception) {
    }
  }

  private fun getActiveWebVersion(): String {
    return try {
      val otaDir = File(filesDir, "web_ota")
      val apkVerFile = File(otaDir, "bundled_apk_version.txt")
      val webVerFile = File(otaDir, "web_version.txt")
      val idxFile = File(otaDir, "index.html")
      if (
        otaDir.exists() &&
        idxFile.exists() &&
        apkVerFile.exists() &&
        apkVerFile.readText(Charsets.UTF_8).trim() == BuildConfig.VERSION_CODE.toString() &&
        webVerFile.exists()
      ) {
        webVerFile.readText(Charsets.UTF_8).trim().ifEmpty { BuildConfig.WEB_BUNDLE_HASH }
      } else {
        BuildConfig.WEB_BUNDLE_HASH
      }
    } catch (_: Exception) {
      BuildConfig.WEB_BUNDLE_HASH
    }
  }

  private fun buildUpdateStatusJson(): JSONObject {
    val obj = JSONObject()
    obj.put("versionCode", BuildConfig.VERSION_CODE)
    obj.put("versionName", BuildConfig.VERSION_NAME)
    obj.put("webVersion", getActiveWebVersion())
    obj.put("webUpdateReady", webUpdateReady)
    obj.put("pendingWebVersion", pendingWebVersion)
    obj.put("apkDownloading", apkDownloading)
    obj.put("apkDownloadProgress", apkDownloadProgress)
    obj.put("apkError", apkErrorMessage)
    val apkMeta = availableApkUpdate
    if (apkMeta != null) {
      obj.put("apkUpdate", apkMeta)
    } else {
      obj.put("apkUpdate", JSONObject.NULL)
    }
    return obj
  }

  private fun notifyWebUpdateStatus() {
    val payload = buildUpdateStatusJson().toString()
    runOnUiThread {
      val wv = webViewRef ?: return@runOnUiThread
      val js = "window.__onAndroidUpdateStatus && window.__onAndroidUpdateStatus(${JSONObject.quote(payload)});"
      wv.evaluateJavascript(js, null)
    }
  }

  private fun fetchUrlString(urlStr: String, timeoutMs: Int = 25000): String {
    val conn = (URL(urlStr).openConnection() as HttpURLConnection).apply {
      requestMethod = "GET"
      connectTimeout = timeoutMs
      readTimeout = timeoutMs
      setRequestProperty("Cache-Control", "no-store")
      setRequestProperty("User-Agent", "JK-Android/${BuildConfig.VERSION_NAME}")
    }
    try {
      val code = conn.responseCode
      if (code !in 200..299) {
        throw IOException("HTTP $code")
      }
      return conn.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() }
    } finally {
      conn.disconnect()
    }
  }

  private fun checkForUpdatesInBackground(force: Boolean) {
    if (!force && System.currentTimeMillis() - lastUpdateCheckMs < 60_000L) return
    if (!updateCheckInProgress.compareAndSet(false, true)) return
    lastUpdateCheckMs = System.currentTimeMillis()
    Thread {
      try {
        val baseUrl = LIVE_SERVER_URL.trimEnd('/')
        val raw = try {
          fetchUrlString("$baseUrl/api/app-version", 25000)
        } catch (_: Exception) {
          Thread.sleep(2000)
          fetchUrlString("$baseUrl/api/app-version", 35000)
        }
        val meta = JSONObject(raw)

        val serverCode = meta.optInt("versionCode", 0)
        val apkAvail = meta.optBoolean("apkAvailable", true)
        val rawApkUrl = meta.optString("apkUrl", "").ifBlank { meta.optString("downloadUrl", "/download/Kashish-Night-Wear.apk") }
        if (serverCode > BuildConfig.VERSION_CODE && apkAvail && rawApkUrl.isNotBlank()) {
          val resolvedApkUrl = if (rawApkUrl.startsWith("http://", true) || rawApkUrl.startsWith("https://", true)) {
            rawApkUrl
          } else {
            "$baseUrl/${rawApkUrl.trimStart('/')}"
          }
          val apkObj = JSONObject().apply {
            put("versionCode", serverCode)
            put("versionName", meta.optString("versionName", ""))
            put("apkName", meta.optString("apkName", "Kashish-Night-Wear.apk"))
            put("apkUrl", resolvedApkUrl)
            put("releaseNotes", meta.optString("releaseNotes", ""))
            put("apkSizeBytes", meta.optLong("apkSizeBytes", 0L))
          }
          availableApkUpdate = apkObj
        } else {
          availableApkUpdate = null
        }

        val serverWebVer = meta.optString("webVersion", "").trim()
        val currentWebVer = getActiveWebVersion()
        if (
          serverWebVer.isNotEmpty() &&
          serverWebVer != currentWebVer &&
          serverWebVer != pendingWebVersion
        ) {
          val filesArr = meta.optJSONArray("webFiles") ?: JSONArray()
          if (filesArr.length() > 0) {
            val tmpDir = File(filesDir, "web_ota_tmp")
            if (tmpDir.exists()) tmpDir.deleteRecursively()
            tmpDir.mkdirs()

            var allOk = true
            for (i in 0 until filesArr.length()) {
              val rel = filesArr.optString(i, "").trimStart('/')
              if (rel.isEmpty() || rel.contains("..")) continue
              val fileContent = fetchUrlString("$baseUrl/$rel", 20000)
              if (rel == "index.html" && !fileContent.contains("<html", ignoreCase = true)) {
                allOk = false
                break
              }
              if (rel == "app.js" && !fileContent.contains("OfflineStore")) {
                allOk = false
                break
              }
              val outFile = File(tmpDir, rel)
              outFile.parentFile?.mkdirs()
              outFile.writeText(fileContent, Charsets.UTF_8)
            }

            if (allOk && File(tmpDir, "index.html").exists() && File(tmpDir, "app.js").exists()) {
              File(tmpDir, "web_version.txt").writeText(serverWebVer, Charsets.UTF_8)
              File(tmpDir, "bundled_apk_version.txt").writeText(BuildConfig.VERSION_CODE.toString(), Charsets.UTF_8)
              val targetDir = File(filesDir, "web_ota")
              if (targetDir.exists()) targetDir.deleteRecursively()
              if (tmpDir.renameTo(targetDir)) {
                webUpdateReady = true
                pendingWebVersion = serverWebVer
              }
            } else {
              tmpDir.deleteRecursively()
            }
          }
        }
        notifyWebUpdateStatus()
      } catch (_: Exception) {
        // Ignore offline/cold-start errors quietly
      } finally {
        updateCheckInProgress.set(false)
      }
    }.start()
  }

  private fun hasActiveInternetInterface(): Boolean {
    return try {
      val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return true
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
        val net = cm.activeNetwork ?: return false
        val caps = cm.getNetworkCapabilities(net) ?: return false
        caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
      } else {
        @Suppress("DEPRECATION")
        val info = cm.activeNetworkInfo
        info != null && info.isConnected
      }
    } catch (_: Exception) {
      true
    }
  }

  inner class AndroidAppBridge {
    @JavascriptInterface
    fun getVersionCode(): Int = BuildConfig.VERSION_CODE

    @JavascriptInterface
    fun getVersionName(): String = BuildConfig.VERSION_NAME

    @JavascriptInterface
    fun getAppVersionInfo(): String = buildUpdateStatusJson().toString()

    @JavascriptInterface
    fun checkForUpdates() {
      checkForUpdatesInBackground(force = true)
    }

    @JavascriptInterface
    fun reloadLatestApp() {
      webUpdateReady = false
      fellBackToBundled = false
      runOnUiThread {
        val wv = webViewRef ?: return@runOnUiThread
        wv.clearCache(true)
        wv.loadUrl(BUNDLED_FALLBACK_URL)
      }
    }

    @JavascriptInterface
    fun startApkUpdate(apkUrl: String) {
      startApkDownloadAndInstall(apkUrl)
    }

    @JavascriptInterface
    fun isNetworkAvailable(): Boolean = hasActiveInternetInterface()

    @JavascriptInterface
    fun hasContactsPermission(): Boolean {
      return ContextCompat.checkSelfPermission(
        this@MainActivity,
        Manifest.permission.READ_CONTACTS
      ) == PackageManager.PERMISSION_GRANTED
    }

    @JavascriptInterface
    fun requestContactsPermission() {
      runOnUiThread {
        contactsPermissionLauncher.launch(Manifest.permission.READ_CONTACTS)
      }
    }

    @JavascriptInterface
    fun searchPhoneContacts(rawQuery: String): String {
      val result = JSONObject()
      if (!hasContactsPermission()) {
        result.put("permissionGranted", false)
        result.put("contacts", JSONArray())
        return result.toString()
      }
      result.put("permissionGranted", true)
      val q = rawQuery.trim()
      val arr = JSONArray()
      if (q.isEmpty()) {
        result.put("contacts", arr)
        return result.toString()
      }

      data class ContactEntry(val id: String, val name: String, val phone: String, var address: String = "")
      val contactsById = LinkedHashMap<String, ContactEntry>()

      try {
        val projection = arrayOf(
          ContactsContract.CommonDataKinds.Phone.CONTACT_ID,
          ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME_PRIMARY,
          ContactsContract.CommonDataKinds.Phone.NUMBER
        )
        val selection = "${ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME_PRIMARY} LIKE ?"
        val selectionArgs = arrayOf("%$q%")
        val sortOrder = "${ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME_PRIMARY} ASC"
        contentResolver.query(
          ContactsContract.CommonDataKinds.Phone.CONTENT_URI,
          projection,
          selection,
          selectionArgs,
          sortOrder
        )?.use { cursor ->
          val idxId = cursor.getColumnIndexOrThrow(ContactsContract.CommonDataKinds.Phone.CONTACT_ID)
          val idxName = cursor.getColumnIndexOrThrow(ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME_PRIMARY)
          val idxNum = cursor.getColumnIndexOrThrow(ContactsContract.CommonDataKinds.Phone.NUMBER)
          while (cursor.moveToNext() && contactsById.size < 15) {
            val cid = cursor.getString(idxId)?.trim() ?: continue
            val cname = cursor.getString(idxName)?.trim() ?: ""
            val cnum = cursor.getString(idxNum)?.trim() ?: ""
            if (cname.isNotEmpty() && !contactsById.containsKey(cid)) {
              contactsById[cid] = ContactEntry(cid, cname, cnum)
            }
          }
        }

        // Also match contacts without a phone number if saved by name + address/company
        if (contactsById.size < 15) {
          val cProj = arrayOf(
            ContactsContract.Contacts._ID,
            ContactsContract.Contacts.DISPLAY_NAME_PRIMARY
          )
          contentResolver.query(
            ContactsContract.Contacts.CONTENT_URI,
            cProj,
            "${ContactsContract.Contacts.DISPLAY_NAME_PRIMARY} LIKE ?",
            arrayOf("%$q%"),
            "${ContactsContract.Contacts.DISPLAY_NAME_PRIMARY} ASC"
          )?.use { cursor ->
            val idxId = cursor.getColumnIndexOrThrow(ContactsContract.Contacts._ID)
            val idxName = cursor.getColumnIndexOrThrow(ContactsContract.Contacts.DISPLAY_NAME_PRIMARY)
            while (cursor.moveToNext() && contactsById.size < 15) {
              val cid = cursor.getString(idxId)?.trim() ?: continue
              val cname = cursor.getString(idxName)?.trim() ?: ""
              if (cname.isNotEmpty() && !contactsById.containsKey(cid)) {
                contactsById[cid] = ContactEntry(cid, cname, "")
              }
            }
          }
        }

        if (contactsById.isNotEmpty()) {
          val ids = contactsById.keys.toList()
          val placeholders = ids.joinToString(",") { "?" }
          val dataProj = arrayOf(
            ContactsContract.Data.CONTACT_ID,
            ContactsContract.Data.MIMETYPE,
            ContactsContract.CommonDataKinds.StructuredPostal.FORMATTED_ADDRESS,
            ContactsContract.CommonDataKinds.Organization.COMPANY
          )
          val dataSel = "${ContactsContract.Data.CONTACT_ID} IN ($placeholders) AND (${ContactsContract.Data.MIMETYPE} = ? OR ${ContactsContract.Data.MIMETYPE} = ?)"
          val dataArgs = (ids + listOf(
            ContactsContract.CommonDataKinds.StructuredPostal.CONTENT_ITEM_TYPE,
            ContactsContract.CommonDataKinds.Organization.CONTENT_ITEM_TYPE
          )).toTypedArray()

          val companyFallback = HashMap<String, String>()
          contentResolver.query(
            ContactsContract.Data.CONTENT_URI,
            dataProj,
            dataSel,
            dataArgs,
            null
          )?.use { dCursor ->
            val idxCid = dCursor.getColumnIndexOrThrow(ContactsContract.Data.CONTACT_ID)
            val idxMime = dCursor.getColumnIndexOrThrow(ContactsContract.Data.MIMETYPE)
            val idxAddr = dCursor.getColumnIndexOrThrow(ContactsContract.CommonDataKinds.StructuredPostal.FORMATTED_ADDRESS)
            val idxComp = dCursor.getColumnIndexOrThrow(ContactsContract.CommonDataKinds.Organization.COMPANY)
            while (dCursor.moveToNext()) {
              val cid = dCursor.getString(idxCid)?.trim() ?: continue
              val mime = dCursor.getString(idxMime) ?: ""
              val entry = contactsById[cid] ?: continue
              if (mime == ContactsContract.CommonDataKinds.StructuredPostal.CONTENT_ITEM_TYPE) {
                val addr = dCursor.getString(idxAddr)?.trim()?.replace(Regex("\\s+"), " ") ?: ""
                if (addr.isNotEmpty() && entry.address.isEmpty()) {
                  entry.address = addr
                }
              } else if (mime == ContactsContract.CommonDataKinds.Organization.CONTENT_ITEM_TYPE) {
                val comp = dCursor.getString(idxComp)?.trim() ?: ""
                if (comp.isNotEmpty() && !companyFallback.containsKey(cid)) {
                  companyFallback[cid] = comp
                }
              }
            }
          }
          for ((cid, entry) in contactsById) {
            if (entry.address.isEmpty()) {
              entry.address = companyFallback[cid] ?: ""
            }
          }
        }
      } catch (_: Exception) {
        // Gracefully return whatever contacts were collected without crashing
      }

      for (entry in contactsById.values) {
        arr.put(
          JSONObject().apply {
            put("id", entry.id)
            put("name", entry.name)
            put("phone", entry.phone)
            put("address", entry.address)
          }
        )
      }
      result.put("contacts", arr)
      return result.toString()
    }

    @JavascriptInterface
    fun downloadAndInstallApk(downloadUrl: String) {
      startApkDownloadAndInstall(downloadUrl)
    }
  }

  private fun startApkDownloadAndInstall(rawApkUrl: String) {
    val resolvedInput = rawApkUrl.trim().ifEmpty { "/download/Kashish-Night-Wear.apk" }
    if (!updateInFlight.compareAndSet(false, true)) return
    apkDownloading = true
    apkDownloadProgress = 0
    apkErrorMessage = ""
    notifyWebUpdateStatus()

    Thread {
      try {
        val baseUrl = LIVE_SERVER_URL.trimEnd('/')
        val fullUrl = if (resolvedInput.startsWith("http://", true) || resolvedInput.startsWith("https://", true)) {
          resolvedInput
        } else {
          "$baseUrl/${resolvedInput.trimStart('/')}"
        }
        val apksDir = File(filesDir, "apks").apply { mkdirs() }
        val tmpApk = File(apksDir, "update-tmp.apk")
        val finalApk = File(apksDir, "app-update.apk")

        var currentUrl = fullUrl
        var redirects = 0
        while (true) {
          val conn = (URL(currentUrl).openConnection() as HttpURLConnection).apply {
            requestMethod = "GET"
            instanceFollowRedirects = false
            connectTimeout = 25000
            readTimeout = 60000
            setRequestProperty("User-Agent", "JK-Android/${BuildConfig.VERSION_NAME}")
          }
          try {
            val code = conn.responseCode
            if (code in 300..399 && redirects < 6) {
              val location = conn.getHeaderField("Location")
                ?: throw IOException("Redirect without Location header")
              currentUrl = URL(URL(currentUrl), location).toString()
              redirects += 1
              continue
            }
            if (code !in 200..299) {
              throw IOException("Server returned HTTP $code")
            }
            val totalBytes = conn.contentLengthLong
            var downloaded = 0L
            var lastReportedPct = -1
            conn.inputStream.use { input ->
              FileOutputStream(tmpApk).use { output ->
                val buf = ByteArray(16 * 1024)
                while (true) {
                  val read = input.read(buf)
                  if (read <= 0) break
                  output.write(buf, 0, read)
                  downloaded += read
                  if (totalBytes > 0) {
                    val pct = ((downloaded * 100L) / totalBytes).toInt().coerceIn(0, 100)
                    if (pct != lastReportedPct && (pct % 5 == 0 || pct == 100)) {
                      lastReportedPct = pct
                      apkDownloadProgress = pct
                      notifyWebUpdateStatus()
                    }
                  }
                }
              }
            }
            break
          } finally {
            conn.disconnect()
          }
        }

        val header = ByteArray(4)
        FileInputStream(tmpApk).use { fis ->
          if (fis.read(header) < 4 || header[0] != 0x50.toByte() || header[1] != 0x4B.toByte()) {
            throw IOException("Downloaded file is not a valid APK package")
          }
        }
        if (tmpApk.length() < 100_000L) {
          throw IOException("Downloaded APK is incomplete")
        }
        if (finalApk.exists()) finalApk.delete()
        if (!tmpApk.renameTo(finalApk)) {
          tmpApk.copyTo(finalApk, overwrite = true)
          tmpApk.delete()
        }

        apkDownloading = false
        apkDownloadProgress = 100
        apkErrorMessage = ""
        notifyWebUpdateStatus()

        runOnUiThread {
          promptInstallApk(finalApk)
        }
      } catch (e: Exception) {
        apkDownloading = false
        apkErrorMessage = e.message ?: "Download failed"
        notifyWebUpdateStatus()
      } finally {
        updateInFlight.set(false)
      }
    }.start()
  }

  private fun promptInstallApk(apkFile: File) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !packageManager.canRequestPackageInstalls()) {
      pendingInstallApkFile = apkFile
      AlertDialog.Builder(this)
        .setTitle("Allow App Updates")
        .setMessage("To install updates inside JK, tap Settings, turn on 'Allow from this source', and press Back.")
        .setPositiveButton("Open Settings") { _, _ ->
          try {
            val intent = Intent(
              Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
              Uri.parse("package:$packageName")
            )
            startActivity(intent)
          } catch (_: Exception) {
            Toast.makeText(this, "Enable 'Install unknown apps' in Android Settings", Toast.LENGTH_LONG).show()
          }
        }
        .setNegativeButton("Cancel") { _, _ ->
          pendingInstallApkFile = null
        }
        .show()
      return
    }
    launchApkInstaller(apkFile)
  }

  private fun launchApkInstaller(apkFile: File) {
    try {
      val apkUri = FileProvider.getUriForFile(this, "$packageName.fileprovider", apkFile)
      val installIntent = Intent(Intent.ACTION_VIEW).apply {
        setDataAndType(apkUri, "application/vnd.android.package-archive")
        flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_GRANT_READ_URI_PERMISSION
      }
      startActivity(installIntent)
    } catch (e: Exception) {
      Toast.makeText(this, "Could not launch installer: ${e.message ?: "error"}", Toast.LENGTH_LONG).show()
    }
  }

  @SuppressLint("SetJavaScriptEnabled", "JavascriptInterface")
  @Composable
  private fun LedgerWebScreen() {
    Box(
      modifier = Modifier
        .fillMaxSize()
        .background(Color(0xFF0F766E))
        .safeDrawingPadding()
    ) {
      AndroidView(
        modifier = Modifier.fillMaxSize(),
        factory = { context ->
          WebView(context).apply {
            webViewRef = this
            layoutParams = ViewGroup.LayoutParams(
              ViewGroup.LayoutParams.MATCH_PARENT,
              ViewGroup.LayoutParams.MATCH_PARENT
            )
            CookieManager.getInstance().setAcceptCookie(true)
            CookieManager.getInstance().setAcceptThirdPartyCookies(this, true)

            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            @Suppress("DEPRECATION")
            settings.databaseEnabled = true
            settings.allowFileAccess = false
            settings.cacheMode = WebSettings.LOAD_DEFAULT
            settings.mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
            settings.useWideViewPort = true

            addJavascriptInterface(AndroidAppBridge(), "AndroidApp")

            webViewClient = object : WebViewClient() {
              override fun shouldInterceptRequest(
                view: WebView,
                request: WebResourceRequest
              ): WebResourceResponse? {
                val url = request.url
                if (url.host == "appassets.androidplatform.net") {
                  val rawPath = url.path ?: "/assets/index.html"
                  val relPath = rawPath.removePrefix("/assets/").ifEmpty { "index.html" }
                  return serveBundledAsset(relPath)
                }
                return super.shouldInterceptRequest(view, request)
              }

              override fun onReceivedError(
                view: WebView,
                request: WebResourceRequest,
                error: WebResourceError
              ) {
                super.onReceivedError(view, request, error)
                if (request.isForMainFrame && !fellBackToBundled && request.url.host == LIVE_SERVER_HOST) {
                  fellBackToBundled = true
                  view.post {
                    view.loadUrl(BUNDLED_FALLBACK_URL)
                  }
                }
              }

              override fun shouldOverrideUrlLoading(
                view: WebView,
                request: WebResourceRequest
              ): Boolean {
                val uri = request.url
                val scheme = uri.scheme?.lowercase() ?: ""
                val host = uri.host?.lowercase() ?: ""

                if (uri.path?.contains("/api/export/csv") == true) {
                  try {
                    startActivity(Intent(Intent.ACTION_VIEW, uri))
                  } catch (_: Exception) {
                  }
                  return true
                }

                if (host == LIVE_SERVER_HOST || host == "appassets.androidplatform.net") {
                  return false
                }

                if (
                  scheme == "tel" ||
                  scheme == "mailto" ||
                  scheme == "whatsapp" ||
                  host == "wa.me" ||
                  host == "api.whatsapp.com"
                ) {
                  try {
                    startActivity(Intent(Intent.ACTION_VIEW, uri))
                  } catch (_: Exception) {
                  }
                  return true
                }

                return false
              }
            }

            webChromeClient = object : WebChromeClient() {
              override fun onJsAlert(
                view: WebView?,
                url: String?,
                message: String?,
                result: JsResult?
              ): Boolean {
                AlertDialog.Builder(this@MainActivity)
                  .setMessage(message ?: "")
                  .setPositiveButton(android.R.string.ok) { _, _ -> result?.confirm() }
                  .setOnCancelListener { result?.cancel() }
                  .show()
                return true
              }

              override fun onJsConfirm(
                view: WebView?,
                url: String?,
                message: String?,
                result: JsResult?
              ): Boolean {
                AlertDialog.Builder(this@MainActivity)
                  .setMessage(message ?: "")
                  .setPositiveButton(android.R.string.ok) { _, _ -> result?.confirm() }
                  .setNegativeButton(android.R.string.cancel) { _, _ -> result?.cancel() }
                  .setOnCancelListener { result?.cancel() }
                  .show()
                return true
              }

              override fun onShowFileChooser(
                webView: WebView?,
                callback: ValueCallback<Array<Uri>>?,
                params: FileChooserParams?
              ): Boolean {
                filePathCallback?.onReceiveValue(null)
                filePathCallback = callback
                return try {
                  val intent = params?.createIntent() ?: Intent(Intent.ACTION_GET_CONTENT).apply {
                    type = "*/*"
                  }
                  fileChooserLauncher.launch(intent)
                  true
                } catch (_: Exception) {
                  filePathCallback = null
                  false
                }
              }
            }

            loadUrl(BUNDLED_FALLBACK_URL)
          }
        }
      )
    }
  }

  private fun serveBundledAsset(relPath: String): WebResourceResponse? {
    val clean = relPath.trimStart('/').takeUnless { it.contains("..") } ?: return null
    val mime = when {
      clean.endsWith(".html") -> "text/html"
      clean.endsWith(".css") -> "text/css"
      clean.endsWith(".js") -> "application/javascript"
      clean.endsWith(".json") -> "application/json"
      clean.endsWith(".svg") -> "image/svg+xml"
      clean.endsWith(".png") -> "image/png"
      else -> "application/octet-stream"
    }
    try {
      val otaDir = File(filesDir, "web_ota")
      val apkVerFile = File(otaDir, "bundled_apk_version.txt")
      val otaFile = File(otaDir, clean)
      if (
        otaDir.exists() &&
        apkVerFile.exists() &&
        apkVerFile.readText(Charsets.UTF_8).trim() == BuildConfig.VERSION_CODE.toString() &&
        otaFile.exists() &&
        otaFile.isFile
      ) {
        return WebResourceResponse(
          mime,
          "utf-8",
          200,
          "OK",
          mapOf("Cache-Control" to "no-store"),
          FileInputStream(otaFile)
        )
      }
    } catch (_: Exception) {
    }
    return try {
      val stream = assets.open("web/$clean")
      WebResourceResponse(mime, "utf-8", stream)
    } catch (_: IOException) {
      null
    }
  }
}
