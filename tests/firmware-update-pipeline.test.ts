import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AUDIO_CHARACTERISTIC_UUID,
  COMMAND_CHARACTERISTIC_UUID,
  DEVICE_INFO_CHARACTERISTIC_UUID,
  FILE_CHARACTERISTIC_UUID,
  MAIN_SERVICE_UUID,
  OTA_COMMAND_CHARACTERISTIC_UUID,
  OTA_FIRMWARE_CHARACTERISTIC_UUID,
  OTA_SERVICE_UUID,
  PYTHON_CHARACTERISTIC_UUID,
  SENSOR_STREAM_CHARACTERISTIC_UUID,
  STD_OUT_CHARACTERISTIC_UUID,
  THYMIO_FIRMWARE_UPLOAD_PROGRESS_EVENT_ID,
} from '../src/constants';
import { crc16_ccitt } from '../src/utils';
import publishedCatalog from './fixtures/firmware-catalog.json';
import {
  FakeBluetoothCharacteristic,
  FakeBluetoothDevice,
  FakeBluetoothServer,
  FakeBluetoothService,
  collectDocumentEventDetails,
} from './helpers/fake-bluetooth';

const { webcrypto } = await vi.importActual<{ webcrypto: Crypto }>('node:crypto');
const releasesUrl = 'https://mobsya.github.io/thymio3-firmware-esp32/releases.json';
const appUrl = 'https://mobsya.github.io/thymio3-firmware-esp32/releases/403664792/ESP32-2026-10-05-872e8c2-1.10.2.bin';

function catalogForFirmware(firmware: Uint8Array, sha256: string) {
  const catalog = structuredClone(publishedCatalog);
  const app = catalog.releases[0]!.assets.find((asset) => asset.role === 'app')!;
  app.size = firmware.byteLength;
  app.sha256 = sha256;
  return catalog;
}

