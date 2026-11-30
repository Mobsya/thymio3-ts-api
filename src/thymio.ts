/// <reference types="web-bluetooth" />

import type { ActuatorData } from "./command";
import * as command from './command';
import * as python from './python';
import * as sensorStream from './sensor-stream';
import * as updater from './updater';
import * as audio from './audio';
import * as files from './files';
import * as deviceInfo from './device-info';
import packageJson from '../package.json';
import { delay } from "./utils";
import { MAIN_SERVICE_UUID, OTA_SERVICE_UUID, COMMAND_CHARACTERISTIC_UUID, SENSOR_STREAM_CHARACTERISTIC_UUID, PYTHON_CHARACTERISTIC_UUID, AUDIO_CHARACTERISTIC_UUID, FILE_CHARACTERISTIC_UUID, DEVICE_INFO_CHARACTERISTIC_UUID, STD_OUT_CHARACTERISTIC_UUID, THYMIO_CONNECTED_EVENT_ID, THYMIO_PROMPT_MANUAL_RECONNECTION_EVENT_ID, GATT_CONNECT_TIMEOUT_MS } from "./constants";
import type { FileListing } from "./files";
import type { FirmwareInfo, MemoryInfo } from "./device-info";
import { handleStdOutResponse } from "./std-out";
import { checkFirmwareCompatibility } from "./firmware-compatibility";
import { queueBluetoothCall, queuePriorityBluetoothCall, resetBluetoothQueue, runPriorityBluetoothCall } from "./bluetooth-queue";
import { negotiateMTU } from "./mtu";

let connectionGeneration = 0;
let connectionReady = false;
let firmwareOnConnection: Promise<FirmwareInfo> | undefined;
// During OTA recovery the connection is ready for the updater before it is
// handed back to clients (some clients start another update on connect).
const readyConnections = new EventTarget();
let notificationsNeedReset = false;
const NOTIFICATION_CLEANUP_TIMEOUT_MS = 1000;

let device: BluetoothDevice | undefined;
let server: BluetoothRemoteGATTServer | undefined;
let commandCharacteristic: BluetoothRemoteGATTCharacteristic;
let sensorStreamCharacteristic: BluetoothRemoteGATTCharacteristic;
let pythonCharacteristic: BluetoothRemoteGATTCharacteristic;
let stdOutCharacteristic: BluetoothRemoteGATTCharacteristic;
let audioCharacteristic: BluetoothRemoteGATTCharacteristic;
let fileCharacteristic: BluetoothRemoteGATTCharacteristic;
let deviceInfoCharacteristic: BluetoothRemoteGATTCharacteristic;

function getDeviceRequestOptions(): RequestDeviceOptions {
  // Bluefy requires service filters; name filters with optionalServices failed there.
  if (/Bluefy/i.test(navigator.userAgent ?? '')) {
    return {
      filters: [
        { services: [MAIN_SERVICE_UUID, OTA_SERVICE_UUID] }
      ]
    };
  }

  // Discover by name on Chromium, while authorizing both services for GATT access.
  return {
    filters: [
      { namePrefix: 'THYMIO' },
      { namePrefix: 'T3' }
    ],
    optionalServices: [MAIN_SERVICE_UUID, OTA_SERVICE_UUID]
  };
}

/**
 * Request a bluetooth device and connect to it.
 */
export async function requestAndConnect(): Promise<void> {
  updater.abortFirmwareUpdate(new Error('Firmware update superseded by a new connection'));
  const generation = ++connectionGeneration;
  try {
    if (!navigator.bluetooth) {
      throw new Error("Web Bluetooth not supported");
    }

    device = await navigator.bluetooth.requestDevice(getDeviceRequestOptions());

    // Remove the T3 prefix upon 1.0 release
    if (!device.name?.startsWith('THYMIO') && !device.name?.startsWith('T3')) {
      device = undefined;
      throw new Error('Not a Thymio device');
    }

    // To handle the reconnects
    device.addEventListener('gattserverdisconnected', onDisconnected);

    await connect(generation);
  } catch (error) {
    if (generation !== connectionGeneration) return;
    connectionReady = false;
    console.error(`Could not connect to the Thymio device`, error);
    dispatchConnectedEvent(false);
  }
}

