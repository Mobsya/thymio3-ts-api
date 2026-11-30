import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  OTA_COMMAND_CHARACTERISTIC_UUID,
  OTA_FIRMWARE_CHARACTERISTIC_UUID,
  OTA_SERVICE_UUID,
  THYMIO_FIRMWARE_UPLOAD_PROGRESS_EVENT_ID,
} from '../src/constants';
import { crc16_ccitt } from '../src/utils';
import {
  FakeBluetoothCharacteristic,
  FakeBluetoothServer,
  FakeBluetoothService,
  bytesOf,
  collectDocumentEventDetails,
} from './helpers/fake-bluetooth';

const CMD_FLASH = 0x0001;
const CMD_STOP = 0x0002;
const CMD_ACK = 0x0003;

describe('OTA firmware upload', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it('writes current start, firmware sector, and stop packets through the OTA service', async () => {
    const { uploadFirmware } = await import('../src/ota');
    const progressEvents = collectDocumentEventDetails(THYMIO_FIRMWARE_UPLOAD_PROGRESS_EVENT_ID);
    const commandCharacteristic = new FakeBluetoothCharacteristic({
      onWriteWithResponse: (data, characteristic) => {
        const command = data[0]! | (data[1]! << 8);
        if (command === CMD_FLASH || command === CMD_STOP) {
          characteristic.emitValue(commandAckPacket(command));
        }
      },
    });
    const firmwareCharacteristic = new FakeBluetoothCharacteristic({
      writeWithoutResponse: true,
      onWriteWithoutResponse: (data, characteristic) => {
        if (data.byteLength !== 510) {
          characteristic.emitValue(firmwareAckPacket(0, 0));
        }
      },
    });
    const server = new FakeBluetoothServer(new Map([
      [
        OTA_SERVICE_UUID,
        new FakeBluetoothService(new Map([
          [OTA_COMMAND_CHARACTERISTIC_UUID, commandCharacteristic],
          [OTA_FIRMWARE_CHARACTERISTIC_UUID, firmwareCharacteristic],
        ])),
      ],
    ]));

    await uploadFirmware(server.asBluetoothServer(), new Uint8Array([1, 2, 3, 4, 5]));

    expect(commandCharacteristic.startNotificationsCount).toBe(1);
    expect(firmwareCharacteristic.startNotificationsCount).toBe(1);
    expect(commandCharacteristic.writesWithResponse.map(bytesOf)).toEqual([
      [
        0x01, 0x00,
        0x05, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x00, 0x00,
        0xc7, 0xd8,
      ],
      [
        0x02, 0x00,
        0x00, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x00, 0x00,
        0x43, 0xf0,
      ],
    ]);
    expect(firmwareCharacteristic.writesWithoutResponse[0]!.byteLength).toBe(510);
    expect(bytesOf(firmwareCharacteristic.writesWithoutResponse[1]!)).toEqual([
      0x00, 0x00, 0xff,
      0x01, 0x02, 0x03, 0x04, 0x05,
      0x08, 0x82,
    ]);
    expect(progressEvents.details).toEqual([
      { uploadedPackets: 1, totalPackets: 1, percentage: 100 },
    ]);
    expect(server.connected).toBe(false);
  });

  it('uses write-with-response compat mode when write-without-response is unavailable', async () => {
    const { uploadFirmware } = await import('../src/ota');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const commandCharacteristic = new FakeBluetoothCharacteristic({
      onWriteWithResponse: (data, characteristic) => {
        const command = data[0]! | (data[1]! << 8);
        if (command === CMD_FLASH || command === CMD_STOP) {
          characteristic.emitValue(commandAckPacket(command));
        }
      },
    });
    const firmwareCharacteristic = new FakeBluetoothCharacteristic({
      onWriteWithResponse: (_data, characteristic) => {
        characteristic.emitValue(firmwareAckPacket(0, 0));
      },
    });
    const server = new FakeBluetoothServer(new Map([
      [
        OTA_SERVICE_UUID,
        new FakeBluetoothService(new Map([
          [OTA_COMMAND_CHARACTERISTIC_UUID, commandCharacteristic],
          [OTA_FIRMWARE_CHARACTERISTIC_UUID, firmwareCharacteristic],
        ])),
      ],
    ]));

    await uploadFirmware(server.asBluetoothServer(), new Uint8Array([1, 2, 3]));

    expect(log).toHaveBeenCalledWith('[Thymio 3 API] OTA upload selected a maximum packet size of 500 bytes (write with response)');
    expect(firmwareCharacteristic.writesWithoutResponse).toEqual([]);
    expect(firmwareCharacteristic.writesWithResponse.map(bytesOf)).toEqual([
      [0x00, 0x00, 0xff, 0x01, 0x02, 0x03, 0x31, 0x61],
    ]);
  });

  it.each([118, 119, 4096 + 118, 4096 + 119])('fits the entire CRC in capped writes for %i bytes', async length => {
    vi.useFakeTimers();
    const { uploadFirmware } = await import('../src/ota');
    const image = Uint8Array.from({ length }, (_, i) => i % 251);
    const { server, data } = makeTransferPeer(122);
    const done = uploadFirmware(server.asBluetoothServer(), image, { smallPackets: true });
    await vi.advanceTimersByTimeAsync(1500);
    await done;
    const parts = data.writesWithoutResponse.slice(1);
    expect(Math.max(...data.writeWithoutResponseAttempts.map(p => p.length))).toBeLessThanOrEqual(122);
    const reconstructed = parts.flatMap(p => Array.from(p.subarray(3, p[2] === 255 ? -2 : undefined)));
    expect(new Uint8Array(reconstructed)).toEqual(image);
    for (const p of parts.filter(p => p[2] === 255)) {
      const view = new DataView(p.buffer);
      const start = view.getUint16(0, true) * 4096;
      expect(view.getUint16(p.length - 2, true)).toBe(crc16_ccitt(image.subarray(start, start + 4096)));
    }
  });

  it('fits a 4 KiB sector in 20-byte writes without using the final marker as a sequence number', async () => {
    vi.useFakeTimers();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { uploadFirmware } = await import('../src/ota');
    const { server, data } = makeTransferPeer(20);
    const done = uploadFirmware(server.asBluetoothServer(), new Uint8Array(4096), { smallPackets: true });
    await vi.advanceTimersByTimeAsync(1500);
    await done;
    expect(data.writeWithoutResponseAttempts.slice(0, 3).map(p => p.length)).toEqual([122, 23, 20]);
    expect(log.mock.calls.filter(([message]) => String(message).includes('packet size'))).toEqual([
      ['[Thymio 3 API] OTA retry selected a maximum packet size of 20 bytes (write without response)'],
    ]);
    const parts = data.writesWithoutResponse.slice(1);
    expect(parts.every(p => p.length <= 20)).toBe(true);
    expect(parts.slice(0, -1).every((p, i) => p[2] === i)).toBe(true);
    expect(parts.at(-1)![2]).toBe(255);
    expect(parts.reduce((sum, p) => sum + p.length - 3, -2)).toBe(4096);
  });

  it('waits for the matching STOP ACK before a patched receiver is probed and restarted', async () => {
    vi.useFakeTimers();
    const { uploadFirmware } = await import('../src/ota');
    const { server, command, data } = makeTransferPeer(122);
    const ack = command.onWriteWithResponse!;
    command.onWriteWithResponse = (_bytes, ch) => ch.emitValue(commandAckPacket(CMD_FLASH));
    const done = uploadFirmware(server.asBluetoothServer(), new Uint8Array(118), { smallPackets: true, stopBeforeStart: true });
    await vi.advanceTimersByTimeAsync(1000);
    expect(command.writesWithResponse.map(commandOf)).toEqual([CMD_STOP]);
    expect(data.writeWithoutResponseAttempts).toHaveLength(0);
    command.onWriteWithResponse = ack;
    command.emitValue(commandAckPacket(CMD_STOP));
    await vi.advanceTimersByTimeAsync(1000);
    await done;
    expect(command.writesWithResponse.map(commandOf)).toEqual([CMD_STOP, CMD_FLASH, CMD_STOP]);
    expect(data.writeWithoutResponseAttempts[0]!.length).toBe(122);
  });

  it('rejects stop requests before the OTA command characteristic is connected', async () => {
    const { stopFirmwareUpload } = await import('../src/ota');

    await expect(stopFirmwareUpload()).rejects.toThrow('OTA command characteristic is not connected');
  });

  it('cleans OTA state and sends one stop command when cancelled before the final sector', async () => {
    const { uploadFirmware, stopFirmwareUpload } = await import('../src/ota');
    const commandCharacteristic = new FakeBluetoothCharacteristic({
      onWriteWithResponse: (data, characteristic) => {
        if (commandOf(data) === CMD_FLASH) {
          characteristic.emitValue(commandAckPacket(CMD_FLASH));
        }
      },
    });
    const firmwareCharacteristic = new FakeBluetoothCharacteristic({
      writeWithoutResponse: true,
    });
    const server = new FakeBluetoothServer(new Map([
      [
        OTA_SERVICE_UUID,
        new FakeBluetoothService(new Map([
          [OTA_COMMAND_CHARACTERISTIC_UUID, commandCharacteristic],
          [OTA_FIRMWARE_CHARACTERISTIC_UUID, firmwareCharacteristic],
        ])),
      ],
    ]));

    const upload = uploadFirmware(server.asBluetoothServer(), new Uint8Array(4097));
    await waitForCondition(() => {
      expect(firmwareCharacteristic.writesWithoutResponse.length).toBeGreaterThan(1);
    });

    await stopFirmwareUpload();

    await expect(upload).rejects.toThrow('Firmware upload aborted');
    expect(commandCharacteristic.writesWithResponse.filter((data) => commandOf(data) === CMD_STOP)).toHaveLength(1);
    expect(commandCharacteristic.stopNotificationsCount).toBe(1);
    expect(firmwareCharacteristic.stopNotificationsCount).toBe(1);
    await expect(stopFirmwareUpload()).rejects.toThrow('OTA command characteristic is not connected');
  });

  it('cleans OTA state without sending stop when the robot disconnects mid-upload', async () => {
    const { uploadFirmware, stopFirmwareUpload } = await import('../src/ota');
    let server!: FakeBluetoothServer;
    const commandCharacteristic = new FakeBluetoothCharacteristic({
      onWriteWithResponse: (data, characteristic) => {
        if (commandOf(data) === CMD_FLASH) {
          characteristic.emitValue(commandAckPacket(CMD_FLASH));
        }
      },
    });
    const firmwareCharacteristic = new FakeBluetoothCharacteristic({
      writeWithoutResponse: true,
      onWriteWithoutResponse: (data) => {
        if (data.byteLength !== 510) {
          server.disconnect();
        }
      },
    });
    server = new FakeBluetoothServer(new Map([
      [
        OTA_SERVICE_UUID,
        new FakeBluetoothService(new Map([
          [OTA_COMMAND_CHARACTERISTIC_UUID, commandCharacteristic],
          [OTA_FIRMWARE_CHARACTERISTIC_UUID, firmwareCharacteristic],
        ])),
      ],
    ]));

    await expect(uploadFirmware(server.asBluetoothServer(), new Uint8Array([1, 2, 3]))).rejects.toThrow(
      'Bluetooth GATT server disconnected during OTA upload'
    );
    expect(commandCharacteristic.writesWithResponse.filter((data) => commandOf(data) === CMD_STOP)).toHaveLength(0);
    expect(commandCharacteristic.stopNotificationsCount).toBe(0);
    expect(firmwareCharacteristic.stopNotificationsCount).toBe(0);
    await expect(stopFirmwareUpload()).rejects.toThrow('OTA command characteristic is not connected');
  });
});

