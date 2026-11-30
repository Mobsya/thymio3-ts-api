import {
  DEFAULT_MTU,
  OTA_COMMAND_CHARACTERISTIC_UUID,
  OTA_FIRMWARE_CHARACTERISTIC_UUID,
  OTA_SERVICE_UUID,
  THYMIO_FIRMWARE_UPLOAD_PROGRESS_EVENT_ID
} from "./constants";
import { crc16_ccitt, delay, type UploadProgress } from "./utils";

const FIRMWARE_SECTOR_SIZE = 4096;

const CMD_FLASH = 0x0001;
const CMD_STOP = 0x0002;
const CMD_ACK = 0x0003;

const CMD_RESPONSE_OK = 0x0000;
const CMD_RESPONSE_NACK = 0x0001;
const CMD_RESPONSE_SIGNATURE_ERROR = 0x0003;

const FW_RESPONSE_OK = 0x0000;
const FW_RESPONSE_CRC_ERROR = 0x0001;
const FW_RESPONSE_INDEX_ERROR = 0x0002;
const FW_RESPONSE_PAYLOAD_LENGTH_ERROR = 0x0003;
const FW_RESPONSE_CANNOT_START_OTA = 0x0005;

const ACK_TIMEOUT_MS = 15_000;
const MAX_SECTOR_RETRIES = 3;
const SMALL_WRITE_LIMIT = 122;

type FailurePhase = 'probe' | 'transfer' | 'installation';

class OTARejection extends Error {}
class OTATimeout extends Error {}

export class OTAInterrupted extends Error {
  constructor(readonly phase: FailurePhase, cause: unknown, readonly finalSectorAcknowledged: boolean) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

export interface AttemptOptions {
  signal?: AbortSignal;
  smallPackets?: boolean;
  stopBeforeStart?: boolean;
}

/** Bound a native GATT operation, including browsers that never settle a disconnected write. */
export function waitForOTA<T>(work: Promise<T>, signal: AbortSignal, ms?: number, label = "Firmware operation"): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = ms === undefined ? undefined
      : setTimeout(() => finish(() => reject(new OTATimeout(`${label} timed out`))), ms);
    const abort = () => finish(() => reject(signal.reason));
    function finish(action: () => void) {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      action();
    }
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    work.then(value => finish(() => resolve(value)), error => finish(() => reject(error)));
  });
}

let cancelAttempt: (() => Promise<void>) | undefined;

export function cancelActiveAttempt(): Promise<void> | undefined {
  return cancelAttempt?.();
}

export async function stopFirmwareUpload(): Promise<void> {
  if (!cancelAttempt) throw new Error('OTA command characteristic is not connected');
  await cancelAttempt();
}