export function isConnected(): boolean {
  if(device && device.gatt) {
    return connectionReady && device.gatt.connected;
  } else {
    return false;
  }
}

export async function disconnect(): Promise<void> {
  updater.abortFirmwareUpdate(new Error('Firmware update cancelled by disconnect'));
  if (device) {
    connectionGeneration++;
    connectionReady = false;
    detachCharacteristicListeners();
    device.removeEventListener('gattserverdisconnected', onDisconnected);
    // Let clients stop polling while the old GATT connection is torn down.
    dispatchConnectedEvent(false);
    if (device.gatt) {
      const gatt = device.gatt;
      await stopNotificationsBeforeDisconnect(gatt);
      gatt.disconnect();
      resetBluetoothQueue();
    }

    console.log("✅ Disconnected from Thymio 3.");
  } else {
    throw new Error('Bluetooth device is undefined');
  }
}

/**
 * Cached characteristic objects may still deliver events after disconnection.
 */
function detachCharacteristicListeners(): void {
  firmwareOnConnection = undefined;
  if (deviceInfoCharacteristic) deviceInfo.cancelDeviceInfoRequests(deviceInfoCharacteristic);
  sensorStreamCharacteristic?.removeEventListener('characteristicvaluechanged', sensorStream.handleStreamResponse);
  pythonCharacteristic?.removeEventListener('characteristicvaluechanged', python.handlePythonResponse);
  stdOutCharacteristic?.removeEventListener('characteristicvaluechanged', handleStdOutResponse);
  audioCharacteristic?.removeEventListener('characteristicvaluechanged', audio.handleAudioResponse);
}

async function stopNotificationsBeforeDisconnect(gatt: BluetoothRemoteGATTServer): Promise<void> {
  if (!gatt.connected) return;
  const characteristics = [sensorStreamCharacteristic, pythonCharacteristic, stdOutCharacteristic,
    audioCharacteristic, fileCharacteristic, deviceInfoCharacteristic];
  let active = true;
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const cleanup = (async () => {
    try {
      // Cancel pending application writes, and stop firmware streaming while the
      // link still exists so the next connection starts without a packet flood.
      await runPriorityBluetoothCall(() => {
        if (active && gatt.connected && sensorStreamCharacteristic) {
          return sensorStreamCharacteristic.writeValueWithResponse(new Uint8Array([0x01, 0x00]));
        }
      });
    } catch (error) {
      console.debug('[Thymio 3 API] Could not stop streaming before disconnect:', error);
    }
    for (const characteristic of characteristics) {
      if (!active || !gatt.connected) return;
      if (!characteristic) continue;
      try {
        await queuePriorityBluetoothCall(() => {
          // A queued cleanup must not touch a later connection after the timeout.
          if (active && gatt.connected) return characteristic.stopNotifications();
        });
      } catch (error) {
        console.debug('[Thymio 3 API] Could not stop notifications before disconnect:', error);
      }
    }
  })();

  try {
    // Explicitly release subscriptions on platforms that retain them across
    // reconnects, without waiting indefinitely behind a stuck GATT operation.
    await Promise.race([
      cleanup,
      new Promise<void>(resolve => { timeoutId = setTimeout(resolve, NOTIFICATION_CLEANUP_TIMEOUT_MS); })
    ]);
  } finally {
    active = false;
    if (timeoutId !== undefined) clearTimeout(timeoutId);
  }
}

/**
 * Connect to the device and to all of the exposed services and characteristics.
 */
