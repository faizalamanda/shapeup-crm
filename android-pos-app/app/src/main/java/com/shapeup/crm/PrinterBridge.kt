package com.shapeup.crm

import android.Manifest
import android.annotation.SuppressLint
import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothManager
import android.bluetooth.BluetoothSocket
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.os.Build
import android.print.PrintAttributes
import android.print.PrintManager
import android.provider.Settings
import android.util.Base64
import android.webkit.JavascriptInterface
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.core.content.ContextCompat
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.io.OutputStream
import java.net.HttpURLConnection
import java.net.Inet4Address
import java.net.InetSocketAddress
import java.net.NetworkInterface
import java.net.Socket
import java.net.URL
import java.util.UUID
import java.util.concurrent.Callable
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.locks.ReentrantLock

class PrinterBridge(private val activity: MainActivity) {
    // Standard Serial Port Profile (SPP) UUID untuk seluruh printer thermal Bluetooth
    private val SPP_UUID: UUID = UUID.fromString("00001101-0000-1000-8000-00805F9B34FB")

    private var activeSocket: BluetoothSocket? = null
    private var activeOutputStream: OutputStream? = null
    private var activeMacAddress: String? = null
    private var activePrintWebView: WebView? = null

    private val lanLocks = ConcurrentHashMap<String, ReentrantLock>()
    private val lanExecutor = Executors.newFixedThreadPool(4)

    private fun getBluetoothAdapter(): BluetoothAdapter? {
        val manager = activity.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager
        return manager?.adapter ?: BluetoothAdapter.getDefaultAdapter()
    }

