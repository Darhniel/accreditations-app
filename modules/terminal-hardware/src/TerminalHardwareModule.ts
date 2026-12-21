import { Platform } from 'react-native';
import { requireOptionalNativeModule } from 'expo-modules-core';

export type TerminalHardwareStatus = {
  available: boolean;
  initialized: boolean;
  ready: boolean;
  serialOpen: boolean;
  pin: number;
  model: string;
};

export type TerminalScanEvent = {
  code: string;
};

type TerminalHardwareNativeModule = {
  getStatus(): TerminalHardwareStatus;
  printSlip(payload: Record<string, unknown>): Promise<boolean>;
  triggerScan(): Promise<boolean>;
  addListener(
    eventName: 'onScan',
    listener: (event: TerminalScanEvent) => void
  ): { remove(): void };
};

let nativeModule: TerminalHardwareNativeModule | null | undefined;

function getNativeModule(): TerminalHardwareNativeModule | null {
  if (Platform.OS !== 'android') return null;
  if (nativeModule === undefined) {
    try {
      nativeModule =
        requireOptionalNativeModule<TerminalHardwareNativeModule>(
          'TerminalHardware'
        );
    } catch {
      nativeModule = null;
    }
  }
  return nativeModule ?? null;
}

/** True when the current build includes the terminal hardware module. */
export function isTerminalHardwareAvailable(): boolean {
  const module = getNativeModule();
  if (!module) return false;
  try {
    return Boolean(module.getStatus()?.available);
  } catch {
    return false;
  }
}

export function getTerminalHardwareStatus(): TerminalHardwareStatus | null {
  const module = getNativeModule();
  if (!module) return null;
  try {
    return module.getStatus();
  } catch {
    return null;
  }
}

export async function printTerminalSlip(
  payload: Record<string, unknown>
): Promise<boolean> {
  const module = getNativeModule();
  if (!module) {
    throw new Error('Native terminal hardware module is not installed.');
  }
  return module.printSlip(payload);
}

export async function triggerTerminalScan(): Promise<boolean> {
  const module = getNativeModule();
  if (!module) return false;
  try {
    return await module.triggerScan();
  } catch {
    return false;
  }
}

export function subscribeToTerminalScans(
  listener: (code: string) => void
): () => void {
  const module = getNativeModule();
  if (!module) return () => undefined;
  const subscription = module.addListener('onScan', (event) => {
    const code = typeof event?.code === 'string' ? event.code.trim() : '';
    if (code) listener(code);
  });
  return () => subscription.remove();
}