async function connect(generation = connectionGeneration) {
  const resetNotifications = notificationsNeedReset;
  const ensureCurrentConnection = () => {
    if (generation !== connectionGeneration) throw new Error('Bluetooth connection was superseded');
  };
  const gattCall = <T>(operation: () => Promise<T>) => queueBluetoothCall(async () => {
    ensureCurrentConnection();
    const result = await operation();
    ensureCurrentConnection();
    return result;
  });
  const startNotifications = async (characteristic: BluetoothRemoteGATTCharacteristic) => {
    // After link loss, Chromium can retain an active native subscription routed
    // to the previous characteristic object. Reacquiring the characteristic and
    // calling startNotifications alone can succeed without replacing that route.
    // Stop through the fresh object first; disconnected objects are invalid.
    if (resetNotifications) await gattCall(() => characteristic.stopNotifications());
    await gattCall(() => characteristic.startNotifications());
  };
  connectionReady = false;
  if (device && device.gatt) {
    detachCharacteristicListeners();
    const gatt = device.gatt;
    server = await gattCall(() => connectGattWithTimeout(gatt));
    const connectedServer = server;
    const mainService = await gattCall(() => connectedServer.getPrimaryService(MAIN_SERVICE_UUID));

    commandCharacteristic = await gattCall(() => mainService.getCharacteristic(COMMAND_CHARACTERISTIC_UUID));

    sensorStreamCharacteristic = await gattCall(() => mainService.getCharacteristic(SENSOR_STREAM_CHARACTERISTIC_UUID));
    // The firmware retains streaming flags across disconnects. Stop it before
    // subscribing so it cannot resume sending truncated packets during setup.
    await sensorStream.stopSensorStreaming(sensorStreamCharacteristic);

    deviceInfoCharacteristic = await gattCall(() => mainService.getCharacteristic(DEVICE_INFO_CHARACTERISTIC_UUID));
    await startNotifications(deviceInfoCharacteristic);
    await negotiateMTU(deviceInfoCharacteristic);

    pythonCharacteristic = await gattCall(() => mainService.getCharacteristic(PYTHON_CHARACTERISTIC_UUID));
    if (!updater.ownsDevice(device)) { // OTA_LEGACY_1_10_4
      pythonCharacteristic.addEventListener('characteristicvaluechanged', python.handlePythonResponse);
    } // OTA_LEGACY_1_10_4
    await startNotifications(pythonCharacteristic);

    stdOutCharacteristic = await gattCall(() => mainService.getCharacteristic(STD_OUT_CHARACTERISTIC_UUID));
    if (!updater.ownsDevice(device)) { // OTA_LEGACY_1_10_4
      stdOutCharacteristic.addEventListener('characteristicvaluechanged', handleStdOutResponse);
    } // OTA_LEGACY_1_10_4
    await startNotifications(stdOutCharacteristic);

    audioCharacteristic = await gattCall(() => mainService.getCharacteristic(AUDIO_CHARACTERISTIC_UUID));
    audioCharacteristic.addEventListener('characteristicvaluechanged', audio.handleAudioResponse);
    await startNotifications(audioCharacteristic);

    fileCharacteristic = await gattCall(() => mainService.getCharacteristic(FILE_CHARACTERISTIC_UUID));
    await startNotifications(fileCharacteristic);

    sensorStreamCharacteristic.addEventListener('characteristicvaluechanged', sensorStream.handleStreamResponse);
    await startNotifications(sensorStreamCharacteristic);

    // A successful native connect/subscribe is insufficient after link loss.
    // Confirm that request/reply traffic reaches the new objects before clients
    // resume polling or streaming. A failed check stays in the reconnect loop.
    // Enqueue this exchange before connected-event handlers can start sensors.
    const firmwareInfo = getConnectionFirmware();
    if (resetNotifications) await firmwareInfo;

    ensureCurrentConnection();
    notificationsNeedReset = false;
    connectionReady = true;
    readyConnections.dispatchEvent(new Event('ready'));
    if (!updater.ownsDevice(device)) dispatchConnectedEvent(true);

    console.log("✅ Connected to Thymio 3 !");

    checkFirmwareCompatibilityInBackground(firmwareInfo);
  } else {
    throw new Error("Bluetooth GATT is not available.")
  }
}

/**
 * Connect to the GATT server, but reject if the browser never resolves the
 * connection promise so initial connection and reconnect attempts can fail
 * gracefully instead of blocking forever.
 */
async function connectGattWithTimeout(gatt: BluetoothRemoteGATTServer): Promise<BluetoothRemoteGATTServer> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;

  // If a previous timed-out connect finished in the browser later, reuse that
  // connected server and let connect() rebuild the service/characteristic state.
  if (gatt.connected) {
    return gatt;
  }

  try {
    // Race the browser connection attempt against a timeout because Web
    // Bluetooth does not provide a way to cancel a stuck gatt.connect() call.
    return await Promise.race([
      gatt.connect(),
      new Promise<never>((_, reject) => {
        timeoutId = setTimeout(() => {
          reject(new Error(`Bluetooth GATT connection timed out after ${GATT_CONNECT_TIMEOUT_MS}ms`));
        }, GATT_CONNECT_TIMEOUT_MS);
      })
    ]);
  } finally {
    // Clear the timer when connect() resolves or rejects first to avoid leaving
    // stale timers around after successful or normally failed connection calls.
    if (timeoutId !== undefined) {
      clearTimeout(timeoutId);
    }
  }
}