describe('public firmware update pipeline', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubGlobal('crypto', webcrypto);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('checks the device version, downloads the app, and transfers multiple OTA sectors', async () => {
    const { thymio, server, otaCommand, otaFirmware } = await connectRobot();
    const firmware = Uint8Array.from({ length: 4113 }, (_, index) => index % 256);
    const catalog = catalogForFirmware(firmware, '03d6129c2c88ba113a590e13960e43acf44282b8745351fd85b1e5e20a23fabf');
    const fetchMock = vi.fn(async (url: string) => {
      if (url === releasesUrl) return { ok: true, json: async () => catalog };
      expect(url).toBe(appUrl);
      return { ok: true, arrayBuffer: async () => firmware.buffer };
    });
    vi.stubGlobal('fetch', fetchMock);
    const progress = collectDocumentEventDetails<{ percentage: number }>(THYMIO_FIRMWARE_UPLOAD_PROGRESS_EVENT_ID);

    try {
      await expect(thymio.isNewerFirmwareAvailable()).resolves.toBe(true);
      const version = await thymio.getNewFirmwareVersion();
      expect(version).toBe('v1.10.2');
      await thymio.updateFirmware({ expectedVersion: version! });

      expect(fetchMock).toHaveBeenCalledWith(appUrl, expect.objectContaining({ credentials: 'omit', cache: 'no-cache' }));
      const commands = otaCommand.writesWithResponse.map((bytes) => new DataView(bytes.buffer));
      expect(commands.map((view) => view.getUint16(0, true))).toEqual([1, 2]);
      expect(commands[0]!.getUint32(2, true)).toBe(firmware.length);

      // The first write probes the MTU; the rest contain the actual image.
      const packets = otaFirmware.writesWithoutResponse.slice(1);
      const reconstructed: number[] = [];
      for (const sectorIndex of [0, 1]) {
        const sectorPackets = packets.filter((bytes) => new DataView(bytes.buffer).getUint16(0, true) === sectorIndex);
        const sector = sectorPackets.flatMap((bytes) =>
          Array.from(bytes.slice(3, bytes[2] === 0xff ? -2 : undefined))
        );
        const lastPacket = sectorPackets.at(-1)!;
        expect(lastPacket[2]).toBe(0xff);
        expect(new DataView(lastPacket.buffer).getUint16(lastPacket.length - 2, true)).toBe(crc16_ccitt(new Uint8Array(sector)));
        reconstructed.push(...sector);
      }
      expect(new Uint8Array(reconstructed)).toEqual(firmware);
      expect(progress.details.map((event) => event.percentage)).toEqual([
        4096 / firmware.length * 100,
        100,
      ]);
      expect(server.connected).toBe(false);
    } finally {
      progress.stop();
    }
  });

  it('requires a fresh check when the selected release changes before installation', async () => {
    const { thymio, otaCommand } = await connectRobot();
    const catalog = structuredClone(publishedCatalog);
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => catalog }));
    vi.stubGlobal('fetch', fetchMock);
    const version = await thymio.getNewFirmwareVersion();
    expect(version).toBe('v1.10.2');
    catalog.latest_stable = catalog.releases[0]!.tag = 'v1.10.3';
    await expect(thymio.updateFirmware({ expectedVersion: version! })).rejects.toThrow('Check for updates again');
    const catalogOptions = { credentials: 'omit', cache: 'no-cache' };
    expect(fetchMock.mock.calls).toEqual([
      [releasesUrl, catalogOptions],
      [releasesUrl, { ...catalogOptions, signal: expect.any(AbortSignal) }],
    ]);
    expect(otaCommand.writesWithResponse).toEqual([]);
    await thymio.disconnect();
  });

  it.each([
    ['probe', 'manual'], ['partial sector', 'manual'], ['partial sector', 'catalog'],
    ['hung write', 'manual'], ['missing sector ACK', 'manual'],
  ] as const)(
    'recovers from a %s failure in a %s update and retransmits the identical image', async (failure, source) => {
      vi.useFakeTimers();
      const robot = await connectRobot();
      const size = source === 'catalog' ? 1_212_336 : 4096 + 119;
      const firmware = Uint8Array.from({ length: size }, (_, i) => i % 251);
      const { server, device, otaCommand, otaFirmware, thymio } = robot;
      const drop = simulateLinkLoss(server, device);
      const clock = simulateESP32(robot, drop); // OTA_LEGACY_1_10_4
      let starts = 0;
      let partial = false;
      const rebuilt: number[] = [];
      const retryWrites: number[] = [];
      const command = otaCommand.onWriteWithResponse!;
      otaCommand.onWriteWithResponse = (bytes, characteristic) => {
        if (bytes[0] === 1) starts++;
        if (bytes[0] === 2) {
          expect(partial).toBe(false); // OTA_LEGACY_1_10_4: only reboot may clear a partial legacy sector.
          partial = false; // A patched receiver clears the sector before acknowledging STOP.
        }
        return command(bytes, characteristic);
      };
      let failed = false;
      otaFirmware.onWriteWithoutResponse = (bytes, characteristic) => {
        if (!failed && failure === 'probe') {
          expect(bytes.length).toBe(510);
          failed = true;
          drop();
          return;
        }
        if (!failed && starts === 0) return; // normal 510-byte probe
        if (!failed && (failure !== 'missing sector ACK' || bytes[2] === 255)) {
          failed = true;
          partial = true;
          if (failure === 'hung write') return new Promise<void>(() => {});
          if (failure !== 'missing sector ACK') drop();
          return;
        }
        if (!failed) return;
        if (clock.rebooted()) partial = false; // OTA_LEGACY_1_10_4
        expect(partial).toBe(false);
        retryWrites.push(bytes.length);
        if (retryWrites.length === 1) return; // capped probe
        const view = new DataView(bytes.buffer);
        const index = view.getUint16(0, true);
        expect(index).toBe(Math.floor(rebuilt.length / 4096));
        const last = bytes[2] === 255;
        rebuilt.push(...bytes.subarray(3, last ? -2 : undefined));
        if (last) {
          expect(view.getUint16(bytes.length - 2, true)).toBe(crc16_ccitt(firmware.subarray(index * 4096, (index + 1) * 4096)));
          characteristic.emitValue([index & 0xff, index >>> 8, 0, 0]);
        }
      };
      const progress = collectDocumentEventDetails<{ percentage: number }>(THYMIO_FIRMWARE_UPLOAD_PROGRESS_EVENT_ID);
      if (source === 'catalog') {
        const digest = new Uint8Array(await webcrypto.subtle.digest('SHA-256', firmware));
        const hash = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
        const catalog = catalogForFirmware(firmware, hash);
        vi.stubGlobal('fetch', vi.fn(async (url: string) => url === releasesUrl
          ? { ok: true, json: async () => catalog } : { ok: true, arrayBuffer: async () => firmware.buffer }));
      }
      const transfer = source === 'catalog' ? thymio.updateFirmware() : thymio.uploadFirmware(firmware);
      const check = expect(transfer).resolves.toBeUndefined();
      if (source === 'catalog') await vi.waitFor(() => expect(failed).toBe(true));
      await vi.advanceTimersByTimeAsync(30_000);
      await check;
      if (source === 'catalog') expect(fetch).toHaveBeenCalledTimes(2);
      expect(clock.count()).toBe(failure === 'probe' ? 0 : 1); // OTA_LEGACY_1_10_4
      expect(starts).toBe(failure === 'probe' ? 1 : 2);
      expect(retryWrites[0]).toBe(122);
      expect(Math.max(...retryWrites)).toBe(122);
      expect(rebuilt).toHaveLength(firmware.length);
      expect(rebuilt.every((byte, index) => byte === firmware[index])).toBe(true);
      expect(progress.details).toHaveLength(1 + Math.ceil(size / 4096));
      expect(progress.details[0]!.percentage).toBe(0);
      expect(progress.details[1]!.percentage).toBe(4096 / size * 100);
      expect(progress.details.at(-1)!.percentage).toBe(100);
      expect(navigator.bluetooth.requestDevice).toHaveBeenCalledTimes(1);
      expect(robot.mainCharacteristics.get(PYTHON_CHARACTERISTIC_UUID)!.writesWithResponse.every(bytes => bytes[0] !== 4)).toBe(true); // OTA_LEGACY_1_10_4
      progress.stop();
    });

  it('reads the firmware version before connected listeners enable streaming and reuses it for update checks', async () => {
    const thymio = await import('../src/thymio');
    let streaming = Promise.resolve();
    const startSensors = (e: Event) => {
      if ((e as CustomEvent).detail) streaming = thymio.startAllSensorStreaming();
    };
    document.addEventListener('thymio-connected', startSensors);
    try {
      const { mainCharacteristics } = await connectRobot();
      await streaming;
      const info = mainCharacteristics.get(DEVICE_INFO_CHARACTERISTIC_UUID)!;
      const sensor = mainCharacteristics.get(SENSOR_STREAM_CHARACTERISTIC_UUID)!;
      expect(sensor.writesWithResponse.at(-1)).toEqual(new Uint8Array([1, 3]));
      // This peer does not deliver version indications while streaming.
      info.onWriteWithResponse = () => {};
      vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => publishedCatalog })));
      await expect(thymio.isNewerFirmwareAvailable()).resolves.toBe(true);
      expect(info.writesWithResponse.filter(p => p.length === 1 && p[0] === 1)).toHaveLength(1);
    } finally {
      document.removeEventListener('thymio-connected', startSensors);
    }
  });

  it('cancels a catalog download before touching the OTA service', async () => {
    const { thymio, otaCommand } = await connectRobot();
    let downloadSignal: AbortSignal | undefined;
    vi.stubGlobal('fetch', vi.fn(async (url: string, options: RequestInit) => {
      if (url === releasesUrl) return { ok: true, json: async () => publishedCatalog };
      downloadSignal = options.signal!;
      return new Promise((_, reject) => downloadSignal!.addEventListener('abort', () => reject(downloadSignal!.reason)));
    }));
    const result = expect(thymio.updateFirmware()).rejects.toThrow('aborted');
    await vi.waitFor(() => expect(downloadSignal).toBeDefined());
    await thymio.stopFirmwareUpload();
    await result;
    expect(downloadSignal!.aborted).toBe(true);
    expect(otaCommand.writesWithResponse).toEqual([]);
  });

  it('rejects a mere reconnect after the reboot command, before sending any more firmware', async () => { // OTA_LEGACY_1_10_4
    vi.useFakeTimers(); // OTA_LEGACY_1_10_4
    const robot = await connectRobot(); // OTA_LEGACY_1_10_4
    const drop = simulateLinkLoss(robot.server, robot.device); // OTA_LEGACY_1_10_4
    simulateESP32(robot, drop, false); // OTA_LEGACY_1_10_4
    robot.otaFirmware.onWriteWithoutResponse = bytes => { if (bytes[0] === 0 && bytes[3] === 42) drop(); }; // OTA_LEGACY_1_10_4
    const result = expect(robot.thymio.uploadFirmware(new Uint8Array(1024).fill(42))).rejects.toThrow('confirm a fresh ESP32 boot'); // OTA_LEGACY_1_10_4
    await vi.advanceTimersByTimeAsync(15_000); // OTA_LEGACY_1_10_4
    await result; // OTA_LEGACY_1_10_4
    expect(robot.otaFirmware.writesWithoutResponse).toHaveLength(2); // OTA_LEGACY_1_10_4
  }); // OTA_LEGACY_1_10_4
