# Thymio 3 TS API

## Requirements

Requires the latest stable version of `node`.

## Build

To build :
```
git clone git@github.com:Mobsya/thymio3-ts-api.git
cd thymio3-ts-api
npm install
npm run build
```

This generates the `dist` folder in which you can find the following files:

1. `dist/thymio.iife.js` - for use directly in the browser
2. `dist/thymio.cjs` - for use as a CJS module
3. `dist/thymio.mjs` - for use as an ESM module

## Demo

A live demo of this project can be found [here](https://mobsya.github.io/thymio3-ts-api/).

If you want to run the demo locally you can run the following commands from the root directory :
```
npm run demo:install
npm run demo:run
```

And open the `localhost:5173` in your browser.

The demo has four workspaces: Controls (Movement, Lights, and Sound), Python,
Files, and Device. Hardware actions require a connected robot; Python can be
edited offline. Sensors remain available alongside the workspace on desktop and
below it on smaller screens. The console expands beneath the Python editor.

**Stop robot** sends stop commands for Python, motors, and audio and preserves
the LED settings last selected in the demo. It cannot read back LED changes made
by a Python script, and it requires a working Bluetooth link. **All Off** remains
a separate actuator preset. Firmware transfer temporarily locks incompatible
controls and pauses telemetry polling.

To check the demo without a robot, start the local demo server and run:

```sh
npm run demo:test:browser
```

The browser checks use a simulated API and cover connection gating, Stop during
script upload, file transfers, firmware locking, keyboard navigation, and phone,
tablet, and desktop layouts. Set `DEMO_URL` for a different server URL,
`PLAYWRIGHT_EXECUTABLE_PATH` for a custom Chromium executable, or
`DEMO_SCREENSHOT_DIR` to save screenshots. Controller regression tests also run
as part of `npm test`. Simulated checks do not replace hardware verification.

## Bluetooth browsers and discovery

Use a browser that exposes `navigator.bluetooth`, a Bluetooth Low Energy adapter,
and a powered-on, advertising robot. Open the demo over HTTPS, or on `localhost`
for local Chromium development. Call `thymio.requestAndConnect()` directly from
a click or tap handler so the browser can open its device chooser.

| Browser / platform | Discovery | Prerequisites |
| --- | --- | --- |
| Chromium-derived browsers on Windows, macOS, and Android | Names starting with `THYMIO` or `T3` | Web Bluetooth enabled in the browser; Bluetooth and browser/site permissions enabled |
| Chromium-derived browsers on Linux | Names starting with `THYMIO` or `T3` | Working BlueZ and BLE adapter; enable `chrome://flags/#enable-experimental-web-platform-features` and relaunch; allow browser/site access |
| Bluefy on iOS / iPadOS | Both main and OTA service UUIDs | HTTPS, Bluetooth permission for Bluefy, and its normal user-agent containing `Bluefy` |

For Chromium, both robot services are declared in `optionalServices`, authorizing
GATT access after selection without requiring their UUIDs during discovery.
Bluefy retains service-based discovery because name filters with
`optionalServices` failed there. Bluefy detection is case-insensitive and does not
depend on the operating system; browsers without a user-agent string use the
Chromium request options. Custom user-agent overrides that hide Bluefy are not
supported. Every Connect action opens at most one chooser; cancellation does not
automatically retry with another filter.

## Testing

Run the deterministic API and protocol-characterization tests with:

```
npm test
```

To generate a coverage report:

```
npm run test:coverage
```

Hardware smoke tests are opt-in and run in Vitest Browser Mode using Chromium:

```
npm run test:hardware
```

The browser opens headed by default so you can approve the Web Bluetooth device
chooser. For a runtime check without the chooser UI, you can also run:

```
npm run test:hardware:headless
```

By default this uses Playwright's bundled Chromium. If Playwright reports that
Chromium is missing, install it with:

```
npx playwright install chromium
```

To force a system browser channel instead, set `PLAYWRIGHT_CHROME_CHANNEL`, for
example `PLAYWRIGHT_CHROME_CHANNEL=chrome`.


## Documentation

### Device firmware version compatibility

The API checks the connected ESP32 firmware version against the compatibility range declared in `package.json` and logs a warning if the device firmware is outside that range.

### Connection

`thymio.requestAndConnect()` - requests the Thymio through Bluetooth and pairs it to the browser\
`thymio.isConnected()` - returns true if Thymio device is connected\
`thymio.disconnect()` - disconnects the Thymio device\
`thymio.getAPIVersion()` - returns the API firmware version from `package.json`

Each connection stops sensor streaming retained by the firmware before setting
up notifications. Resume streaming after `thymio-connected` with `detail: true`,
which fires once per completed connection; the demo does this automatically.
Disconnect removes the old event listeners and releases notification subscriptions
before closing GATT. Notification cleanup is limited to one second so a stuck
Bluetooth operation cannot block disconnection indefinitely. Disconnect also
cancels pending Bluetooth work; unfinished operations from an old connection do
not block a new one. Setup completes before `isConnected()` returns `true`.
Explicit native "already in progress" errors are retried with bounded backoff
within the Bluetooth queue; this does not reopen the device chooser.

After an unexpected link loss, automatic reconnection resets all notification
subscriptions through newly discovered characteristics and verifies a firmware
reply before emitting `thymio-connected: true`. A failed verification stays in
the reconnect loop instead of exposing a connection that cannot receive replies.

Firmware and memory requests wait for both the GATT write and the corresponding
response before the next queued operation runs. Device-info response listeners
expire after three seconds; failed requests still wait for their native write
to settle before releasing the queue. Disconnect clears a stuck queue. The demo clears stale
readings on disconnect and reloads firmware, memory, and sensors on reconnect.

#### Events

`thymio-connected` - event that tells if the robot is connected or not/
`thymio-prompt-manual-reconnection` - event that prompts the user to reconnect manually if the automatic reconnection fails

### Actuators

`thymio.setActuatorState(actuatorData)` - sets the actuator data on the Thymio

### Python scripts

`thymio.sendPythonScript(script)` - uploads a MicroPython script to the Thymio\
`thymio.executeLoadedScript()` - executes the script loaded in the Thymio memory\
`thymio.stopScriptExecution()` - stops the script currently running on the Thymio\
`thymio.saveScriptToPartition(scriptId)` - save the script in the micropython storage partition\
`thymio.softResetPythonInterpreter()` - Soft reset the python interpreter

#### Events

`thymio-python-load-result` - notifies when a Python script upload completes with `{ success, code, message }`\
`thymio-python-execution-status` - exposes the Python execution status\
`thymio-std-out-values` - event that exposes the Thymio's std out values

### Sensor data streaming

`thymio.startMainSensorStreaming()` - starts main sensor streaming\
`thymio.startSecondarySensorStreaming()` - starts secondary sensor streaming\
`thymio.startAllSensorStreaming()` - starts all sensor streaming\
`thymio.stopSensorStreaming()` - stops sensor streaming

Incomplete or oversized sensor notifications are discarded. A warning reports
the packet ID and expected/received lengths once per affected stream until a
valid sample arrives. Notification parsing respects the `DataView` boundaries,
including views into larger buffers.

#### Events

`thymio-sensor-values` - event that exposes the main sensor values\
`thymio-sensor-other-values` - event that exposes the other sensor values

### Audio

`thymio.uploadAudioFile(file)` - upload a custom audio file. The audio file must be in mp3 or wav format, mono-channel and have 12kHz sample rate\
`thymio.playAudioFile()` - play the audio file that is currently in memory\
`thymio.stopAudioFile()` - stop the audio file that is currently playing\
`thymio.recordAudio(duration)` - start recording audio to memory\
`thymio.playFrequency(frequency, duration)` - play a desired audio frequency

#### Events

`thymio-audio-upload-progress` - event that exposes the current audio file upload progress\

### Files

`thymio.uploadFile(file)` - upload a file to the Thymio RAM\
`thymio.saveFile(filename)` - save the file that is in the RAM for the storage\
`thymio.deleteFile(filename)` - delete a file from the storage\
`thymio.listFiles()` - list all files in the storage\
`thymio.eraseAllFiles()` - erase all files from the storage\
`thymio.downloadFile(filename)` - download file from Thymio's storage \
`thymio.freeMemory()` - free the RAM from the uploaded files

#### Events

`thymio-file-upload-progress` - event that exposes the current file upload progress\

### Firmware updates

`thymio.isNewerFirmwareAvailable()` - check if a newer Thymio 3 version is available\
`thymio.getNewFirmwareVersion()` - get the available release tag, or `null` if the robot is up to date\
`thymio.getNewFirmware()` - download and verify the selected application image as a `Uint8Array`\
`thymio.updateFirmware()` - update the firmware to the selected version

Releases and firmware downloads come from the public [GitHub Pages mirror](https://mobsya.github.io/thymio3-firmware-esp32/)
and its [releases.json catalog](https://mobsya.github.io/thymio3-firmware-esp32/releases.json), which support cross-origin browser downloads without authentication.
By default, these functions use the publisher's `latest_stable` selection, even when another stable release has a higher version number.
Pass `{ includePrereleases: true }` to select the highest version across stable releases and prereleases instead.
Downloads and updates require the selected version to be newer than the connected robot's firmware.
Pass `{ expectedVersion: tag }` to `getNewFirmware()` or `updateFirmware()` to require the release shown by a previous check. If the selected tag has changed, check again before installing.

Bluetooth OTA uses only the catalog asset with `role: "app"`; filenames are not used to guess the application image.
The `full`, bootloader, partition table, OTA data, and audio-tone roles are not OTA application images.
An unavailable release or a selected release without exactly one application asset causes an error, with no fallback to an older release or GitHub Release download.

The downloaded application's byte length and SHA-256 checksum must match the catalog before bytes are returned or Bluetooth OTA starts.
Verification requires Web Crypto, available on HTTPS pages and localhost. Catalog, download, and verification failures reject the update before Bluetooth services are stopped.

Both automatic and manual updates start with large writes. If a large-write transfer is interrupted, the API reconnects to the same robot if needed and retries the image once with writes of at most 122 bytes. Progress returns to zero when the retry starts.
Firmware 1.10.4 can retain an incomplete sector across reconnects, so recovery after data transfer begins reboots the ESP32 and clears any unsaved program in RAM. A failed size probe can be retried without this reboot. <!-- OTA_LEGACY_1_10_4 -->

### Manual OTA updates

`thymio.uploadFirmware(firmware)` - upload the OTA update file, which will install itself on the robot and reboot it upon completion\
`thymio.stopFirmwareUpload()` - Stops the current OTA update upload

#### Events

`thymio-ota-upload-progress` - event that exposes the current OTA update upload progress