function getConnectionFirmware(): Promise<FirmwareInfo> {
  if (!device?.gatt?.connected) return Promise.reject(new Error('Bluetooth GATT server is not connected'));
  if (!firmwareOnConnection) {
    const read = deviceInfo.getFirmwareInfo(deviceInfoCharacteristic);
    firmwareOnConnection = read;
    void read.catch(() => { if (firmwareOnConnection === read) firmwareOnConnection = undefined; });
  }
  return firmwareOnConnection;
}

function checkFirmwareCompatibilityInBackground(read: Promise<FirmwareInfo>): void {
  void read.then(info => checkFirmwareCompatibility(info.esp32_ver)).catch(error => {
    console.warn("[Thymio 3 API] Firmware compatibility check failed:", error);
  });
}

function onDisconnected(event: Event) {
  if (event.currentTarget !== device) return;
  connectionReady = false;
  notificationsNeedReset = true;
  connectionGeneration++;
  resetBluetoothQueue();
  detachCharacteristicListeners();
  dispatchConnectedEvent(false);

  console.log('⚠️ Disconnected. Attempting to reconnect...');

  void retryConnection(connectionGeneration);
}

// The automatic BT re-connection fails for devices that have not been manually connected
// for more than three minutes.
// We can remove this mitigation as soon as https://chromestatus.com/feature/4797798639730688 is implemented
// See also https://stackoverflow.com/questions/60603666/web-bluetooth-bypass-pairing-screen-for-a-known-device-id
async function retryConnection(generation: number) {
  if (!device) {
    throw new Error('Bluetooth device is undefined');
  }

  let attempts = 0;
  const maxAttempts = 5;

  while (attempts < maxAttempts) {
    try {
      // Wait three seconds before each retry to give the Bluetooth stack time
      // to settle after the disconnection event.
      await delay(3000);
      if (generation !== connectionGeneration) return;

      // Always run the full connection setup. A timed-out gatt.connect() call
      // can still complete later in the browser, leaving device.gatt.connected
      // true while services and characteristics still need to be reinitialized.
      await connect(generation);
      return;
    } catch (e) {
      if (generation !== connectionGeneration) return;
      console.warn(`Retry ${attempts + 1} failed:`, e);
    }
    attempts++;
  }

  console.log(`❌ Failed to reconnect after ${attempts} attempts`);

  // Disconnect and prompt for manual reconnection if automatic reconnection fails.
  updater.abortFirmwareUpdate(new Error('Could not reconnect to the firmware update device'));
  await disconnect();
  dispatchManualReconnectionEvent();
}

// GET DEVICE NAME

export function getDeviceName(): string {
  return device?.name || "Unknown device";
}

export function getAPIVersion(): string {
  return packageJson.version;
}

// COMMAND CHARACTERISTIC

/**
 * Set the state of the Thymio 3 actuators.
 * @param {*} actuatorData
 */
export async function setActuatorState(actuatorData: ActuatorData): Promise<void> {
  await command.setActuatorState(commandCharacteristic, actuatorData)
}

// PYTHON CHARACTERISTIC

export async function sendPythonScript(script: string): Promise<void> {
  await python.sendPythonScript(pythonCharacteristic, script);
}

export async function executeLoadedScript(): Promise<void> {
  await python.executeLoadedScript(pythonCharacteristic);
}

export async function stopScriptExecution(): Promise<void> {
  await python.stopScriptExecution(pythonCharacteristic);
}

export async function saveScriptToPartition(scriptId: number): Promise<void> {
	await python.saveScriptToPartition(pythonCharacteristic, scriptId);
}

export async function softResetPythonInterpreter(): Promise<void> {
	await python.softResetPythonInterpreter(pythonCharacteristic);
}

//// SENSOR STREAM CHARACTERISTIC

export async function startMainSensorStreaming(): Promise<void> {
  return await sensorStream.startMainSensorStreaming(sensorStreamCharacteristic);
}