// OTA_LEGACY_1_10_4
  it('reconnects before probing again if START was received but its acknowledgement was lost', async () => {
    vi.useFakeTimers();
    const robot = await connectRobot();
    const { device, server, otaCommand, otaFirmware, thymio } = robot;
    simulateLinkLoss(server, device);
    let receiving = false;
    let starts = 0;
    device.addEventListener('gattserverdisconnected', () => { receiving = false; });
    const acknowledge = otaCommand.onWriteWithResponse!;
    otaCommand.onWriteWithResponse = (bytes, ch) => {
      if (bytes[0] === 1) {
        receiving = true;
        if (++starts === 1) return;
      }
      return acknowledge(bytes, ch);
    };
    const receive = otaFirmware.onWriteWithoutResponse!;
    otaFirmware.onWriteWithoutResponse = (bytes, ch) => {
      if (bytes.length === 510 || bytes.length === 122) expect(receiving).toBe(false);
      return receive(bytes, ch);
    };
    const transfer = thymio.uploadFirmware(new Uint8Array(16));
    await vi.advanceTimersByTimeAsync(25_000);
    await transfer;
    expect(starts).toBe(2);
    expect(robot.mainCharacteristics.get(PYTHON_CHARACTERISTIC_UUID)!.writesWithResponse).toHaveLength(0); // OTA_LEGACY_1_10_4
    expect(otaFirmware.writesWithoutResponse.map(p => p.length)).toEqual([510, 122, 21]);
  });

  it('stops after a second transport failure', async () => {
    vi.useFakeTimers();
    const { thymio, server, device, otaFirmware, otaCommand } = await connectRobot();
    const drop = simulateLinkLoss(server, device);
    otaFirmware.onWriteWithoutResponse = bytes => {
      if (bytes.length === 510 || bytes[3] === 42) drop();
    };
    const result = expect(thymio.uploadFirmware(new Uint8Array(1000).fill(42))).rejects.toThrow('disconnected');
    await vi.advanceTimersByTimeAsync(30_000);
    await result;
    expect(otaFirmware.writesWithoutResponse.map(p => p.length)).toEqual([510, 122, 122]);
    expect(otaCommand.writesWithResponse.filter(p => p[0] === 1)).toHaveLength(1);
  });

  it.each(['stop', 'disconnect'] as const)('cancels a pending compatibility retry on %s', async action => {
    vi.useFakeTimers();
    const { thymio, server, device, otaFirmware } = await connectRobot();
    const drop = simulateLinkLoss(server, device);
    otaFirmware.onWriteWithoutResponse = () => drop();
    const result = expect(thymio.uploadFirmware(new Uint8Array(1000))).rejects.toThrow(/aborted|cancelled/);
    await vi.advanceTimersByTimeAsync(100);
    if (action === 'stop') await thymio.stopFirmwareUpload();
    else await thymio.disconnect();
    await result;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(otaFirmware.writesWithoutResponse).toHaveLength(1);
  });

  it.each([[0, false], [18_000, false], [0, true]] as const)('verifies an installation reboot at %i ms with sector ACK %s', async (rebootDelay, sectorAck) => {
    vi.useFakeTimers();
    const { thymio, server, device, otaFirmware, otaCommand, mainCharacteristics } = await connectRobot();
    const drop = simulateLinkLoss(server, device);
    const firmware = new Uint8Array([1, 2, 3, 4]);
    const catalog = catalogForFirmware(firmware, '9f64a747e1b97f131fabb6b447296c9b6f0201e79fb3c5356e6c77e89b6a806a');
    vi.stubGlobal('fetch', vi.fn(async (url: string) => url === releasesUrl
      ? { ok: true, json: async () => catalog } : { ok: true, arrayBuffer: async () => firmware.buffer }));
    const acknowledge = otaCommand.onWriteWithResponse!;
    otaCommand.onWriteWithResponse = (bytes, ch) => {
      if (bytes[0] !== 2) return acknowledge(bytes, ch);
    };
    const progress = collectDocumentEventDetails<{ percentage: number }>(THYMIO_FIRMWARE_UPLOAD_PROGRESS_EVENT_ID);
    otaFirmware.onWriteWithoutResponse = (bytes, ch) => {
      if (bytes[2] !== 255) return;
      if (sectorAck) ch.emitValue([0, 0, 0, 0]);
      mainCharacteristics.get(DEVICE_INFO_CHARACTERISTIC_UUID)!.onWriteWithResponse = (packet, ch) => {
        if (packet[0] === 1) ch.emitValue(versionPacket(catalog.latest_stable));
      };
      setTimeout(drop, rebootDelay);
    };
    const transfer = expect(thymio.updateFirmware()).resolves.toBeUndefined();
    await vi.waitFor(() => expect(otaFirmware.writesWithoutResponse.some(p => p[2] === 255)).toBe(true));
    if (rebootDelay) {
      await vi.advanceTimersByTimeAsync(16_000);
      expect(server.connected).toBe(true); // don't abort the flash writer after the ACK timeout
    }
    await vi.advanceTimersByTimeAsync(6000);
    await transfer;
    expect(otaFirmware.writesWithoutResponse).toHaveLength(2);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(progress.details.map(event => event.percentage)).toEqual([100]);
    progress.stop();
  });

  it('does not replay a manual image after its final packet may have been installed', async () => {
    vi.useFakeTimers();
    const { thymio, server, device, otaFirmware } = await connectRobot();
    const drop = simulateLinkLoss(server, device);
    otaFirmware.onWriteWithoutResponse = bytes => { if (bytes[2] === 255) drop(); };
    await expect(thymio.uploadFirmware(new Uint8Array(119))).rejects.toThrow('installation outcome unknown');
    await vi.advanceTimersByTimeAsync(5000);
    expect(otaFirmware.writesWithoutResponse).toHaveLength(2);
  });

  it('keeps the link up if the user cancels while the robot may be committing the image', async () => {
    vi.useFakeTimers();
    const { thymio, device, server, otaFirmware, otaCommand } = await connectRobot();
    simulateLinkLoss(server, device);
    otaFirmware.onWriteWithoutResponse = () => {};
    const transfer = expect(thymio.uploadFirmware(new Uint8Array(16))).rejects.toThrow('aborted');
    await vi.waitFor(() => expect(otaFirmware.writesWithoutResponse.some(p => p[2] === 255)).toBe(true));
    await thymio.stopFirmwareUpload();
    await transfer;
    expect(otaCommand.writesWithResponse.map(p => p[0])).toEqual([1]);
    expect(server.connected).toBe(true);
  });

  it.each([
    ['metadata', 'Failed to fetch firmware releases'],
    ['download', 'Firmware download failed'],
    ['network', 'Failed to fetch'],
    ['size', 'Firmware size mismatch'],
    ['checksum', 'Firmware checksum mismatch'],
    ['crypto', 'Web Crypto is required to verify firmware'],
    ['selection', 'No application firmware asset found'],
    ['schema', 'Unsupported firmware catalog schema version'],
  ])(
    'leaves Bluetooth services usable after a %s failure',
    async (failure, error) => {
      const { thymio, server, mainCharacteristics, otaCommand } = await connectRobot();
      const firmware = new Uint8Array([1, 2, 3, 4]);
      const catalog = catalogForFirmware(firmware, '9f64a747e1b97f131fabb6b447296c9b6f0201e79fb3c5356e6c77e89b6a806a');
      if (failure === 'crypto') vi.stubGlobal('crypto', undefined);
      if (failure === 'selection') catalog.releases[0]!.assets = [];
      if (failure === 'schema') catalog.schema_version = 2;
      vi.stubGlobal('fetch', vi.fn(async (url: string) => {
        if (failure === 'metadata') return { ok: false };
        if (url === releasesUrl) return { ok: true, json: async () => catalog };
        if (failure === 'network') throw new TypeError('Failed to fetch');
        if (failure === 'download') return { ok: false };
        const downloaded = failure === 'size' ? firmware.slice(0, -1)
          : failure === 'checksum' ? new Uint8Array(firmware.length) : firmware;
        return { ok: true, arrayBuffer: async () => downloaded.buffer };
      }));

      await expect(thymio.updateFirmware()).rejects.toThrow(error);

      expect(server.connected).toBe(true);
      expect(otaCommand.writesWithResponse).toEqual([]);
      for (const characteristic of mainCharacteristics.values()) {
        expect(characteristic.stopNotificationsCount).toBe(0);
      }
      await expect(thymio.getFirmwareInfo()).resolves.toEqual({ esp32_ver: 'v1.10.1', stm32_ver: 'v2.0.0' });
      await thymio.disconnect();
    }
  );
});

