package expo.modules.terminalhardware

import java.io.ByteArrayOutputStream
import java.nio.charset.Charset
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone

/**
 * Builds the ESC/POS byte stream for the check-in slip on the built-in 58 mm
 * terminal printer (32 characters per line, centered).
 *
 * The layout mirrors the Hakuna Matata slip shown by the organizer:
 *   <accreditation point>
 *   ------------------------
 *   <guest name>
 *   ------------------------
 *   Package Type: ...
 *   Package Days: ...
 *   Family Size: ...
 *   Card Used: ...
 *   <Month day, year | hh:mm AM/PM>
 *
 * The slip uses the fields of the API `print` object:
 * guest_name, accreditation_point_name, package_type, package_days,
 * family_size, card_used_value. The last line is the date and time of the
 * print.
 *
 * Text commands are used instead of a raster bitmap: the payload is a few
 * hundred bytes, so it always fits the printer's serial buffer and the
 * printer's own font matches the organizer slip.
 */
object SlipRenderer {
  private const val DIVIDER = "------------------------"
  private val GBK: Charset = Charset.forName("GBK")

  private const val ESC = 0x1B.toByte()
  private const val GS = 0x1D.toByte()
  private const val BOLD_ON = 0x01.toByte()
  private const val BOLD_OFF = 0x00.toByte()

  fun build(payload: Map<String, Any?>): ByteArray {
    val out = ByteArrayOutputStream()
    // ESC @ reset printer, ESC a 1 center text, GS ! 0 normal font size.
    out.write(byteArrayOf(ESC, 0x40))
    out.write(byteArrayOf(ESC, 0x61, 0x01))
    out.write(byteArrayOf(GS, 0x21, 0x00))

    val point = text(payload, "accreditation_point_name")
    if (point.isNotEmpty()) {
      line(out, point, bold = true)
      line(out, DIVIDER)
    }

    val guestName = text(payload, "guest_name")
    if (guestName.isNotEmpty()) {
      line(out, guestName, bold = true)
      line(out, DIVIDER)
    }

    val rows = listOf(
        "Package Type" to text(payload, "package_type"),
        "Package Days" to text(payload, "package_days"),
        "Family Size" to text(payload, "family_size"),
        "Card Used" to text(payload, "card_used_value")
    )
    for ((label, value) in rows) {
      if (value.isEmpty()) continue
      line(out, "$label: $value")
    }

    line(out, formatDateTime(text(payload, "date_time")))

    // Feed a few lines so the slip can be torn off cleanly.
    out.write(byteArrayOf(ESC, 0x64, 0x04))
    return out.toByteArray()
  }

  private fun text(payload: Map<String, Any?>, key: String): String {
    val value = payload[key]?.toString()?.trim() ?: return ""
    return if (value.isNotEmpty() && value != "null") value else ""
  }

  /**
   * Formats the slip's date and time. Prefers the organizer's `date_time`
   * (server time) when present; falls back to the device clock otherwise.
   */
  private fun formatDateTime(value: String): String {
      val lagos = TimeZone.getTimeZone("Africa/Lagos")
      if (value.isNotEmpty()) {
          for (pattern in listOf("yyyy-MM-dd HH:mm:ss", "yyyy-MM-dd HH:mm")) {
              try {
                  val parser = SimpleDateFormat(pattern, Locale.US)
                  parser.timeZone = lagos
                  val parsed = parser.parse(value)
                  if (parsed != null) {
                      val formatter = SimpleDateFormat("MMMM d, yyyy | hh:mm a", Locale.US)
                      formatter.timeZone = lagos
                      return formatter.format(parsed)
                  }
              } catch (_: Exception) {
                  // Try the next pattern.
              }
          }
          // If the value does not match a known pattern, print it as-is.
          return value
      }
      val formatter = SimpleDateFormat("MMMM d, yyyy | hh:mm a", Locale.US)
      formatter.timeZone = lagos
      return formatter.format(Date())
  }

  private fun line(out: ByteArrayOutputStream, value: String, bold: Boolean = false) {
    if (bold) out.write(byteArrayOf(ESC, 0x45, BOLD_ON))
    out.write("$value\n".toByteArray(GBK))
    if (bold) out.write(byteArrayOf(ESC, 0x45, BOLD_OFF))
  }
}