export async function uploadFirmware(
  server: BluetoothRemoteGATTServer,
  firmware: Uint8Array<ArrayBuffer>,
  options: AttemptOptions = {},
): Promise<void> {
  if (cancelAttempt) throw new Error('Firmware upload already in progress');
  if (!server.connected) throw new Error('Bluetooth GATT server is not connected');
  options.signal?.throwIfAborted();
  const controller = new AbortController();
  const signal = controller.signal;
  const linkError = new Error('Bluetooth GATT server disconnected during OTA upload');
  const abortError = new Error('Firmware upload aborted');
  const disconnected = () => controller.abort(linkError);
  const cancel = () => controller.abort(abortError);
  const device = server.device;
  device?.addEventListener('gattserverdisconnected', disconnected);
  options.signal?.addEventListener('abort', cancel);
  let command: BluetoothRemoteGATTCharacteristic | undefined;
  let data: BluetoothRemoteGATTCharacteristic | undefined;
  let started = false;
  let stopWrite: Promise<void> | undefined;
  let phase: FailurePhase = 'probe';
  let finalSectorAcknowledged = false;
  let writeSize = 0;
  function checkLink() {
    if (!server.connected) disconnected();
    signal.throwIfAborted();
  }
  async function io<T>(work: Promise<T>, label: string): Promise<T> {
    try {
      const value = await waitForOTA(work, signal, ACK_TIMEOUT_MS, label);
      checkLink();
      return value;
    } catch (error) {
      // Invalidate the old native operation before a retry can acquire fresh characteristics.
      if (error instanceof OTATimeout && phase !== 'installation' && server.connected) server.disconnect();
      throw error;
    }
  }
  function stopOnce(): Promise<void> {
    if (!command || !server.connected || !started || phase === 'installation') return Promise.resolve();
    stopWrite ??= waitForOTA(write(command, buildCommand(CMD_STOP)), new AbortController().signal,
      ACK_TIMEOUT_MS, 'OTA STOP write');
    return stopWrite;
  }
  cancelAttempt = async () => { cancel(); await stopOnce(); };

  async function exchange(
    characteristic: BluetoothRemoteGATTCharacteristic,
    statusOf: (value: DataView) => number | undefined,
    send: () => Promise<void>,
    label: string,
  ) {
    checkLink();
    let receive!: () => void;
    const ack = new Promise<number>(resolve => {
      receive = () => {
        const status = characteristic.value && statusOf(characteristic.value);
        if (status !== undefined) resolve(status);
      };
    });
    characteristic.addEventListener('characteristicvaluechanged', receive);
    try {
      await send();
      checkLink();
      return await io(ack, label);
    } finally {
      characteristic.removeEventListener('characteristicvaluechanged', receive);
    }
  }

  async function exchangeCommand(id: number, payload?: number[]) {
    const response = await exchange(command!, value => commandAck(value, id),
      () => io(write(command!, buildCommand(id, payload)), 'OTA command write'), 'Command ACK');
    if (response === CMD_RESPONSE_OK) return;
    if (response === CMD_RESPONSE_SIGNATURE_ERROR) throw new OTARejection('Firmware signature verification failed');
    if (response === CMD_RESPONSE_NACK) throw new OTARejection('Command rejected');
    throw new OTARejection(`Command rejected with response 0x${response.toString(16)}`);
  }

  try {
    const service = await io(server.getPrimaryService(OTA_SERVICE_UUID), 'OTA service discovery');
    data = await io(service.getCharacteristic(OTA_FIRMWARE_CHARACTERISTIC_UUID), 'OTA firmware discovery');
    command = await io(service.getCharacteristic(OTA_COMMAND_CHARACTERISTIC_UUID), 'OTA command discovery');
    for (const characteristic of [data, command]) {
      // Chromium can retain native subscriptions targeting objects from the failed link.
      if (options.smallPackets) await io(characteristic.stopNotifications(), 'OTA notification reset');
      await io(characteristic.startNotifications(), 'OTA subscription');
    }
    if (options.stopBeforeStart) await exchangeCommand(CMD_STOP);

    const withoutResponse = data.properties?.writeWithoutResponse;
    if (withoutResponse) {
      const smallSizes = [SMALL_WRITE_LIMIT, 23, 20];
      const sizes = options.smallPackets ? smallSizes : [510, 247, 185, ...smallSizes];
      for (const size of sizes) {
        writeSize = size;
        try {
          await io(write(data, new Uint8Array(size)), 'OTA size probe');
          break;
        } catch (error) {
          checkLink();
          if (size === 20 || error instanceof OTATimeout) throw error;
        }
      }
    } else {
      writeSize = options.smallPackets ? SMALL_WRITE_LIMIT : DEFAULT_MTU;
    }
    const attemptLabel = options.smallPackets ? 'retry' : 'upload';
    console.log(`[Thymio 3 API] OTA ${attemptLabel} selected a maximum packet size of ${writeSize} bytes (write ${withoutResponse ? 'without' : 'with'} response)`);

    const total = firmware.length;
    started = true;
    await exchangeCommand(CMD_FLASH, [total & 255, (total >>> 8) & 255, (total >>> 16) & 255, total >>> 24]);
    const totalSectors = Math.ceil(total / FIRMWARE_SECTOR_SIZE);
    let lastProgressAt = Date.now();
    for (let index = 0; index < totalSectors; index++) {
      const sector = firmware.subarray(index * FIRMWARE_SECTOR_SIZE, (index + 1) * FIRMWARE_SECTOR_SIZE);
      const packets = buildSectorPackets(sector, index, writeSize);
      for (let attempt = 1; ; attempt++) {
        const response = await exchange(data, value => sectorAck(value, index), async () => {
          for (const [i, packet] of packets.entries()) {
            checkLink();
            const finalPacket = index + 1 === totalSectors && i + 1 === packets.length;
            phase = finalPacket ? 'installation' : 'transfer';
            await io(write(data!, packet), 'OTA firmware write');
            if (i % 8 === 7) await delay(0);
          }
        }, 'Sector ACK');
        // A missing ACK leaves the partial-sector offset unknown. Only an
        // explicit sector rejection permits an in-session retransmission.
        if (response === FW_RESPONSE_OK) break;
        if (response === FW_RESPONSE_PAYLOAD_LENGTH_ERROR && writeSize > SMALL_WRITE_LIMIT) {
          // A length NACK confirms rejection even if this was the last sector.
          phase = 'transfer';
          throw new Error(`OTA payload length rejected for sector ${index}`);
        }
        if (response === FW_RESPONSE_CANNOT_START_OTA || attempt === MAX_SECTOR_RETRIES) {
          throw new OTARejection(`Sector ${index}: ${getFirmwareResponseError(response)}`);
        }
        await delay(200);
      }
      const written = index * FIRMWARE_SECTOR_SIZE + sector.length;
      finalSectorAcknowledged = written === total;
      dispatchProgress({ uploadedPackets: index + 1, totalPackets: totalSectors, percentage: written / total * 100 });
      const now = Date.now();
      const speed = now > lastProgressAt ? sector.length * 1000 / (now - lastProgressAt) : 0;
      console.log(`OTA sector ${index + 1}/${totalSectors} uploaded (${written}/${total} bytes, ${formatKilobytesPerSecond(speed)}, ETA ${formatDuration((total - written) / speed)})`);
      lastProgressAt = now;
    }
    phase = 'installation';
    started = false;
    await exchangeCommand(CMD_STOP);
    await delay(500);
    options.signal?.throwIfAborted();
    if (signal.reason === abortError) throw abortError;
    if (server.connected && !signal.aborted) server.disconnect();
  } catch (error) {
    if (phase === 'installation' && !(error instanceof OTARejection)) {
      throw new OTAInterrupted(phase, options.signal?.reason ?? error, finalSectorAcknowledged);
    }
    if (options.signal?.aborted) throw options.signal.reason;
    if (signal.reason === abortError) throw abortError;
    if (!(error instanceof OTARejection) && writeSize > SMALL_WRITE_LIMIT) {
      throw new OTAInterrupted(phase, error, finalSectorAcknowledged);
    }
    if (started && phase !== 'installation') await stopOnce().catch(() => {});
    throw error;
  } finally {
    options.signal?.removeEventListener('abort', cancel);
    device?.removeEventListener('gattserverdisconnected', disconnected);
    for (const ch of [data, command]) {
      if (server.connected && signal.reason !== linkError && ch) {
        try { await waitForOTA(ch.stopNotifications(), new AbortController().signal, 1000, 'OTA cleanup'); }
        catch { /* The link may be closing. */ }
      }
    }
    cancelAttempt = undefined;
  }
}