function commandOf(data: Uint8Array<ArrayBuffer>): number {
  return data[0]! | (data[1]! << 8);
}

async function waitForCondition(assertion: () => void): Promise<void> {
  const deadline = Date.now() + 1000;
  let lastError: unknown;

  while (Date.now() < deadline) {
    try {
      assertion();
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  assertion();
  throw lastError;
}

function commandAckPacket(acknowledgedCommand: number, response = 0): Uint8Array {
  const packet = new Uint8Array(20);
  packet[0] = CMD_ACK & 0xff;
  packet[1] = (CMD_ACK >> 8) & 0xff;
  packet[2] = acknowledgedCommand & 0xff;
  packet[3] = (acknowledgedCommand >> 8) & 0xff;
  packet[4] = response & 0xff;
  packet[5] = (response >> 8) & 0xff;

  const crc = crc16_ccitt(packet.slice(0, 18));
  packet[18] = crc & 0xff;
  packet[19] = (crc >> 8) & 0xff;

  return packet;
}

function firmwareAckPacket(sector: number, response: number): Uint8Array {
  const packet = new Uint8Array(4);
  const view = new DataView(packet.buffer);
  view.setUint16(0, sector, true);
  view.setUint16(2, response, true);

  return packet;
}

function makeTransferPeer(limit: number) {
  const command = new FakeBluetoothCharacteristic({
    onWriteWithResponse: (bytes, ch) => ch.emitValue(commandAckPacket(commandOf(bytes))),
  });
  const data = new FakeBluetoothCharacteristic({
    writeWithoutResponse: true,
    maxWriteWithoutResponseBytes: limit,
    onWriteWithoutResponse: (bytes, ch) => {
      if (bytes[2] === 255) ch.emitValue(firmwareAckPacket(new DataView(bytes.buffer).getUint16(0, true), 0));
    },
  });
  const server = new FakeBluetoothServer(new Map([[OTA_SERVICE_UUID, new FakeBluetoothService(new Map([
    [OTA_COMMAND_CHARACTERISTIC_UUID, command], [OTA_FIRMWARE_CHARACTERISTIC_UUID, data],
  ]))]]));
  return { server, command, data };
}
