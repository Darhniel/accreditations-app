import { Platform } from 'react-native';
import {
  getTerminalHardwareStatus,
  isTerminalHardwareAvailable,
  printTerminalSlip,
  subscribeToTerminalScans,
  triggerTerminalScan,
} from '../../modules/terminal-hardware';

export {
  getTerminalHardwareStatus,
  isTerminalHardwareAvailable,
  subscribeToTerminalScans,
  triggerTerminalScan,
};

export interface SlipPrintOutcome {
  /** True only when the slip bytes were written to the printer. */
  printed: boolean;
  /** User-facing notice, or null when no notice is needed. */
  message: string | null;
}

/**
 * Sends a Hakuna check-in `print` object to the built-in terminal printer.
 * Never throws: printing must not block or undo a completed check-in.
 */
export async function printOrganizerSlip(
  payload: Record<string, unknown> | null | undefined
): Promise<SlipPrintOutcome> {
  if (!payload || Object.keys(payload).length === 0) {
    return { printed: false, message: null };
  }
  if (Platform.OS !== 'android') {
    return { printed: false, message: null };
  }
  if (!isTerminalHardwareAvailable()) {
    return {
      printed: false,
      message:
        'Slip not printed: this build has no terminal printer support. Install the latest preview build.',
    };
  }
  try {
    const printed = await printTerminalSlip(payload);
    if (!printed) {
      const reason = 'The printer did not confirm the slip.';
      console.warn('Slip print failed:', reason);
      return { printed: false, message: `Slip not printed: ${reason}` };
    }
    return { printed: true, message: 'Slip sent to the printer.' };
  } catch (error) {
    const reason =
      error instanceof Error && error.message
        ? error.message
        : 'Unknown printer error.';
    console.warn('Slip print failed:', reason, error);
    return { printed: false, message: `Slip not printed: ${reason}` };
  }
}