export async function startSecondarySensorStreaming(): Promise<void> {
  return await sensorStream.startSecondarySensorStreaming(sensorStreamCharacteristic);
}

export async function startAllSensorStreaming(): Promise<void> {
  return await sensorStream.startAllSensorStreaming(sensorStreamCharacteristic);
}


/**
 * Stop all sensor streaming.
 */
export async function stopSensorStreaming(): Promise<void> {
  return await sensorStream.stopSensorStreaming(sensorStreamCharacteristic);
}

//// FIRMWARE UPDATE

const firmwareConnection: updater.FirmwareUpdateConnection = {
  get device() { return device; },
  get generation() { return connectionGeneration; },
  readyEvents: readyConnections,
  isConnected,
  prepareForUpload,
  getFirmwareInfo: getConnectionFirmware,
  restoreServices: connect,
  getPythonConnection: () => ({ python: pythonCharacteristic, stdout: stdOutCharacteristic }), // OTA_LEGACY_1_10_4
  announceReady() {
    pythonCharacteristic.addEventListener('characteristicvaluechanged', python.handlePythonResponse); // OTA_LEGACY_1_10_4
    stdOutCharacteristic.addEventListener('characteristicvaluechanged', handleStdOutResponse); // OTA_LEGACY_1_10_4
    dispatchConnectedEvent(true);
  },
};

export async function isNewerFirmwareAvailable(
  options?: updater.FirmwareUpdateOptions
): Promise<boolean> {
  const localVersion = (await getConnectionFirmware()).esp32_ver;
  return await updater.isNewerFirmwareAvailable(localVersion, options);
}

export async function getNewFirmwareVersion(
  options?: updater.FirmwareUpdateOptions
): Promise<string | null> {
  const localVersion = (await deviceInfo.getFirmwareInfo(deviceInfoCharacteristic)).esp32_ver;
  return await updater.getNewFirmwareVersion(localVersion, options);
}

export async function getNewFirmware(
  options?: updater.FirmwareUpdateOptions
): Promise<Uint8Array<ArrayBuffer>> {
  const localVersion = (await getConnectionFirmware()).esp32_ver;
  return await updater.getNewFirmware(localVersion, options);
}

export async function updateFirmware(
  options?: updater.FirmwareUpdateOptions
): Promise<void> {
  return updater.runFirmwareUpdate(firmwareConnection, async signal => {
    const { esp32_ver } = await getConnectionFirmware();
    return updater.getFirmwareUpdate(esp32_ver, options, signal);
  });
}

//// OTA CHARACTERISTIC

export async function uploadFirmware(firmware: Uint8Array<ArrayBuffer>): Promise<void> {
  return updater.runFirmwareUpdate(firmwareConnection, async () => ({ firmware }));
}

export async function stopFirmwareUpload(): Promise<void> {
  return updater.stopFirmwareUpload();
}

//// AUDIO CHARACTERISTIC

/**
 * Upload a custom audio file.
 * @param file The audio file to upload.
 */
export async function uploadAudioFile(file: File): Promise<void> {
  return await audio.uploadAudioFile(audioCharacteristic, file)
}

/**
 * Play the audio file that is currently in memory.
 */
export async function playAudioFile(): Promise<void> {
  return await audio.playAudioFile(audioCharacteristic);
}

/**
 * Stop the audio file that is currently playing.
 */
export async function stopAudioFile(): Promise<void> {
  return await audio.stopAudioFile(audioCharacteristic);
}

/**
 * Start recording audio to memory.
 * @param duration The duration of the recording (maximum 10 seconds).
 */
export async function recordAudio(duration: number): Promise<void> {
  return await audio.recordAudio(audioCharacteristic, duration);
}

/**
 * Play a frequency.
 * @param frequency Frequency in Hz (up to 3kHz)
 * @param duration Duration in tenths of a second, 0 means play forever
 */
export async function playFrequency(
  frequency: number,
  duration: number
): Promise<void> {
  return await audio.playFrequency(audioCharacteristic, frequency, duration);
}

//// FILES CHARACTERISTIC

/**
 * Upload a file to the Thymio. It will be placed in RAM.
 * @param file File to upload
 */
export async function uploadFile(file: File): Promise<void> {
  return await files.uploadFile(fileCharacteristic, file);
}

