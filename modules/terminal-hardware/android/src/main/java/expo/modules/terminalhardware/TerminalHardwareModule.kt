package expo.modules.terminalhardware

import android.os.Bundle
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class TerminalHardwareModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("TerminalHardware")

    Events("onScan")

    OnCreate {
      val context = appContext.reactContext
      if (context != null) {
        TerminalHardware.initialize(context) { code ->
          sendEvent("onScan", Bundle().apply { putString("code", code) })
        }
      }
    }

    Function("getStatus") {
      TerminalHardware.status()
    }

    AsyncFunction("printSlip") { payload: Map<String, Any?> ->
      TerminalHardware.printSlip(payload)
    }

    AsyncFunction("triggerScan") {
      TerminalHardware.triggerScan()
    }

    OnDestroy {
      TerminalHardware.shutdown()
    }
  }
}