function commandAck(value: DataView, id: number): number | undefined {
  if (value.byteLength < 20 || value.getUint16(0, true) !== CMD_ACK || value.getUint16(2, true) !== id) return;
  const bytes = new Uint8Array(value.buffer, value.byteOffset, 18);
  if (crc16_ccitt(bytes) === value.getUint16(18, true)) return value.getUint16(4, true);
}

function sectorAck(value: DataView, index: number): number | undefined {
  if (value.byteLength < 4 || value.getUint16(0, true) !== index) return;
  const status = value.getUint16(2, true);
  if (status === FW_RESPONSE_INDEX_ERROR && value.byteLength >= 6 && value.getUint16(4, true) > index) return FW_RESPONSE_OK;
  return status;
}

export function reportRetryProgress(bytes: number, complete = false): void {
  const totalPackets = Math.ceil(bytes / FIRMWARE_SECTOR_SIZE);
  dispatchProgress({ uploadedPackets: complete ? totalPackets : 0, totalPackets, percentage: complete ? 100 : 0 });
}

function write(ch: BluetoothRemoteGATTCharacteristic, bytes: Uint8Array<ArrayBuffer>): Promise<void> {
  return ch.properties?.writeWithoutResponse ? ch.writeValueWithoutResponse(bytes) : ch.writeValueWithResponse(bytes);
}