async function connectRobot() {
  const mainCharacteristics = new Map([
    COMMAND_CHARACTERISTIC_UUID,
    SENSOR_STREAM_CHARACTERISTIC_UUID,
    PYTHON_CHARACTERISTIC_UUID,
    STD_OUT_CHARACTERISTIC_UUID,
    AUDIO_CHARACTERISTIC_UUID,
    FILE_CHARACTERISTIC_UUID,
    DEVICE_INFO_CHARACTERISTIC_UUID,
  ].map((uuid) => [uuid, new FakeBluetoothCharacteristic({ writeWithoutResponse: true })]));
  mainCharacteristics.get(DEVICE_INFO_CHARACTERISTIC_UUID)!.onWriteWithResponse = (data, characteristic) => {
    if (data[0] !== 1 || !characteristic.notificationsStarted) return;
    const info = new TextEncoder().encode(JSON.stringify({ esp32_ver: 'v1.10.1', stm32_ver: 'v2.0.0' }));
    const response = new Uint8Array(3 + info.length);
    response[0] = 1;
    new DataView(response.buffer).setUint16(1, info.length);
    response.set(info, 3);
    characteristic.emitValue(response);
  };
  const otaCommand = new FakeBluetoothCharacteristic({
    onWriteWithResponse: (data, characteristic) => {
      const response = new Uint8Array(20);
      const view = new DataView(response.buffer);
      view.setUint16(0, 3, true);
      view.setUint16(2, new DataView(data.buffer).getUint16(0, true), true);
      view.setUint16(18, crc16_ccitt(response.slice(0, 18)), true);
      characteristic.emitValue(response);
    },
  });
  const otaFirmware = new FakeBluetoothCharacteristic({
    writeWithoutResponse: true,
    onWriteWithoutResponse: (data, characteristic) => {
      if (data[2] !== 0xff) return;
      const response = new Uint8Array(4);
      response.set(data.slice(0, 2));
      characteristic.emitValue(response);
    },
  });
  const server = new FakeBluetoothServer(new Map<BluetoothServiceUUID, FakeBluetoothService>([
    [MAIN_SERVICE_UUID, new FakeBluetoothService(mainCharacteristics)],
    [OTA_SERVICE_UUID, new FakeBluetoothService(new Map([
      [OTA_COMMAND_CHARACTERISTIC_UUID, otaCommand],
      [OTA_FIRMWARE_CHARACTERISTIC_UUID, otaFirmware],
    ]))],
  ]), false);
  const device = new FakeBluetoothDevice('THYMIO-updater-test', server);
  vi.stubGlobal('navigator', {
    bluetooth: { requestDevice: vi.fn().mockResolvedValue(device.asBluetoothDevice()) },
  });
  const thymio = await import('../src/thymio');
  await thymio.requestAndConnect();
  return { thymio, server, device, mainCharacteristics, otaCommand, otaFirmware };
}

