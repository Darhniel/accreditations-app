package expo.modules.terminalhardware

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.zyapi.CommonApi
import java.io.IOException
import java.nio.charset.Charset
import kotlin.concurrent.thread

/**
 * Built-in printer/scanner bridge for the QS5501L / QS5501H Android terminal.
 *
 * The startup sequence, GPIO pins, serial port and scanner broadcasts follow
 * the vendor demo (printersdk/QS5501L_5501HDEMO App.java). Only one CommonApi
 * instance exists for the app lifetime, as required by the vendor library.
 */
object TerminalHardware {
  private const val TAG = "TerminalHardware"
  private const val SERIAL_PATH = "/dev/ttyMT1"
  private const val SERIAL_BAUD = 115200
  private const val PIN_5501L = 84
  private const val PIN_5501H = 68
  private const val PIN_SCAN_POWER = 74
  private const val PIN_SCAN_HEAD = 75
  private const val OUT_OF_PAPER_MESSAGE =
      "Printer is out of paper. Load a new paper roll and try again."
  private const val PAPER_OUT_FRESH_MS = 3000L
  private const val PAPER_OUT_REPLY_WAIT_MS = 500L

  private val handler = Handler(Looper.getMainLooper())
  private val writeLock = Any()

  private var appContext: Context? = null
  private var commonApi: CommonApi? = null
  private var serialFd: Int = -1
  private var pin: Int = PIN_5501L
  private var initialized = false
  @Volatile private var ready = false
  private var receiverRegistered = false
  private var reading = false
  private var scanHeadOn = false
  private var onScan: ((String) -> Unit)? = null

  // The printer sends 1C 00 0C 0F on the serial port when it has no paper
  // (same check as the vendor demo's NOPAPER broadcast).
  private val noPaperStatus = byteArrayOf(0x1C, 0x00, 0x0C, 0x0F)
  private val noPaperTail = ByteArray(3)
  private var noPaperTailSize = 0
  // Time of the last out-of-paper report, or 0 when the printer has paper.
  @Volatile private var paperOutAt = 0L

  private val scanReceiver = object : BroadcastReceiver() {
    override fun onReceive(context: Context?, intent: Intent?) {
      if (intent == null) return
      when (intent.action) {
        "ismart.intent.scandown" -> triggerScan()
        "com.qs.scancode" -> {
          val code = intent.getStringExtra("code")?.trim().orEmpty()
          if (code.isNotEmpty()) emitScan(code)
        }
      }
    }
  }

  @Synchronized
  fun initialize(context: Context, listener: (String) -> Unit) {
    onScan = listener
    if (initialized) return
    initialized = true
    appContext = context.applicationContext

    // Register the vendor scan-key receiver first; this does not need the
    // printer library and works even if the serial device is missing.
    registerScanReceiver()

    try {
      val api = CommonApi()
      commonApi = api
      pin = if (Build.MODEL.equals("5501H", ignoreCase = true)) PIN_5501H else PIN_5501L

      // Vendor power-up sequence: hold the model detection pin, release it
      // after one second, then open the printer serial port.
      api.setGpioDir(pin, 0)
      api.getGpioIn(pin)
      handler.postDelayed({
        try {
          api.setGpioDir(pin, 1)
          api.setGpioOut(pin, 1)
        } catch (t: Throwable) {
          Log.w(TAG, "Terminal GPIO power-up failed", t)
        }
      }, 1000L)

      serialFd = api.openCom(SERIAL_PATH, SERIAL_BAUD, 8, 'N', 1)
      if (serialFd > 0) {
        handler.postDelayed({
          if (serialFd > 0) {
            try {
              // Raise the printer power lines. Black-label (gap) detection is
              // turned off (vendor demo default-off command, last byte 0x66):
              // receipt paper has no black mark, so detection on makes the
              // printer feed long blank paper after each slip.
              send(byteArrayOf(0x1B, 0x23, 0x23, 0x35, 0x36, 0x55, 0x50))
              if (pin == PIN_5501L) {
                api.setGpioDir(PIN_SCAN_POWER, 1)
                api.setGpioOut(PIN_SCAN_POWER, 1)
                api.setGpioDir(PIN_SCAN_HEAD, 1)
                api.setGpioOut(PIN_SCAN_HEAD, 0)
              }
              send(
                  byteArrayOf(
                      0x1F,
                      0x1B,
                      0x1F,
                      0x80.toByte(),
                      0x04,
                      0x05,
                      0x06,
                      0x66
                  )
              )
              startReader()
            } catch (t: Throwable) {
              Log.w(TAG, "Terminal printer startup commands failed", t)
            } finally {
              ready = true
            }
          }
        }, 2000L)
      } else {
        Log.w(TAG, "Could not open $SERIAL_PATH (fd=$serialFd)")
      }
    } catch (t: Throwable) {
      Log.w(TAG, "Terminal hardware is not available on this device", t)
    }
  }