function buildCommand(
  command: number,
  payload: number[] = []
): Uint8Array<ArrayBuffer> {
  const packet = new Uint8Array(20);
  packet[0] = command & 0xff;
  packet[1] = (command >> 8) & 0xff;

  for (let i = 0; i < payload.length && i < 16; i++) {
    packet[2 + i] = payload[i]!;
  }

  const crc = crc16_ccitt(packet.slice(0, 18));
  packet[18] = crc & 0xff;
  packet[19] = (crc >> 8) & 0xff;

  return packet;
}

function buildSectorPackets(
  sectorData: Uint8Array<ArrayBuffer>,
  sectorIndex: number,
  writeSize: number
): Uint8Array<ArrayBuffer>[] {
  const packets: Uint8Array<ArrayBuffer>[] = [];
  let sectorSize = 0;
  let sequence = 0;
  let crc = 0;

  const capacity = writeSize - 3;
  while (sectorSize < sectorData.length) {
    const remaining = sectorData.length - sectorSize;
    // Always leave room for both CRC bytes in the final packet.
    const readLength = remaining <= capacity - 2 ? remaining : Math.min(capacity, remaining - 1);
    const chunk = sectorData.slice(sectorSize, sectorSize + readLength);

    sectorSize += readLength;
    crc = crc16_ccitt(chunk, crc);

    const isLastPacket = sectorSize >= sectorData.length || sectorSize >= FIRMWARE_SECTOR_SIZE;
    const packet = new Uint8Array(3 + chunk.length + (isLastPacket ? 2 : 0));

    packet[0] = sectorIndex & 0xff;
    packet[1] = (sectorIndex >> 8) & 0xff;
    packet[2] = isLastPacket ? 0xff : sequence & 0xff;
    packet.set(chunk, 3);

    if (isLastPacket) {
      packet[3 + chunk.length] = crc & 0xff;
      packet[3 + chunk.length + 1] = (crc >> 8) & 0xff;
    }

    packets.push(packet);
    sequence++;
  }

  return packets;
}

function dispatchProgress(
  progress: UploadProgress,
): void {
  const uploadProgressEvent = new CustomEvent(THYMIO_FIRMWARE_UPLOAD_PROGRESS_EVENT_ID, {
    detail: progress
  });
  document.dispatchEvent(uploadProgressEvent);
}

function getFirmwareResponseError(response: number, desiredSector?: number): string {
  switch(response) {
    case FW_RESPONSE_CRC_ERROR:
      return "CRC error";
    case FW_RESPONSE_INDEX_ERROR:
      return `Index error${desiredSector === undefined ? "" : ` (want ${desiredSector})`}`;
    case FW_RESPONSE_PAYLOAD_LENGTH_ERROR:
      return "Payload length error";
    case FW_RESPONSE_CANNOT_START_OTA:
      return "Cannot start OTA";
    default:
      return `0x${response.toString(16)}`;
  }
}

function formatKilobytesPerSecond(bytesPerSecond: number): string {
  return `${(bytesPerSecond / 1024).toFixed(1)} kB/s`;
}

function formatDuration(seconds: number | undefined): string {
  if (seconds === undefined || !Number.isFinite(seconds)) {
    return "unknown";
  }

  const roundedSeconds = Math.max(0, Math.round(seconds));
  const minutes = Math.floor(roundedSeconds / 60);
  const remainingSeconds = roundedSeconds % 60;

  if (minutes === 0) {
    return `${remainingSeconds}s`;
  }

  return `${minutes}m ${remainingSeconds}s`;
}