function simulateLinkLoss(server: FakeBluetoothServer, device: FakeBluetoothDevice) {
  Object.assign(server, { device });
  const disconnect = server.disconnect.bind(server);
  vi.spyOn(server, 'disconnect').mockImplementation(() => {
    if (!server.connected) return;
    disconnect();
    device.dispatchEvent(new Event('gattserverdisconnected'));
  });
  return () => server.disconnect();
}

function simulateESP32(robot: Awaited<ReturnType<typeof connectRobot>>, drop: () => void, performReboot = true) { // OTA_LEGACY_1_10_4
  const python = robot.mainCharacteristics.get(PYTHON_CHARACTERISTIC_UUID)!; // OTA_LEGACY_1_10_4
  const stdout = robot.mainCharacteristics.get(STD_OUT_CHARACTERISTIC_UUID)!; // OTA_LEGACY_1_10_4
  let boot = performance.now() - 60_000; // OTA_LEGACY_1_10_4
  let count = 0; // OTA_LEGACY_1_10_4
  let script = ''; // OTA_LEGACY_1_10_4
  python.onWriteWithResponse = (bytes, ch) => { // OTA_LEGACY_1_10_4
    if (bytes[0] === 1) { // OTA_LEGACY_1_10_4
      script = new TextDecoder().decode(bytes.subarray(9)); // OTA_LEGACY_1_10_4
      ch.emitValue([1, 0]); // OTA_LEGACY_1_10_4
    } else if (bytes[0] === 2) { // OTA_LEGACY_1_10_4
      if (script.includes('umachine.reset()')) { // OTA_LEGACY_1_10_4
        count++; // OTA_LEGACY_1_10_4
        if (performReboot) boot = performance.now(); // OTA_LEGACY_1_10_4
        drop(); // OTA_LEGACY_1_10_4
      } else { // OTA_LEGACY_1_10_4
        const marker = script.match(/OTA[0-9a-f]+:/)![0]; // OTA_LEGACY_1_10_4
        stdout.emitValue(new TextEncoder().encode(marker.slice(0, 20))); // OTA_LEGACY_1_10_4
        stdout.emitValue(new TextEncoder().encode(`${marker.slice(20)}${Math.floor(performance.now() - boot)},1073741823\r\n`)); // OTA_LEGACY_1_10_4
        ch.emitValue([2, 0]); // OTA_LEGACY_1_10_4
      } // OTA_LEGACY_1_10_4
    } // OTA_LEGACY_1_10_4
  }; // OTA_LEGACY_1_10_4
  return { count: () => count, rebooted: () => performReboot && count > 0 }; // OTA_LEGACY_1_10_4
} // OTA_LEGACY_1_10_4
// OTA_LEGACY_1_10_4
function versionPacket(version: string): Uint8Array<ArrayBuffer> {
  const body = new TextEncoder().encode(JSON.stringify({ esp32_ver: version, stm32_ver: 'v2' }));
  const response = new Uint8Array(3 + body.length);
  response[0] = 1;
  new DataView(response.buffer).setUint16(1, body.length);
  response.set(body, 3);
  return response;
}
