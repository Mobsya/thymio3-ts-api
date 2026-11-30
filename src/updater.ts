import { compareVersions } from "./firmware-compatibility";
import type { FirmwareInfo } from './device-info';
import * as ota from './ota';
import { rebootForOTARetry, type PythonConnection } from './ota-recovery'; // OTA_LEGACY_1_10_4

const FIRMWARE_RELEASES_URL = "https://mobsya.github.io/thymio3-firmware-esp32/releases.json";
const DOWNLOAD_OPTIONS: RequestInit = {
  credentials: "omit",
  cache: "no-cache",
};

export interface FirmwareUpdateOptions {
  expectedVersion?: string;
  includePrereleases?: boolean;
}

interface FirmwareVersion {
  version: string;
  releaseDate: string;
  description: string;
  downloadUrl: string;
}

interface FirmwareAsset {
  name: string;
  url: string;
  size: number;
  sha256: string;
  role: string | null;
}

interface FirmwareRelease {
  tag: string;
  name: string;
  prerelease: boolean;
  published_at: string;
  assets: FirmwareAsset[];
}

interface FirmwareCatalog {
  schema_version: 1;
  latest_stable: string | null;
  releases: FirmwareRelease[];
}

export interface FirmwareUpdateConnection {
  readonly device: BluetoothDevice | undefined;
  readonly generation: number;
  readonly readyEvents: EventTarget;
  isConnected(): boolean;
  prepareForUpload(signal: AbortSignal): Promise<BluetoothRemoteGATTServer>;
  getFirmwareInfo(): Promise<FirmwareInfo>;
  restoreServices(): Promise<void>;
  announceReady(): void;
  getPythonConnection(): PythonConnection; // OTA_LEGACY_1_10_4
}

let currentUpdate: AbortController | undefined;
let updateDevice: BluetoothDevice | undefined;

export async function fetchFirmwareVersions(
  options: FirmwareUpdateOptions = {}
): Promise<FirmwareVersion[]> {
  const catalog = await fetchFirmwareCatalog();

  return catalog.releases
    .filter((release) => options.includePrereleases || !release.prerelease)
    .filter((release) => release.assets.some((asset) => asset.role === 'app'))
    .map(toFirmwareVersion);
}

async function fetchFirmwareCatalog(signal?: AbortSignal): Promise<FirmwareCatalog> {
  try {
    const response = await fetch(FIRMWARE_RELEASES_URL, signal ? { ...DOWNLOAD_OPTIONS, signal } : DOWNLOAD_OPTIONS);

    if (!response.ok) {
      throw new Error('Failed to fetch firmware releases');
    }

    return parseFirmwareCatalog(await response.json());
  } catch (error) {
    console.error('Error fetching firmware releases:', error);
    throw error;
  }
}

export async function isNewerFirmwareAvailable(
  localVersion: string,
  options: FirmwareUpdateOptions = {}
): Promise<boolean> {
  return (await getNewFirmwareVersion(localVersion, options)) !== null;
}

export async function getNewFirmwareVersion(
  localVersion: string,
  options: FirmwareUpdateOptions = {}
): Promise<string | null> {
  const { version } = await getLatestRelease(options);
  return isNewerVersion(version, localVersion) ? version : null;
}

export async function getNewFirmware(
  localVersion: string,
  options: FirmwareUpdateOptions = {}
): Promise<Uint8Array<ArrayBuffer>> {
  return (await getFirmwareUpdate(localVersion, options)).firmware;
}

export async function getFirmwareUpdate(
  localVersion: string,
  options: FirmwareUpdateOptions = {},
  signal?: AbortSignal,
): Promise<{ firmware: Uint8Array<ArrayBuffer>; version: string }> {
  const latestRelease = await getLatestRelease(options, signal);

  if (options.expectedVersion !== undefined && options.expectedVersion !== latestRelease.version) {
    throw new Error('The available firmware version changed. Check for updates again.');
  }

  if (isNewerVersion(latestRelease.version, localVersion)) {
    return { firmware: await downloadFirmware(latestRelease.asset, signal), version: latestRelease.version };
  } else {
    throw new Error(
      `The local version ${localVersion} is the same or newer than the latest firmware version ${latestRelease.version}`
    );
  }
}

export async function updateFirmware(
  localVersion: string,
  server: BluetoothRemoteGATTServer,
  options: FirmwareUpdateOptions = {}
): Promise<void> {
  const newFirmware = await getNewFirmware(localVersion, options);
  return await ota.uploadFirmware(server, newFirmware);
}

export function ownsDevice(device: BluetoothDevice): boolean {
  return updateDevice === device;
}

export function abortFirmwareUpdate(reason: Error): void {
  currentUpdate?.abort(reason);
}

