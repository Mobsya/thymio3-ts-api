import { executeLoadedScript, sendPythonScript } from './python'; // OTA_LEGACY_1_10_4
import { waitForOTA } from './ota'; // OTA_LEGACY_1_10_4
// OTA_LEGACY_1_10_4
export interface PythonConnection { // OTA_LEGACY_1_10_4
  python: BluetoothRemoteGATTCharacteristic; // OTA_LEGACY_1_10_4
  stdout: BluetoothRemoteGATTCharacteristic; // OTA_LEGACY_1_10_4
} // OTA_LEGACY_1_10_4
// OTA_LEGACY_1_10_4
// The 1.10.4 receiver keeps its partial-sector offset across STOP and BLE // OTA_LEGACY_1_10_4
// reconnects. Only a fresh ESP32 boot proves it is safe to replay sector zero. // OTA_LEGACY_1_10_4
export async function rebootForOTARetry( // OTA_LEGACY_1_10_4
  device: BluetoothDevice, // OTA_LEGACY_1_10_4
  connection: () => PythonConnection, // OTA_LEGACY_1_10_4
  reconnect: () => Promise<void>, // OTA_LEGACY_1_10_4
  signal: AbortSignal, // OTA_LEGACY_1_10_4
): Promise<void> { // OTA_LEGACY_1_10_4
  const before = await readBootClock(connection(), signal); // OTA_LEGACY_1_10_4
  const python = connection().python; // OTA_LEGACY_1_10_4
  await waitForOTA(sendPythonScript(python, 'import umachine\numachine.reset()', signal), signal, 15_000, 'Loading OTA reboot'); // OTA_LEGACY_1_10_4
  signal.throwIfAborted(); // OTA_LEGACY_1_10_4
  let onDrop!: () => void; // OTA_LEGACY_1_10_4
  const dropped = new Promise<void>(resolve => { onDrop = resolve; }); // OTA_LEGACY_1_10_4
  device.addEventListener('gattserverdisconnected', onDrop); // OTA_LEGACY_1_10_4
  const requestedAt = performance.now(); // OTA_LEGACY_1_10_4
  try { // OTA_LEGACY_1_10_4
    // The reboot can interrupt the EXEC write itself. A rejected write alone // OTA_LEGACY_1_10_4
    // does not confirm anything; always require the disconnect and boot check. // OTA_LEGACY_1_10_4
    const execution = executeLoadedScript(python, signal).catch(error => { // OTA_LEGACY_1_10_4
      if (device.gatt?.connected) throw error; // OTA_LEGACY_1_10_4
    }); // OTA_LEGACY_1_10_4
    await waitForOTA(Promise.race([dropped, execution.then(() => dropped)]), signal, 15_000, 'ESP32 reboot'); // OTA_LEGACY_1_10_4
  } finally { // OTA_LEGACY_1_10_4
    device.removeEventListener('gattserverdisconnected', onDrop); // OTA_LEGACY_1_10_4
  } // OTA_LEGACY_1_10_4
  await reconnect(); // OTA_LEGACY_1_10_4
  const after = await readBootClock(connection(), signal); // OTA_LEGACY_1_10_4
  // ticks_ms wraps on this port. Compare its modular advance to the interval // OTA_LEGACY_1_10_4
  // between the two actual samples (bounded by the host's send/receive times). // OTA_LEGACY_1_10_4
  const advance = (after.ticks - before.ticks + before.period) % before.period; // OTA_LEGACY_1_10_4
  const tolerance = 100; // OTA_LEGACY_1_10_4
  const sameBoot = advance >= after.start - before.end - tolerance && advance <= after.end - before.start + tolerance; // OTA_LEGACY_1_10_4
  if (before.period !== after.period || after.end - before.start >= before.period || sameBoot || // OTA_LEGACY_1_10_4
      after.ticks > after.end - requestedAt + tolerance) { // OTA_LEGACY_1_10_4
    throw new Error('Could not confirm a fresh ESP32 boot before retrying the firmware upload'); // OTA_LEGACY_1_10_4
  } // OTA_LEGACY_1_10_4
} // OTA_LEGACY_1_10_4
// OTA_LEGACY_1_10_4
async function readBootClock({ python, stdout }: PythonConnection, signal: AbortSignal) { // OTA_LEGACY_1_10_4
  signal.throwIfAborted(); // OTA_LEGACY_1_10_4
  const marker = `OTA${crypto.randomUUID().replaceAll('-', '')}:`; // OTA_LEGACY_1_10_4
  const script = `import utime as t\nprint('${marker}%d,%d' % (t.ticks_ms(), t.ticks_add(0, -1)))`; // OTA_LEGACY_1_10_4
  await waitForOTA(sendPythonScript(python, script, signal), signal, 15_000, 'Loading OTA boot check'); // OTA_LEGACY_1_10_4
  signal.throwIfAborted(); // OTA_LEGACY_1_10_4
  let output = ''; // OTA_LEGACY_1_10_4
  let onOutput!: () => void; // OTA_LEGACY_1_10_4
  let onResult!: () => void; // OTA_LEGACY_1_10_4
  const sample = new Promise<{ ticks: number; period: number }>(resolve => { // OTA_LEGACY_1_10_4
    onOutput = () => { // OTA_LEGACY_1_10_4
      if (!stdout.value) return; // OTA_LEGACY_1_10_4
      output = (output + new TextDecoder().decode(stdout.value)).slice(-512); // OTA_LEGACY_1_10_4
      const match = output.match(new RegExp(`${marker}(\\d+),(\\d+)[\\r\\n]`)); // OTA_LEGACY_1_10_4
      if (!match) return; // OTA_LEGACY_1_10_4
      const ticks = Number(match[1]); // OTA_LEGACY_1_10_4
      const period = Number(match[2]) + 1; // OTA_LEGACY_1_10_4
      if (Number.isSafeInteger(ticks) && Number.isSafeInteger(period) && ticks < period) resolve({ ticks, period }); // OTA_LEGACY_1_10_4
    }; // OTA_LEGACY_1_10_4
  }); // OTA_LEGACY_1_10_4
  const finished = new Promise<void>((resolve, reject) => { // OTA_LEGACY_1_10_4
    onResult = () => { // OTA_LEGACY_1_10_4
      const value = python.value; // OTA_LEGACY_1_10_4
      if (!value || value.byteLength < 2 || value.getUint8(0) !== 2) return; // OTA_LEGACY_1_10_4
      if (value.getUint8(1) === 0) resolve(); // OTA_LEGACY_1_10_4
      else reject(new Error('Robot could not execute the OTA boot check')); // OTA_LEGACY_1_10_4
    }; // OTA_LEGACY_1_10_4
  }); // OTA_LEGACY_1_10_4
  stdout.addEventListener('characteristicvaluechanged', onOutput); // OTA_LEGACY_1_10_4
  python.addEventListener('characteristicvaluechanged', onResult); // OTA_LEGACY_1_10_4
  const start = performance.now(); // OTA_LEGACY_1_10_4
  try { // OTA_LEGACY_1_10_4
    const [clock] = await waitForOTA(Promise.all([sample, finished, executeLoadedScript(python, signal)]), // OTA_LEGACY_1_10_4
      signal, 15_000, 'Reading ESP32 boot clock'); // OTA_LEGACY_1_10_4
    return { ...clock, start, end: performance.now() }; // OTA_LEGACY_1_10_4
  } finally { // OTA_LEGACY_1_10_4
    stdout.removeEventListener('characteristicvaluechanged', onOutput); // OTA_LEGACY_1_10_4
    python.removeEventListener('characteristicvaluechanged', onResult); // OTA_LEGACY_1_10_4
  } // OTA_LEGACY_1_10_4
} // OTA_LEGACY_1_10_4