/**
 * Save the file that is present in the RAM to the storage.
 * @param filename Name of the file new file.
 */
export async function saveFile(filename: string): Promise<void> {
  return await files.saveFile(fileCharacteristic, filename);
}

/**
 * Delete a file from the storage.
 * @param filename Name of the file to delete.
 * @returns
 */
export async function deleteFile(filename: string): Promise<void> {
  return await files.deleteFile(fileCharacteristic, filename);
}

/**
 * List files present in the Thymio storage.
 * @returns A listing of files with their names and sizes.
 */
export async function listFiles(): Promise<FileListing[]> {
  return await files.listFiles(fileCharacteristic);
}

/**
 * Erase all files from the Thymio storage.
 */
export async function eraseAllFiles(): Promise<void> {
  return await files.eraseAllFiles(fileCharacteristic);
}

/**
 * Download a file from the robot.
 * @param filename Name of the file to download.
 * @returns An byte array of the downloaded file.
 */
export async function downloadFile(filename: string): Promise<Uint8Array<ArrayBuffer>> {
  return await files.downloadFile(fileCharacteristic, filename);
}

/**
 * Free the RAM from the uploaded files.
 */
export async function freeMemory(): Promise<void> {
  return await files.freeMemory(fileCharacteristic);
}

//// DEVICE INFO CHARACTERISTIC

/**
 * Get the device firmware info.
 */
export async function getFirmwareInfo(): Promise<FirmwareInfo> {
  return { ...await getConnectionFirmware() };
}

/**
 * Get the device memory info.
 */
export async function getMemoryInfo(): Promise<MemoryInfo> {
  return await deviceInfo.getMemoryInfo(deviceInfoCharacteristic);
}

function dispatchManualReconnectionEvent() {
  const manualReconnEvent = new CustomEvent(THYMIO_PROMPT_MANUAL_RECONNECTION_EVENT_ID);
  document.dispatchEvent(manualReconnEvent);
}
function dispatchConnectedEvent(connected: boolean) {
  const connectedEvent = new CustomEvent(THYMIO_CONNECTED_EVENT_ID, {
    detail: connected
  });
  document.dispatchEvent(connectedEvent);
}

function getConnectedServer(): BluetoothRemoteGATTServer {
  if (!device?.gatt?.connected || !server?.connected) {
    throw new Error("Bluetooth GATT server is not connected");
  }

  return server;
}

async function prepareForUpload(signal: AbortSignal): Promise<BluetoothRemoteGATTServer> {
  const generation = connectionGeneration;
  function checkConnection() {
    signal.throwIfAborted();
    if (generation !== connectionGeneration) throw new Error('Bluetooth connection changed during OTA setup');
  }
  checkConnection();
  try {
    await sensorStream.stopSensorStreaming(sensorStreamCharacteristic);
  } catch (error) {
    console.warn("[Thymio 3 API] Could not stop sensor streaming before OTA:", error);
  }

  const characteristics: Array<{
    label: string,
    characteristic: BluetoothRemoteGATTCharacteristic | undefined,
    handler?: EventListenerOrEventListenerObject
  }> = [
    {
      label: "sensor stream",
      characteristic: sensorStreamCharacteristic,
      handler: sensorStream.handleStreamResponse
    },
    {
      label: "python",
      characteristic: pythonCharacteristic,
      handler: python.handlePythonResponse
    },
    {
      label: "stdout",
      characteristic: stdOutCharacteristic,
      handler: handleStdOutResponse
    },
    {
      label: "audio",
      characteristic: audioCharacteristic,
      handler: audio.handleAudioResponse
    },
    { label: "file", characteristic: fileCharacteristic },
    { label: "device info", characteristic: deviceInfoCharacteristic }
  ];

  for (const { label, characteristic, handler } of characteristics) {
    checkConnection();
    if (!characteristic) continue;

    if (handler) {
      characteristic.removeEventListener('characteristicvaluechanged', handler);
    }

    try {
      await runPriorityBluetoothCall(() => {
        checkConnection();
        return characteristic.stopNotifications();
      });
    } catch (error) {
      console.warn(`[Thymio 3 API] Could not stop ${label} notifications before OTA:`, error);
    }
  }

  checkConnection();
  return getConnectedServer();
}