    private fun ensureBluetoothPermission(): Boolean {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            val hasConnect = ContextCompat.checkSelfPermission(
                activity,
                Manifest.permission.BLUETOOTH_CONNECT
            ) == PackageManager.PERMISSION_GRANTED
            if (!hasConnect) {
                activity.runOnUiThread {
                    activity.requestBluetoothPermissions()
                }
                return false
            }
        }
        return true
    }

    /**
     * Mengambil daftar printer Bluetooth yang sudah pernah dipasangkan (Paired Devices)
     * di menu Pengaturan Bluetooth tablet/HP Android.
     */
    @SuppressLint("MissingPermission")
    @JavascriptInterface
    fun getPairedPrinters(): String {
        return try {
            if (!ensureBluetoothPermission()) {
                return "[]"
            }
            val adapter = getBluetoothAdapter() ?: return "[]"
            val devices = adapter.bondedDevices ?: return "[]"
            val jsonList = devices.map { device ->
                val safeName = (device.name ?: "Unknown Device").replace("\"", "\\\"")
                val safeAddress = (device.address ?: "").replace("\"", "\\\"")
                "{\"name\":\"$safeName\",\"address\":\"$safeAddress\"}"
            }
            "[${jsonList.joinToString(",")}]"
        } catch (e: Exception) {
            "[]"
        }
    }

    /**
     * Membuka menu Pengaturan Bluetooth bawaan HP/Tablet Android
     */
    @JavascriptInterface
    fun openBluetoothSettings() {
        try {
            val intent = Intent(Settings.ACTION_BLUETOOTH_SETTINGS)
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            activity.startActivity(intent)
        } catch (_: Exception) {}
    }

    /**
     * Membuka dialog ubah alamat server
     */
    @JavascriptInterface
    fun openServerSettings() {
        activity.runOnUiThread {
            activity.showServerUrlDialog()
        }
    }

    /**
     * Memeriksa apakah socket printer sedang dalam kondisi terhubung
     */
    @JavascriptInterface
    fun isConnected(): Boolean {
        return activeSocket?.isConnected == true
    }

    /**
     * Mengirim data cetak raw ESC/POS dalam format Base64 secara native.
     * Menggunakan socket RFCOMM Bluetooth Classic yang sangat stabil dan anti-sleep.
     */
    @SuppressLint("MissingPermission")
    @JavascriptInterface
    fun print(base64Data: String, targetMacAddress: String): String {
        return try {
            if (!ensureBluetoothPermission()) {
                return "ERROR: Izin Bluetooth belum diberikan. Silakan izinkan akses perangkat di sekitar pada pop-up yang muncul lalu coba lagi."
            }
            if (base64Data.isBlank()) {
                return "ERROR: Data cetak kosong"
            }

            val rawBytes = Base64.decode(base64Data, Base64.DEFAULT)
            val adapter = getBluetoothAdapter() ?: return "ERROR: Bluetooth tidak tersedia di perangkat ini"

            if (!adapter.isEnabled) {
                return "ERROR: Bluetooth HP/Tablet sedang nonaktif. Silakan aktifkan Bluetooth terlebih dahulu."
            }

            // Tentukan target MAC Address: bisa dikirim berupa MAC Address ("66:22:...") ATAU Nama Printer ("MPT-II")
            val query = targetMacAddress.trim()
            val bonded = adapter.bondedDevices
            if (bonded.isNullOrEmpty()) {
                return "ERROR: Belum ada printer Bluetooth yang dipasangkan di HP/Tablet ini."
            }

            var mac = ""
            if (query.isNotEmpty()) {
                val exactMatch = bonded.find { d ->
                    d.address.equals(query, ignoreCase = true) ||
                    (d.name != null && d.name.equals(query, ignoreCase = true))
                }
                if (exactMatch != null) {
                    mac = exactMatch.address
                } else if (BluetoothAdapter.checkBluetoothAddress(query.uppercase())) {
                    mac = query.uppercase()
                }
            }

            if (mac.isBlank()) {
                // Prioritaskan device yang namanya mengandung printer/pos/thermal
                val matched = bonded.find { d ->
                    val n = (d.name ?: "").lowercase()
                    n.contains("print") || n.contains("pos") || n.contains("rpp") || n.contains("mpt") || n.contains("thermal")
                } ?: bonded.first()
                mac = matched.address
            }

            // Gunakan socket aktif jika masih terhubung ke MAC yang sama
            if (activeSocket == null || !activeSocket!!.isConnected || activeMacAddress != mac) {
                closeConnection()

                val device: BluetoothDevice = adapter.getRemoteDevice(mac)
                adapter.cancelDiscovery()

                // Buat socket RFCOMM SPP
                val socket = device.createRfcommSocketToServiceRecord(SPP_UUID)
                socket.connect()

                activeSocket = socket
                activeOutputStream = socket.outputStream
                activeMacAddress = mac
            }

            // Kirim byte cetak ke hardware printer secara bertahap (Chunked Flow Control)
            // guna mencegah RX Buffer Overflow (4KB limit) pada printer thermal 58mm saat mencetak struk panjang/logo
            val out = activeOutputStream ?: return "ERROR: Output stream printer tidak tersedia"
            val chunkSize = 512
            var offset = 0
            while (offset < rawBytes.size) {
                val length = minOf(chunkSize, rawBytes.size - offset)
                out.write(rawBytes, offset, length)
                out.flush()
                offset += length
                if (offset < rawBytes.size) {
                    Thread.sleep(35)
                }
            }

            "SUCCESS"
        } catch (e: Exception) {
            closeConnection()
            "ERROR: " + (e.message ?: "Gagal mencetak ke printer. Pastikan printer menyala.")
        }
    }

    @JavascriptInterface
    fun disconnect() {
        closeConnection()
    }

    /**
     * Mencari interface jaringan WiFi aktif agar TCP LAN tetap menembus printer lokal
     * meskipun WiFi kasir tidak tersambung ke internet dan Android beralih ke data seluler.
     */
    @Suppress("DEPRECATION")
    private fun resolveWifiNetwork(): Network? {
        return try {
            val cm = activity.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return null
            for (network in cm.allNetworks) {
                val caps = cm.getNetworkCapabilities(network) ?: continue
                if (caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) {
                    return network
                }
            }
            null
        } catch (_: Exception) {
            null
        }
    }

    private fun createLanSocket(): Socket {
        val wifiNet = resolveWifiNetwork()
        if (wifiNet != null) {
            try {
                return wifiNet.socketFactory.createSocket()
            } catch (_: Exception) {
                // Fallback to default socket
            }
        }
        return Socket()
    }

    /**
     * Mengirim data cetak raw ESC/POS Base64 langsung ke Printer WiFi / Kabel LAN (TCP port 9100).
     * Berjalan di background thread dengan lock per-IP agar aman dari NetworkOnMainThreadException & tabrakan job.
     */
    @JavascriptInterface
    fun printLan(base64Data: String, ip: String, port: Int): String {
        val cleanIp = ip.trim()
        val safePort = if (port in 1..65535) port else 9100
        if (cleanIp.isEmpty()) {
            return "ERROR: Alamat IP printer LAN kosong."
        }
        if (base64Data.isBlank()) {
            return "ERROR: Data cetak kosong."
        }

        val rawBytes = try {
            Base64.decode(base64Data, Base64.DEFAULT)
        } catch (e: Exception) {
            return "ERROR: Format data cetak tidak valid (${e.message ?: "decode error"})."
        }

        val future = lanExecutor.submit(Callable {
            val lockKey = "$cleanIp:$safePort"
            val lock = lanLocks.getOrPut(lockKey) { ReentrantLock() }
            lock.lock()
            var socket: Socket? = null
            try {
                socket = createLanSocket()
                socket.soTimeout = 4000
                socket.connect(InetSocketAddress(cleanIp, safePort), 3500)

                val out = socket.getOutputStream()
                val chunkSize = 4096
                var offset = 0
                while (offset < rawBytes.size) {
                    val length = minOf(chunkSize, rawBytes.size - offset)
                    out.write(rawBytes, offset, length)
                    out.flush()
                    offset += length
                }
                // Beri jeda singkat agar buffer printer LAN memproses auto-cut / logo sebelum socket ditutup
                Thread.sleep(80)
                "SUCCESS"
            } catch (e: Exception) {
                "ERROR: Gagal terhubung ke printer LAN $cleanIp:$safePort (${e.message ?: "Timeout"})."
            } finally {
                try {
                    socket?.close()
                } catch (_: Exception) {}
                lock.unlock()
            }
        })

        return try {
            future.get(8, TimeUnit.SECONDS)
        } catch (e: Exception) {
            "ERROR: Timeout mencetak ke printer LAN $cleanIp:$safePort."
        }
    }

    private fun resolveWifiSubnetPrefix(): String? {
        // 1. Primary: Query exact IPv4 address from active WiFi LinkProperties (API 21+, 100% accurate on Android)
        try {
            val wifiNet = resolveWifiNetwork()
            if (wifiNet != null) {
                val cm = activity.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
                val linkProps = cm?.getLinkProperties(wifiNet)
                if (linkProps != null) {
                    for (linkAddr in linkProps.linkAddresses) {
                        val addr = linkAddr.address
                        if (addr is Inet4Address && !addr.isLoopbackAddress) {
                            val host = addr.hostAddress ?: continue
                            val lastDot = host.lastIndexOf('.')
                            if (lastDot > 0) return host.substring(0, lastDot + 1)
                        }
                    }
                }
            }
        } catch (_: Exception) {}

        // 2. Fallback: Inspect active NetworkInterfaces (wlan/eth prioritized)
        val wifiPrefixes = linkedSetOf<String>()
        val otherPrefixes = linkedSetOf<String>()
        try {
            val interfaces = NetworkInterface.getNetworkInterfaces()
            while (interfaces != null && interfaces.hasMoreElements()) {
                val nif = interfaces.nextElement()
                if (!nif.isUp || nif.isLoopback) continue
                val nifName = (nif.name ?: "").lowercase()
                val isLanInterface = nifName.startsWith("wlan") || nifName.startsWith("eth") || nifName.startsWith("ap")
                val addrs = nif.inetAddresses
                while (addrs != null && addrs.hasMoreElements()) {
                    val addr = addrs.nextElement()
                    if (addr is Inet4Address && addr.isSiteLocalAddress && !addr.isLoopbackAddress) {
                        val host = addr.hostAddress ?: continue
                        val lastDot = host.lastIndexOf('.')
                        if (lastDot > 0) {
                            val prefix = host.substring(0, lastDot + 1)
                            if (isLanInterface) wifiPrefixes.add(prefix) else otherPrefixes.add(prefix)
                        }
                    }
                }
            }
        } catch (_: Exception) {}

        return wifiPrefixes.firstOrNull() ?: otherPrefixes.firstOrNull()
    }

    private fun openWifiHttpConnection(url: URL): HttpURLConnection {
        val wifiNet = resolveWifiNetwork()
        if (wifiNet != null) {
            try {
                return wifiNet.openConnection(url) as HttpURLConnection
            } catch (_: Exception) {
                // Fallback to default URL connection
            }
        }
        return url.openConnection() as HttpURLConnection
    }

    /**
     * Memindai printer di jaringan WiFi/LAN melalui 3 jalur sekaligus:
     * 1. NSD / mDNS (_pdl-datastream._tcp. & _ipp._tcp.) untuk printer jaringan/WiFi dengan nama asli
     * 2. Raw TCP Port 9100 subnet probe untuk printer thermal LAN/WiFi silent
     * 3. ShapeUp PC Print Agent Port 19191 untuk menarik daftar printer USB & Sharing di PC Windows/Mac
     * Mengembalikan JSON array: [{"ip":"...","port":...,"name":"...","kind":"lan|pc-agent|mdns-ipp","agentUrl":"..."}]
     */
    @Suppress("DEPRECATION")
    @JavascriptInterface
    fun scanLanPrinters(): String {
        val future = lanExecutor.submit(Callable {
            val results = JSONArray()
            val seenKeys = linkedSetOf<String>()

            fun addEntry(ip: String, port: Int, name: String?, kind: String, agentUrl: String? = null) {
                val cleanIp = ip.trim()
                if (cleanIp.isEmpty()) return
                val cleanName = name?.trim()?.takeIf { it.isNotEmpty() }
                val dedupeKey = "${cleanIp}:${port}:${kind}:${cleanName ?: ""}"
                if (!seenKeys.add(dedupeKey)) return
                val obj = JSONObject()
                obj.put("ip", cleanIp)
                obj.put("port", port)
                if (cleanName != null) obj.put("name", cleanName)
                obj.put("kind", kind)
                if (!agentUrl.isNullOrBlank()) obj.put("agentUrl", agentUrl)
                results.put(obj)
            }

            // 1. NSD / mDNS discovery (1.2s window, safe listener cleanup)
            val nsdManager = activity.getSystemService(Context.NSD_SERVICE) as? NsdManager
            val nsdListeners = mutableListOf<NsdManager.DiscoveryListener>()
            if (nsdManager != null) {
                val serviceTypes = listOf("_pdl-datastream._tcp.", "_ipp._tcp.")
                for (svcType in serviceTypes) {
                    try {
                        val listener = object : NsdManager.DiscoveryListener {
                            override fun onDiscoveryStarted(regType: String) {}
                            override fun onServiceFound(serviceInfo: NsdServiceInfo) {
                                try {
                                    nsdManager.resolveService(serviceInfo, object : NsdManager.ResolveListener {
                                        override fun onResolveFailed(info: NsdServiceInfo, errorCode: Int) {}
                                        override fun onServiceResolved(resolved: NsdServiceInfo) {
                                            val hostIp = resolved.host?.hostAddress ?: return
                                            val svcPort = if (resolved.port > 0) resolved.port else 9100
                                            val kind = if (svcPort == 9100) "lan" else "mdns-ipp"
                                            synchronized(results) {
                                                addEntry(hostIp, svcPort, resolved.serviceName, kind)
                                            }
                                        }
                                    })
                                } catch (_: Exception) {}
                            }
                            override fun onServiceLost(serviceInfo: NsdServiceInfo) {}
                            override fun onDiscoveryStopped(serviceType: String) {}
                            override fun onStartDiscoveryFailed(serviceType: String, errorCode: Int) {}
                            override fun onStopDiscoveryFailed(serviceType: String, errorCode: Int) {}
                        }
                        nsdListeners.add(listener)
                        nsdManager.discoverServices(svcType, NsdManager.PROTOCOL_DNS_SD, listener)
                    } catch (_: Exception) {}
                }
            }

            // 2 & 3. Concurrent subnet scan on port 9100 (Thermal LAN) + port 19191 (PC Print Agent)
            val targetPrefix = resolveWifiSubnetPrefix()
            val found9100 = java.util.Collections.synchronizedList(mutableListOf<Int>())
            val found19191 = java.util.Collections.synchronizedList(mutableListOf<Int>())

            if (targetPrefix != null) {
                val probePool = Executors.newFixedThreadPool(64)
                try {
                    val tasks = (1..254).flatMap { hostNum ->
                        val candidateIp = "$targetPrefix$hostNum"
                        listOf(
                            Callable {
                                var s: Socket? = null
                                try {
                                    s = createLanSocket()
                                    s.connect(InetSocketAddress(candidateIp, 9100), 220)
                                    found9100.add(hostNum)
                                } catch (_: Exception) {
                                } finally {
                                    try { s?.close() } catch (_: Exception) {}
                                }
                            },
                            Callable {
                                var s: Socket? = null
                                try {
                                    s = createLanSocket()
                                    s.connect(InetSocketAddress(candidateIp, 19191), 220)
                                    found19191.add(hostNum)
                                } catch (_: Exception) {
                                } finally {
                                    try { s?.close() } catch (_: Exception) {}
                                }
                            }
                        )
                    }
                    probePool.invokeAll(tasks, 2800, TimeUnit.MILLISECONDS)
                } catch (_: Exception) {
                } finally {
                    probePool.shutdownNow()
                }
            } else {
                // Give NSD 1.2s when no subnet prefix found
                try { Thread.sleep(1200) } catch (_: Exception) {}
            }

            // Cleanup NSD listeners cleanly
            if (nsdManager != null) {
                for (listener in nsdListeners) {
                    try { nsdManager.stopServiceDiscovery(listener) } catch (_: Exception) {}
                }
            }

            // Fetch PC printers from any responding ShapeUp Print Agent (port 19191)
            found19191.sort()
            for (hostNum in found19191) {
                val pcIp = "$targetPrefix$hostNum"
                val baseUrl = "http://$pcIp:19191"
                var conn: HttpURLConnection? = null
                try {
                    conn = openWifiHttpConnection(URL("$baseUrl/printers"))
                    conn.requestMethod = "GET"
                    conn.connectTimeout = 1000
                    conn.readTimeout = 1200
                    if (conn.responseCode == 200) {
                        val body = BufferedReader(InputStreamReader(conn.inputStream)).use { it.readText() }
                        val json = JSONObject(body)
                        val arr = json.optJSONArray("printers")
                        if (arr != null) {
                            for (i in 0 until arr.length()) {
                                val p = arr.optJSONObject(i) ?: continue
                                val pName = p.optString("name", "").trim()
                                if (pName.isNotEmpty()) {
                                    synchronized(results) {
                                        addEntry(pcIp, 19191, pName, "pc-agent", baseUrl)
                                    }
                                }
                            }
                        }
                    }
                } catch (_: Exception) {
                } finally {
                    try { conn?.disconnect() } catch (_: Exception) {}
                }
            }

            // Add raw port 9100 entries (mDNS entries with same IP & port 9100 already added)
            found9100.sort()
            for (hostNum in found9100) {
                val lanIp = "$targetPrefix$hostNum"
                synchronized(results) {
                    var alreadyNamed = false
                    for (i in 0 until results.length()) {
                        val existing = results.optJSONObject(i) ?: continue
                        if (existing.optString("ip") == lanIp && existing.optInt("port") == 9100 && existing.optString("kind") == "lan") {
                            alreadyNamed = true
                            break
                        }
                    }
                    if (!alreadyNamed) {
                        addEntry(lanIp, 9100, null, "lan")
                    }
                }
            }

            results.toString()
        })

        return try {
            future.get(6, TimeUnit.SECONDS)
        } catch (_: Exception) {
            "[]"
        }
    }

    /**
     * Mencetak raw ESC/POS Base64 secara silent ke Printer USB/Sharing di PC Windows/Mac
     * melalui ShapeUp Print Agent (HTTP POST http://<ip-pc>:19191/print).
     */
    @JavascriptInterface
    fun printViaAgentLan(base64Data: String, agentUrl: String, printerName: String): String {
        val cleanUrl = agentUrl.trim().trimEnd('/')
        val cleanPrinter = printerName.trim()
        if (cleanUrl.isEmpty() || cleanPrinter.isEmpty()) {
            return "ERROR: Alamat Agent PC atau nama printer kosong."
        }
        if (base64Data.isBlank()) {
            return "ERROR: Data cetak kosong."
        }

        val future = lanExecutor.submit(Callable {
            var conn: HttpURLConnection? = null
            try {
                val payload = JSONObject()
                payload.put("rawBase64", base64Data)
                payload.put("printerName", cleanPrinter)
                val bodyBytes = payload.toString().toByteArray(Charsets.UTF_8)

                conn = openWifiHttpConnection(URL("$cleanUrl/print"))
                conn.requestMethod = "POST"
                conn.connectTimeout = 3500
                conn.readTimeout = 5000
                conn.doOutput = true
                conn.setRequestProperty("Content-Type", "application/json")
                conn.outputStream.use { it.write(bodyBytes) }

                val code = conn.responseCode
                val stream = if (code in 200..299) conn.inputStream else conn.errorStream
                val respText = if (stream != null) BufferedReader(InputStreamReader(stream)).use { it.readText() } else ""
                val respJson = try { JSONObject(respText) } catch (_: Exception) { null }
                if (code == 200 && respJson?.optBoolean("ok", false) == true) {
                    "SUCCESS"
                } else {
                    val errMsg = respJson?.optString("error", "")?.takeIf { it.isNotBlank() }
                        ?: "Agent merespons HTTP $code"
                    "ERROR: $errMsg"
                }
            } catch (e: Exception) {
                "ERROR: Gagal menghubungi PC Print Agent ($cleanUrl): ${e.message ?: "Timeout"}"
            } finally {
                try { conn?.disconnect() } catch (_: Exception) {}
            }
        })

        return try {
            future.get(9, TimeUnit.SECONDS)
        } catch (_: Exception) {
            "ERROR: Timeout menghubungi PC Print Agent ($cleanUrl)."
        }
    }

    /**
     * Membuka Android System Print Spooler (PrintManager) menggunakan HTML struk/tiket,
     * sama persis seperti dialog cetak Chrome Android (mendukung Printer Sharing, Mopria, IPP, WiFi).
     */
    @JavascriptInterface
    fun printSystemHtml(html: String, jobName: String): String {
        if (html.isBlank()) {
            return "ERROR: Konten cetak kosong."
        }
        val safeJob = jobName.trim().ifEmpty { "ShapeUp POS" }
        return try {
            activity.runOnUiThread {
                val printWebView = WebView(activity)
                activePrintWebView = printWebView
                printWebView.settings.javaScriptEnabled = false
                printWebView.webViewClient = object : WebViewClient() {
                    override fun onPageFinished(view: WebView?, url: String?) {
                        if (view == null) return
                        try {
                            val printManager = activity.getSystemService(Context.PRINT_SERVICE) as? PrintManager
                            if (printManager != null) {
                                val adapter = view.createPrintDocumentAdapter(safeJob)
                                printManager.print(safeJob, adapter, PrintAttributes.Builder().build())
                            }
                        } catch (_: Exception) {}
                    }
                }
                printWebView.loadDataWithBaseURL(null, html, "text/html", "UTF-8", null)
            }
            "SUCCESS"
        } catch (e: Exception) {
            "ERROR: Gagal membuka Layanan Cetak Android (${e.message ?: "Error"})."
        }
    }

    /**
     * Menyimpan file Base64 (Excel .xlsx / CSV .csv / PDF) langsung ke folder Downloads Android
     * dan menampilkan dialog Buka Berkas / Bagikan ke WhatsApp.
     */
    @JavascriptInterface
    fun downloadBase64File(base64Data: String, fileName: String, mimeType: String) {
        activity.saveBase64ToDownloads(base64Data, fileName, mimeType)
    }

    /**
     * Membagikan file Base64 (Excel .xlsx / CSV .csv / PDF) langsung melalui Native Android Share Sheet.
     */
    @JavascriptInterface
    fun shareBase64File(base64Data: String, fileName: String, mimeType: String) {
        activity.shareBase64FileNative(base64Data, fileName, mimeType)
    }

    /**
     * Membuka URL di browser Chrome / eksternal perangkat Android.
     */
    @JavascriptInterface
    fun openExternalBrowser(url: String) {
        activity.openUrlInExternalBrowser(url)
    }

    /**
     * Mengambil Firebase Cloud Messaging (FCM) Device Token APK untuk push notification.
     */
    @JavascriptInterface
    fun getFcmToken(): String {
        return activity.getCachedFcmToken()
    }

    /**
     * Meminta izin notifikasi Android 13+ (POST_NOTIFICATIONS) dari halaman web.
     */
    @JavascriptInterface
    fun requestNotificationPermission(): Boolean {
        return activity.requestNotificationPermission()
    }

    /**
     * Menampilkan notifikasi native Android langsung dari WebView (ketika event realtime terjadi).
     */
    @JavascriptInterface
    fun showNotification(title: String, body: String, url: String): String {
        return try {
            ShapeUpMessagingService.showLocalNotification(activity, title, body, url)
            "SUCCESS"
        } catch (e: Exception) {
            "ERROR: " + (e.message ?: "Gagal menampilkan notifikasi.")
        }
    }

    private fun closeConnection() {
        try {
            activeOutputStream?.close()
        } catch (_: Exception) {}
        try {
            activeSocket?.close()
        } catch (_: Exception) {}
        activeOutputStream = null
        activeSocket = null
        activeMacAddress = null
    }
}