// OTA_LEGACY_1_10_4: Remove all lines with this marker and the resulting empty
// OTA_LEGACY_1_10_4: ota-recovery.ts once every supported receiver clears partial
// OTA_LEGACY_1_10_4: sectors, discards queued data and aborts flash before its STOP ACK.
export async function runFirmwareUpdate(
  connection: FirmwareUpdateConnection,
  load: (signal: AbortSignal) => Promise<{ firmware: Uint8Array<ArrayBuffer>; version?: string }>,
): Promise<void> {
  if (currentUpdate) throw new Error('Firmware update already in progress');
  const robot = connection.device;
  if (!robot || !connection.isConnected()) throw new Error('Bluetooth GATT server is not connected');
  const controller = new AbortController();
  const signal = controller.signal;
  currentUpdate = controller;
  const initialGeneration = connection.generation;
  let pausedGeneration: number | undefined;
  let installationPending = false;

  async function ready(afterGeneration?: number) {
    signal.throwIfAborted();
    if (connection.device !== robot) throw new Error('Firmware update device changed');
    let onReady!: () => void;
    const connected = new Promise<void>(resolve => {
      onReady = () => {
        const fresh = afterGeneration === undefined || afterGeneration !== connection.generation;
        if (fresh && connection.isConnected() && connection.device === robot) resolve();
      };
      connection.readyEvents.addEventListener('ready', onReady);
      onReady();
    });
    try { await ota.waitForOTA(connected, signal, 90_000, 'Reconnecting to the firmware update device'); }
    finally { connection.readyEvents.removeEventListener('ready', onReady); }
  }

  async function attempt(firmware: Uint8Array<ArrayBuffer>, options: ota.AttemptOptions) {
    signal.throwIfAborted();
    pausedGeneration = connection.generation;
    const server = await ota.waitForOTA(connection.prepareForUpload(signal), signal, 15_000, 'Preparing Bluetooth services for OTA');
    signal.throwIfAborted();
    if (pausedGeneration !== connection.generation) throw new Error('Bluetooth connection changed during OTA setup');
    await ota.uploadFirmware(server, firmware, { ...options, signal });
  }

  try {
    const { firmware, version } = await ota.waitForOTA(load(signal), signal);
    signal.throwIfAborted();
    if (initialGeneration !== connection.generation) throw new Error('Bluetooth connection changed before firmware upload');
    updateDevice = robot;
    let generation = initialGeneration;
    let stopBeforeStart = false;
    for (const smallPackets of [false, true]) {
      try {
        await attempt(firmware, { smallPackets, stopBeforeStart });
        return;
      } catch (error) {
        installationPending = error instanceof ota.OTAInterrupted && error.phase === 'installation';
        signal.throwIfAborted();
        if (!(error instanceof ota.OTAInterrupted)) throw error;
        if (installationPending) {
          if (!version) throw new Error('Firmware installation outcome unknown; check the installed version', { cause: error });
          // The robot may still be committing flash. Wait for its own reboot.
          await ready(generation);
          const installed = (await connection.getFirmwareInfo()).esp32_ver;
          if (installed.replace(/^v/i, '') !== version.replace(/^v/i, '')) {
            throw new Error(`Could not confirm installation of firmware ${version}`, { cause: error });
          }
          signal.throwIfAborted();
          if (!error.finalSectorAcknowledged) ota.reportRetryProgress(firmware.length, true);
          return;
        }
        if (smallPackets) throw error;
        console.warn('OTA transfer interrupted; restarting with writes of at most 122 bytes', error);
        const renew =
          error.phase === 'transfer' || // OTA_LEGACY_1_10_4: restore Python and stdout for the reboot.
          error.phase === 'probe';
        if (renew && generation === connection.generation && robot.gatt?.connected) robot.gatt.disconnect();
        await ready(renew ? generation : undefined);
        stopBeforeStart = error.phase === 'transfer';
        if (stopBeforeStart) { // OTA_LEGACY_1_10_4
          await rebootForOTARetry(robot, connection.getPythonConnection, ready, signal); // OTA_LEGACY_1_10_4
          stopBeforeStart = false; // OTA_LEGACY_1_10_4: the reboot cleared the receiver.
        } // OTA_LEGACY_1_10_4
        generation = connection.generation;
        ota.reportRetryProgress(firmware.length);
      }
    }
  } finally {
    controller.abort(new Error('Firmware update finished'));
    currentUpdate = undefined;
    const ownedLink = updateDevice === robot;
    updateDevice = undefined;
    if (ownedLink && connection.device === robot && connection.isConnected()) {
      if (pausedGeneration === connection.generation) {
        // An unsuccessful attempt can leave main-service notifications stopped.
        // Release through the normal reconnect/setup path before resuming clients.
        if (installationPending) {
          // Restore subscriptions on the current link without disconnecting a robot
          // that could still be finishing installation. Link loss starts normal reconnect.
          void connection.restoreServices().catch(error => console.warn('Restoring Bluetooth after OTA:', error));
        } else {
          robot.gatt?.disconnect();
        }
      } else if (connection.generation !== initialGeneration) {
        connection.announceReady();
      }
    }
  }
}

