package com.kashish.shopledger

import android.Manifest
import android.annotation.SuppressLint
import android.app.AlertDialog
import android.content.Intent
import android.content.pm.PackageManager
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
  private val updateInFlight = AtomicBoolean(false)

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
  }

  inner class AndroidAppBridge {
    @JavascriptInterface
    fun getVersionCode(): Int = BuildConfig.VERSION_CODE

    @JavascriptInterface
    fun getVersionName(): String = BuildConfig.VERSION_NAME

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
      if (downloadUrl.isBlank()) return
      if (!updateInFlight.compareAndSet(false, true)) {
        runOnUiThread {
          Toast.makeText(this@MainActivity, "Update download already in progress...", Toast.LENGTH_SHORT).show()
        }
        return
      }

      runOnUiThread {
        Toast.makeText(this@MainActivity, "Downloading JK update...", Toast.LENGTH_LONG).show()
      }

      Thread {
        try {
          val outDir = File(filesDir, "apks").apply { mkdirs() }
          val outFile = File(outDir, "kashish-update.apk")
          downloadFollowingRedirects(downloadUrl, outFile)

          runOnUiThread {
            promptInstallApk(outFile)
          }
        } catch (e: Exception) {
          runOnUiThread {
            Toast.makeText(
              this@MainActivity,
              "Update download failed: ${e.message ?: "check internet"}",
              Toast.LENGTH_LONG
            ).show()
          }
        } finally {
          updateInFlight.set(false)
        }
      }.start()
    }
  }

  private fun downloadFollowingRedirects(startUrl: String, destFile: File) {
    var currentUrl = startUrl
    var redirects = 0
    while (redirects < 6) {
      val conn = (URL(currentUrl).openConnection() as HttpURLConnection).apply {
        instanceFollowRedirects = false
        connectTimeout = 15000
        readTimeout = 30000
        setRequestProperty("User-Agent", "JK-Android/${BuildConfig.VERSION_NAME}")
      }
      try {
        val code = conn.responseCode
        if (code in 300..399) {
          val location = conn.getHeaderField("Location")
            ?: throw IOException("Redirect without Location header")
          currentUrl = URL(URL(currentUrl), location).toString()
          redirects += 1
          continue
        }
        if (code !in 200..299) {
          throw IOException("HTTP $code while downloading update")
        }
        conn.inputStream.use { input ->
          FileOutputStream(destFile).use { output ->
            input.copyTo(output)
          }
        }
        return
      } finally {
        conn.disconnect()
      }
    }
    throw IOException("Too many redirects while downloading update")
  }

  private fun promptInstallApk(apkFile: File) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !packageManager.canRequestPackageInstalls()) {
      AlertDialog.Builder(this)
        .setTitle("Allow App Updates")
        .setMessage("Enable 'Allow from this source' once so JK can install the update, then tap Update Now again.")
        .setPositiveButton("Open Settings") { _, _ ->
          val intent = Intent(
            Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
            Uri.parse("package:$packageName")
          )
          startActivity(intent)
        }
        .setNegativeButton(android.R.string.cancel, null)
        .show()
      return
    }

    val apkUri = FileProvider.getUriForFile(this, "$packageName.fileprovider", apkFile)
    val installIntent = Intent(Intent.ACTION_VIEW).apply {
      setDataAndType(apkUri, "application/vnd.android.package-archive")
      flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_GRANT_READ_URI_PERMISSION
    }
    startActivity(installIntent)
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

            loadUrl(LIVE_SERVER_URL)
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
    return try {
      val stream = assets.open("web/$clean")
      WebResourceResponse(mime, "utf-8", stream)
    } catch (_: IOException) {
      null
    }
  }
}