  fun status(): Map<String, Any?> =
      mapOf(
          "available" to (commonApi != null),
          "initialized" to initialized,
          "ready" to ready,
          "serialOpen" to (serialFd > 0),
          "pin" to pin,
          "model" to Build.MODEL
      )

  private fun registerScanReceiver() {
    val context = appContext ?: return
    if (receiverRegistered) return
    try {
      val filter = IntentFilter().apply {
        addAction("ismart.intent.scandown")
        addAction("com.qs.scancode")
      }
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        context.registerReceiver(scanReceiver, filter, Context.RECEIVER_EXPORTED)
      } else {
        context.registerReceiver(scanReceiver, filter)
      }
      receiverRegistered = true
    } catch (t: Throwable) {
      Log.w(TAG, "Could not register the hardware scan receiver", t)
    }
  }

  private fun send(data: ByteArray) {
    synchronized(writeLock) {
      val api = commonApi ?: throw IOException("Terminal printer library is not loaded")
      val fd = serialFd
      if (fd <= 0) throw IOException("Terminal printer is not open")
      api.writeCom(fd, data, data.size)
    }
  }

  /**
   * Writes a print job in small chunks with a short pause between chunks.
   * The printer's serial buffer is small; one large write is cut off partway,
   * so only the start of the slip prints.
   */
  private fun sendChunked(data: ByteArray) {
    val chunkSize = 256
    synchronized(writeLock) {
      val api = commonApi ?: throw IOException("Terminal printer library is not loaded")
      val fd = serialFd
      if (fd <= 0) throw IOException("Terminal printer is not open")
      var offset = 0
      while (offset < data.size) {
        val count = minOf(chunkSize, data.size - offset)
        val chunk = data.copyOfRange(offset, offset + count)
        val written = api.writeCom(fd, chunk, count)
        if (written < 0) {
          // A negative return means the printer rejected the chunk or the
          // serial port failed. Stop so the caller can show the failure.
          throw IOException(
              "The printer stopped responding after $offset of ${data.size} bytes (error $written)."
          )
        }
        // Some firmware returns 0 after accepting the whole chunk; only a
        // positive value is used as the written count.
        offset += if (written > 0) minOf(written, count) else count
        if (offset < data.size) Thread.sleep(12)
      }
    }
  }

  /** Turns on the scan head. The scan key broadcast calls this automatically. */
  fun triggerScan(): Boolean {
    return try {
      send(byteArrayOf(0x1B, 0x23, 0x23, 0x35, 0x35, 0x44, 0x4E))
      if (pin == PIN_5501L) {
        scanHeadOn = true
        handler.postDelayed({
          try {
            commonApi?.setGpioDir(PIN_SCAN_HEAD, 1)
            commonApi?.setGpioOut(PIN_SCAN_HEAD, 1)
          } catch (t: Throwable) {
            Log.w(TAG, "Could not turn on the scan head", t)
          }
        }, 50L)
        handler.postDelayed({
          if (scanHeadOn) {
            turnOffScanHead()
            scanHeadOn = false
          }
        }, 15000L)
      }
      true
    } catch (t: Throwable) {
      Log.w(TAG, "Could not start the hardware scanner", t)
      false
    }
  }

  private fun turnOffScanHead() {
    try {
      commonApi?.setGpioDir(PIN_SCAN_HEAD, 1)
      commonApi?.setGpioOut(PIN_SCAN_HEAD, 0)
    } catch (t: Throwable) {
      Log.w(TAG, "Could not turn off the scan head", t)
    }
  }

  private fun startReader() {
    if (reading) return
    reading = true
    thread(name = "terminal-scanner", isDaemon = true) {
      val buffer = ByteArray(1024)
      while (reading) {
        try {
          val api = commonApi
          val fd = serialFd
          if (api == null || fd <= 0) break
          val count = api.readComEx(fd, buffer, buffer.size, 0, 0)
          if (count <= 0) {
            Thread.sleep(50)
            continue
          }
          updatePaperStatus(buffer.copyOfRange(0, count))
          val raw = String(buffer, 0, count, Charset.forName("GBK"))
          val trimmed = raw.replace("\r", "").replace("\n", "").trim()
          if (
              trimmed.isNotEmpty() &&
                  trimmed != "start" &&
                  !trimmed.contains("##55") &&
                  !trimmed.contains("##56")
          ) {
            // Booking and card codes are printable ASCII; drop printer status noise.
            val code = trimmed.filter { it.code in 32..126 }
            if (code.isNotEmpty()) emitScan(code)
          }
        } catch (t: Throwable) {
          if (reading) Log.w(TAG, "Scanner read failed", t)
          try {
            Thread.sleep(200)
          } catch (_: InterruptedException) {
            // Stop requested.
          }
        }
      }
    }
  }

  /**
   * Watches the serial input for the printer's out-of-paper status packet.
   * Runs only on the reader thread. Keeps the last three bytes so a packet
   * split across two reads is still found.
   */
  private fun updatePaperStatus(chunk: ByteArray) {
    if (chunk.isEmpty()) return
    val probe = ByteArray(noPaperTailSize + chunk.size)
    System.arraycopy(noPaperTail, 0, probe, 0, noPaperTailSize)
    System.arraycopy(chunk, 0, probe, noPaperTailSize, chunk.size)

    var found = false
    var i = 0
    while (i + noPaperStatus.size <= probe.size) {
      var match = true
      for (j in noPaperStatus.indices) {
        if (probe[i + j] != noPaperStatus[j]) {
          match = false
          break
        }
      }
      if (match) {
        found = true
        break
      }
      i++
    }

    if (found) {
      if (paperOutAt == 0L) Log.w(TAG, "Printer reports out of paper")
      paperOutAt = System.currentTimeMillis()
    }

    val keep = minOf(noPaperTail.size, probe.size)
    System.arraycopy(probe, probe.size - keep, noPaperTail, 0, keep)
    noPaperTailSize = keep
  }

  private fun emitScan(code: String) {
    if (pin == PIN_5501L) {
      turnOffScanHead()
      scanHeadOn = false
    }
    val listener = onScan ?: return
    handler.post { listener.invoke(code) }
  }

  /**
   * Renders the Hakuna check-in `print` payload as a 58mm ESC/POS slip and
   * writes it to the built-in printer. Throws when the printer is not usable.
   */
  fun printSlip(payload: Map<String, Any?>): Boolean {
    try {
      commonApi ?: throw IllegalStateException(
          "Terminal printer is not available on this device. Check that this is a QS5501 terminal."
      )
      val deadline = System.currentTimeMillis() + 5000L
      while ((serialFd <= 0 || !ready) && System.currentTimeMillis() < deadline) {
        Thread.sleep(100)
      }
      if (serialFd <= 0) {
        throw IllegalStateException("Terminal printer serial port did not open.")
      }
      if (!ready) {
        throw IllegalStateException("Terminal printer did not answer during start-up.")
      }

      val startedAt = System.currentTimeMillis()
      // A report from the last few seconds means the paper is probably still out.
      if (paperOutAt > 0L && startedAt - paperOutAt < PAPER_OUT_FRESH_MS) {
        throw IllegalStateException(OUT_OF_PAPER_MESSAGE)
      }

      val bytes = SlipRenderer.build(payload)
      sendChunked(bytes)

      // The printer reports out-of-paper in reply to a print job. Wait a short
      // time for that reply instead of assuming the slip printed.
      val waitUntil = System.currentTimeMillis() + PAPER_OUT_REPLY_WAIT_MS
      while (System.currentTimeMillis() < waitUntil) {
        if (paperOutAt >= startedAt) {
          throw IllegalStateException(OUT_OF_PAPER_MESSAGE)
        }
        Thread.sleep(25)
      }

      // No out-of-paper reply: clear an old report so the next job starts clean.
      paperOutAt = 0L
      Log.i(TAG, "Slip sent to the printer (${bytes.size} bytes)")
      return true
    } catch (t: Throwable) {
      Log.e(TAG, "Print failed: ${t.message ?: t.javaClass.simpleName}", t)
      throw when (t) {
        is IllegalStateException, is IOException -> t
        else ->
            IOException(
                "Printer error: ${t.message ?: t.javaClass.simpleName}",
                t
            )
      }
    }
  }

  @Synchronized
  fun shutdown() {
    reading = false
    try {
      if (receiverRegistered) {
        appContext?.unregisterReceiver(scanReceiver)
        receiverRegistered = false
      }
    } catch (t: Throwable) {
      Log.w(TAG, "Could not unregister the scan receiver", t)
    }
    try {
      val fd = serialFd
      if (fd > 0) {
        commonApi?.closeCom(fd)
      }
    } catch (t: Throwable) {
      Log.w(TAG, "Could not close the printer serial port", t)
    }
    serialFd = -1
  }
}