export async function stopFirmwareUpload(): Promise<void> {
  if (!currentUpdate) throw new Error('OTA command characteristic is not connected');
  currentUpdate.abort(new Error('Firmware upload aborted'));
  await ota.cancelActiveAttempt();
}

async function downloadFirmware(asset: FirmwareAsset, signal?: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
  const response = await fetch(asset.url, signal ? { ...DOWNLOAD_OPTIONS, signal } : DOWNLOAD_OPTIONS);

  if (!response.ok) throw new Error("Firmware download failed");

  const arrayBuf = await response.arrayBuffer();
  if (arrayBuf.byteLength !== asset.size) {
    throw new Error('Firmware size mismatch');
  }

  if (typeof globalThis.crypto?.subtle?.digest !== 'function') {
    throw new Error('Web Crypto is required to verify firmware');
  }

  const firmware = new Uint8Array(arrayBuf);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', firmware);
  const checksum = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, '0')
  ).join('');
  if (checksum !== asset.sha256) {
    throw new Error('Firmware checksum mismatch');
  }

  return firmware;
}

async function getLatestRelease(options: FirmwareUpdateOptions, signal?: AbortSignal) {
  const catalog = await fetchFirmwareCatalog(signal);

  if (catalog.releases.length === 0) {
    throw new Error('No firmware releases found');
  }

  let release: FirmwareRelease;
  if (options.includePrereleases) {
    release = catalog.releases.reduce((prev, current) =>
      compareVersions(prev.tag, current.tag) > 0 ? prev : current
    );
  } else {
    if (catalog.latest_stable === null) {
      throw new Error('No stable firmware release found');
    }
    const stableRelease = catalog.releases.find((entry) => entry.tag === catalog.latest_stable);
    if (!stableRelease || stableRelease.prerelease) {
      throw new Error(`Invalid latest stable firmware release: ${catalog.latest_stable}`);
    }
    release = stableRelease;
  }

  // Select the release before checking its assets: never silently fall back
  // to an older version if the selected release cannot be used for OTA.
  return { version: release.tag, asset: selectFirmwareAsset(release) };
}

function isNewerVersion(remoteVersion: string, localVersion: string): boolean {
  return compareVersions(remoteVersion, localVersion) > 0;
}

function toFirmwareVersion(release: FirmwareRelease): FirmwareVersion {
  const firmwareAsset = selectFirmwareAsset(release);

  return {
    version: release.tag,
    releaseDate: release.published_at,
    description: release.name || release.tag,
    downloadUrl: firmwareAsset.url,
  };
}

function selectFirmwareAsset(release: FirmwareRelease): FirmwareAsset {
  const firmwareAssets = release.assets.filter((asset) => asset.role === 'app');

  if (firmwareAssets.length === 0) {
    throw new Error(`No application firmware asset found for release ${release.tag}`);
  }

  if (firmwareAssets.length === 1) {
    return firmwareAssets[0];
  }

  throw new Error(`Multiple application firmware assets found for release ${release.tag}`);
}

function parseFirmwareCatalog(value: unknown): FirmwareCatalog {
  if (!isRecord(value)) {
    throw new Error('Invalid firmware catalog');
  }
  if (value.schema_version !== 1) {
    throw new Error('Unsupported firmware catalog schema version');
  }
  if ((value.latest_stable !== null && !isNonEmptyString(value.latest_stable))
    || !Array.isArray(value.releases)) {
    throw new Error('Invalid firmware catalog');
  }

  const tags = new Set<string>();
  const releases = value.releases.map((entry: unknown): FirmwareRelease => {
    if (!isRecord(entry) || !isNonEmptyString(entry.tag)
      || typeof entry.name !== 'string' || typeof entry.prerelease !== 'boolean'
      || !isNonEmptyString(entry.published_at) || !Number.isFinite(Date.parse(entry.published_at))
      || !Array.isArray(entry.assets)) {
      throw new Error('Invalid firmware catalog release');
    }
    if (tags.has(entry.tag)) {
      throw new Error(`Duplicate firmware release tag: ${entry.tag}`);
    }
    tags.add(entry.tag);

    const assets = entry.assets.map((asset: unknown): FirmwareAsset => {
      if (!isRecord(asset) || !isNonEmptyString(asset.name)
        || !isHttpsUrl(asset.url)
        || typeof asset.size !== 'number' || !Number.isSafeInteger(asset.size) || asset.size < 0
        || typeof asset.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(asset.sha256)
        || (asset.role !== null && !isNonEmptyString(asset.role))) {
        throw new Error(`Invalid firmware catalog asset for release ${entry.tag}`);
      }
      return {
        name: asset.name, url: asset.url, size: asset.size,
        sha256: asset.sha256, role: asset.role,
      };
    });
    return {
      tag: entry.tag, name: entry.name, prerelease: entry.prerelease,
      published_at: entry.published_at, assets,
    };
  });

  return { schema_version: 1, latest_stable: value.latest_stable, releases };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isHttpsUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}
