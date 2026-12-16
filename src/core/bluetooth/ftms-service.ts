import { FTMSData } from '@/types';
import { bleLog, withTimeout } from './ble-logger';

const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

export class FTMSService {
  private device: BluetoothDevice | null = null;
  private server: BluetoothRemoteGATTServer | null = null;
  private service: BluetoothRemoteGATTService | null = null;
  private dataCharacteristic: BluetoothRemoteGATTCharacteristic | null = null;
  private controlCharacteristic: BluetoothRemoteGATTCharacteristic | null = null;
  private onDataCallback: ((data: FTMSData) => void) | null = null;
  private onDisconnectCallback: (() => void) | null = null;

  // FTMS Service UUID
  private static readonly FTMS_SERVICE_UUID = 0x1826;

  // FTMS Characteristic UUIDs
  private static readonly INDOOR_BIKE_DATA_UUID = 0x2AD2;
  private static readonly TREADMILL_DATA_UUID = 0x2ACD;
  private static readonly FITNESS_MACHINE_CONTROL_POINT_UUID = 0x2AD9;
  private static readonly SUPPORTED_RESISTANCE_LEVEL_RANGE = 0x2AD6;

  // Timeouts / retries for the GATT steps. Android Chrome is known to sometimes never settle
  // gatt.connect() (GATT error 133 & co), which used to leave the UI stuck on "Scanning".
  private static readonly GATT_CONNECT_TIMEOUT_MS = 10000;
  private static readonly GATT_STEP_TIMEOUT_MS = 8000;
  private static readonly GATT_CONNECT_ATTEMPTS = 3;
  private static readonly GATT_RETRY_DELAY_MS = 1000;
  // Full connect → discover → notify attempts (each one starts with a fresh GATT link)
  private static readonly SETUP_ATTEMPTS = 3;
  private static readonly PRE_NOTIFY_DELAY_MS = 500;
  private static readonly NOTIFY_TIMEOUT_MS = 6000;

  private boundDataHandler = this.handleDataNotification.bind(this);
  private boundDisconnectHandler = this.handleGattDisconnected.bind(this);
  private connecting = false;

  private makeStatus(onStatus?: (status: string) => void): (s: string) => void {
    return (s: string) => {
      bleLog.info(`status: ${s}`);
      onStatus?.(s);
    };
  }

  private async prepareConnect(label: string): Promise<void> {
    if (!('bluetooth' in navigator)) {
      throw new Error('Web Bluetooth is not supported in this browser');
    }

    bleLog.info(label);
    bleLog.debug(`userAgent: ${navigator.userAgent}`);
    try {
      const available = await navigator.bluetooth.getAvailability();
      bleLog.info(`bluetooth adapter available: ${available}`);
    } catch (e) {
      bleLog.warn('getAvailability() failed:', e);
    }

    // Tear down any previous connection so a stale GATT link / listener can't interfere
    if (this.device) {
      bleLog.warn(`previous device still referenced (${this.device.name}, connected=${this.device.gatt?.connected}), tearing it down`);
      this.releaseDevice();
    }
  }

  /** Shows the browser device picker (requires a user gesture), then connects. */
  async connect(
    equipmentType: 'bike' | 'treadmill' | 'rower' = 'bike',
    onStatus?: (status: string) => void
  ): Promise<BluetoothDevice> {
    const status = this.makeStatus(onStatus);
    await this.prepareConnect(`connect() requested, equipmentType=${equipmentType}`);

    let device: BluetoothDevice;
    try {
      status('Waiting for device selection...');
      const t0 = performance.now();
      device = await navigator.bluetooth.requestDevice({
        filters: [{
          services: [FTMSService.FTMS_SERVICE_UUID]
        }],
        optionalServices: ['heart_rate']
      });
      bleLog.info(`requestDevice resolved in ${Math.round(performance.now() - t0)}ms: name="${device.name}" id=${device.id} gatt.connected=${device.gatt?.connected}`);
    } catch (error) {
      bleLog.error('requestDevice failed:', error);
      throw error;
    }

    return this.connectToDevice(device, equipmentType, status);
  }

  /**
   * Reconnects to a device the user already granted, without showing the picker (so it works
   * without a user gesture, e.g. on app start). Relies on navigator.bluetooth.getDevices(),
   * which on some Chrome versions/platforms is only available behind
   * chrome://flags/#enable-web-bluetooth-new-permissions-backend.
   * Returns null when the API is missing or the device is not among the granted ones.
   */
  async reconnectKnownDevice(
    deviceId: string,
    equipmentType: 'bike' | 'treadmill' | 'rower' = 'bike',
    onStatus?: (status: string) => void
  ): Promise<BluetoothDevice | null> {
    const status = this.makeStatus(onStatus);

    const bluetooth = navigator.bluetooth as unknown as { getDevices?: () => Promise<BluetoothDevice[]> } | undefined;
    if (!bluetooth || typeof bluetooth.getDevices !== 'function') {
      bleLog.warn('navigator.bluetooth.getDevices() not available: cannot reconnect without the device picker');
      return null;
    }

    await this.prepareConnect(`reconnectKnownDevice() requested, id=${deviceId}, equipmentType=${equipmentType}`);

    const devices = await bluetooth.getDevices();
    bleLog.info(`getDevices() returned ${devices.length} device(s): ${devices.map(d => `"${d.name}" (${d.id})`).join(', ')}`);
    const device = devices.find(d => d.id === deviceId);
    if (!device) {
      bleLog.warn(`device ${deviceId} not among granted devices`);
      return null;
    }

    return this.connectToDevice(device, equipmentType, status);
  }

  private async connectToDevice(
    device: BluetoothDevice,
    equipmentType: 'bike' | 'treadmill' | 'rower',
    status: (s: string) => void
  ): Promise<BluetoothDevice> {
    this.device = device;
    device.addEventListener('gattserverdisconnected', this.boundDisconnectHandler);
    this.connecting = true;

    try {
      let lastError: unknown;
      for (let attempt = 1; attempt <= FTMSService.SETUP_ATTEMPTS; attempt++) {
        try {
          await this.setupSession(device, equipmentType, status, attempt);
          bleLog.info('FTMS connection established successfully');
          return device;
        } catch (error) {
          lastError = error;
          bleLog.warn(`session setup attempt ${attempt}/${FTMSService.SETUP_ATTEMPTS} failed:`, error);
          // Drop the GATT link entirely before trying again: on Android a stuck GATT operation
          // (e.g. the CCCD write behind startNotifications) only clears with a reconnection.
          this.dataCharacteristic?.removeEventListener('characteristicvaluechanged', this.boundDataHandler);
          this.dataCharacteristic = null;
          this.controlCharacteristic = null;
          this.service = null;
          this.server = null;
          try {
            device.gatt?.disconnect();
          } catch (e) {
            bleLog.warn('gatt.disconnect() between attempts threw:', e);
          }
          if (attempt < FTMSService.SETUP_ATTEMPTS) {
            await delay(FTMSService.GATT_RETRY_DELAY_MS);
          }
        }
      }
      throw lastError instanceof Error ? lastError : new Error('Unable to set up FTMS session');

    } catch (error) {
      bleLog.error('Failed to connect to FTMS device:', error);
      // Important on Android: actually drop the GATT link, otherwise a half-open connection
      // blocks the next attempts.
      this.releaseDevice();
      throw error;
    } finally {
      this.connecting = false;
    }
  }

  /** One full attempt: GATT connect, discovery, then enabling data notifications. */
  private async setupSession(
    device: BluetoothDevice,
    equipmentType: 'bike' | 'treadmill' | 'rower',
    status: (s: string) => void,
    attempt: number
  ): Promise<void> {
    // Connect to GATT server (with timeout + retries)
    this.server = await this.connectGattWithRetry(device, status);

    status('Discovering FTMS service...');
    this.service = await this.timed(
      this.server.getPrimaryService(FTMSService.FTMS_SERVICE_UUID),
      'getPrimaryService(FTMS)'
    );

    // Get data characteristic based on equipment type
    const dataUUID = equipmentType === 'bike'
      ? FTMSService.INDOOR_BIKE_DATA_UUID
      : FTMSService.TREADMILL_DATA_UUID;

    status('Reading characteristics...');
    this.dataCharacteristic = await this.timed(
      this.service.getCharacteristic(dataUUID),
      `getCharacteristic(data 0x${dataUUID.toString(16)})`
    );

    // Try to get control characteristic (optional)
    try {
      this.controlCharacteristic = await this.timed(
        this.service.getCharacteristic(FTMSService.FITNESS_MACHINE_CONTROL_POINT_UUID),
        'getCharacteristic(control point)'
      );
    } catch (error) {
      bleLog.warn('Control characteristic not available:', error);
    }

    try {
      await this.timed(
        this.service.getCharacteristic(FTMSService.SUPPORTED_RESISTANCE_LEVEL_RANGE),
        'getCharacteristic(resistance range)'
      );
    } catch (error) {
      bleLog.warn('Resistance range characteristic not available:', error);
    }

    const props = this.dataCharacteristic.properties;
    bleLog.debug(`data characteristic properties: notify=${props.notify} indicate=${props.indicate} read=${props.read}`);

    // Start notifications for data
    status(attempt > 1
      ? `Starting notifications (attempt ${attempt}/${FTMSService.SETUP_ATTEMPTS})...`
      : 'Starting notifications...');
    await this.enableNotifications(this.dataCharacteristic);
  }

  /**
   * Enables notifications on the data characteristic.
   * On Android Chrome the startNotifications() promise sometimes never settles even though the
   * descriptor write went through and the device is already streaming data. So the listener is
   * attached first, and the step succeeds as soon as either the promise resolves or the first
   * notification arrives.
   */
  private async enableNotifications(characteristic: BluetoothRemoteGATTCharacteristic): Promise<void> {
    // Give the Android GATT stack a moment to settle after service discovery
    await delay(FTMSService.PRE_NOTIFY_DELAY_MS);

    characteristic.addEventListener('characteristicvaluechanged', this.boundDataHandler);

    const t0 = performance.now();
    let onFirstData: () => void = () => {};
    const firstData = new Promise<'data'>(resolve => {
      onFirstData = () => resolve('data');
      characteristic.addEventListener('characteristicvaluechanged', onFirstData, { once: true });
    });

    const start = characteristic.startNotifications().then(() => 'resolved' as const);
    // Log a late settlement so we can see in the logs whether it ever completes
    start.then(
      () => bleLog.debug(`startNotifications() promise settled after ${Math.round(performance.now() - t0)}ms`),
      (e) => bleLog.warn(`startNotifications() rejected after ${Math.round(performance.now() - t0)}ms:`, e)
    );

    try {
      const winner = await withTimeout(
        Promise.race([start, firstData]),
        FTMSService.NOTIFY_TIMEOUT_MS,
        'startNotifications(data) / first data'
      );
      const ms = Math.round(performance.now() - t0);
      if (winner === 'data') {
        bleLog.warn(`first data notification received after ${ms}ms while startNotifications() is still pending: continuing`);
      } else {
        bleLog.info(`startNotifications(data) ok in ${ms}ms`);
      }
    } catch (error) {
      bleLog.warn(`enabling notifications failed after ${Math.round(performance.now() - t0)}ms:`, error);
      throw error;
    } finally {
      characteristic.removeEventListener('characteristicvaluechanged', onFirstData);
    }
  }

  private async connectGattWithRetry(
    device: BluetoothDevice,
    status: (s: string) => void
  ): Promise<BluetoothRemoteGATTServer> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= FTMSService.GATT_CONNECT_ATTEMPTS; attempt++) {
      status(`Connecting to ${device.name ?? 'device'} (attempt ${attempt}/${FTMSService.GATT_CONNECT_ATTEMPTS})...`);
      const t0 = performance.now();
      try {
        const server = await withTimeout(
          device.gatt!.connect(),
          FTMSService.GATT_CONNECT_TIMEOUT_MS,
          'gatt.connect()'
        );
        bleLog.info(`gatt.connect() ok in ${Math.round(performance.now() - t0)}ms (attempt ${attempt}), connected=${server.connected}`);
        return server;
      } catch (error) {
        lastError = error;
        bleLog.warn(`gatt.connect() attempt ${attempt} failed after ${Math.round(performance.now() - t0)}ms:`, error);
        // Abort the pending/half-open connection before retrying
        try {
          device.gatt?.disconnect();
        } catch (e) {
          bleLog.warn('gatt.disconnect() during retry threw:', e);
        }
        if (attempt < FTMSService.GATT_CONNECT_ATTEMPTS) {
          await delay(FTMSService.GATT_RETRY_DELAY_MS);
        }
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new Error('Unable to connect to GATT server');
  }

  private async timed<T>(promise: Promise<T>, label: string): Promise<T> {
    const t0 = performance.now();
    try {
      const result = await withTimeout(promise, FTMSService.GATT_STEP_TIMEOUT_MS, label);
      bleLog.info(`${label} ok in ${Math.round(performance.now() - t0)}ms`);
      return result;
    } catch (error) {
      bleLog.warn(`${label} failed after ${Math.round(performance.now() - t0)}ms:`, error);
      throw error;
    }
  }

  private handleGattDisconnected(event: Event): void {
    const source = event.target as BluetoothDevice;
    if (source !== this.device) {
      // Late event from a device we already dropped: must not wipe the current connection
      bleLog.warn(`ignoring gattserverdisconnected from stale device "${source?.name}"`);
      return;
    }
    if (this.connecting) {
      // Expected while we abort/retry gatt.connect(); the connect flow handles it
      bleLog.warn(`gattserverdisconnected from "${source.name}" during connect (ignored)`);
      return;
    }
    bleLog.warn(`gattserverdisconnected from "${source.name}"`);
    this.cleanup();
    if (this.onDisconnectCallback) {
      this.onDisconnectCallback();
    }
  }

  /** Detach listeners, drop the GATT link and reset state, without firing onDisconnect. */
  private releaseDevice(): void {
    const device = this.device;
    if (device) {
      device.removeEventListener('gattserverdisconnected', this.boundDisconnectHandler);
      this.dataCharacteristic?.removeEventListener('characteristicvaluechanged', this.boundDataHandler);
      try {
        if (device.gatt?.connected) {
          bleLog.info(`disconnecting GATT of "${device.name}"`);
        }
        // Call even when not "connected": it also cancels a pending connect() on Chrome
        device.gatt?.disconnect();
      } catch (e) {
        bleLog.warn('gatt.disconnect() threw:', e);
      }
    }
    this.cleanup();
  }

  async disconnect(): Promise<void> {
    bleLog.info('disconnect() requested');
    this.releaseDevice();
  }

  private cleanup(): void {
    this.device = null;
    this.server = null;
    this.service = null;
    this.dataCharacteristic = null;
    this.controlCharacteristic = null;
  }

  isConnected(): boolean {
    return this.device?.gatt?.connected ?? false;
  }

  getDeviceName(): string | undefined {
    return this.device?.name;
  }

  getDeviceId(): string | undefined {
    return this.device?.id;
  }

  onData(callback: (data: FTMSData) => void): void {
    this.onDataCallback = callback;
  }

  onDisconnect(callback: () => void): void {
    this.onDisconnectCallback = callback;
  }

  private handleDataNotification(event: Event): void {
    const characteristic = event.target as BluetoothRemoteGATTCharacteristic;
    const value = characteristic.value!;

    try {
      const data = this.parseIndoorBikeData(value);
      if (this.onDataCallback) {
        this.onDataCallback(data);
      }
    } catch (error) {
      console.error('Failed to parse FTMS data:', error);
    }
  }

  private parseIndoorBikeData(value: DataView): FTMSData {
    const data: FTMSData = {
      timestamp: Date.now()
    };

    // Parse flags (first 2 bytes)
    const flags = value.getUint16(0, true); // little endian
    let position = 4; // Skip flags (2 bytes) and instantaneous speed (2 bytes)

    // Instantaneous Speed (always present) - resolution 0.01 km/h
    data.speed = value.getUint16(2, true) * 0.01;

    // Average Speed flag (bit 1)
    if (flags & (1 << 1)) {
      position += 2;
    }

    // Instantaneous Cadence flag (bit 2)
    if (flags & (1 << 2)) {
      data.cadence = value.getUint16(position, true) * 0.5;
      position += 2;
    }

    // Average Cadence flag (bit 3)
    if (flags & (1 << 3)) {
      position += 2;
    }

    // Total Distance flag (bit 4)
    if (flags & (1 << 4)) {
      // Total distance is 3 bytes
      const distanceLow = value.getUint16(position, true);
      const distanceHigh = value.getUint8(position + 2);
      data.distance = (distanceHigh << 16 | distanceLow) * 1; // resolution 1 m
      position += 3;
    }

    // Resistance Level flag (bit 5)
    if (flags & (1 << 5)) {
      data.resistance = value.getInt16(position, true);
      position += 2;
    }

    // Instantaneous Power flag (bit 6)
    if (flags & (1 << 6)) {
      data.power = value.getInt16(position, true);
      position += 2;
    }

    // Average Power flag (bit 7)
    if (flags & (1 << 7)) {
      position += 2;
    }

    // Expended Energy flag (bit 8)
    if (flags & (1 << 8)) {
      data.calories = value.getUint16(position, true);
      position += 5; // Total energy (2) + Energy per hour (2) + Energy per minute (1)
    }

    // Heart Rate flag (bit 9)
    if (flags & (1 << 9)) {
      data.heartRate = value.getUint8(position);
    }

    // Skip remaining fields for now (Metabolic Equivalent, Elapsed Time, Remaining Time)

    return data;
  }

  // Control functions for bike
  async setResistanceLevel(level: number): Promise<void> {
    if (!this.controlCharacteristic) {
      throw new Error('Control characteristic not available');
    }

    // FTMS Control Point - Set Target Resistance Level
    // OpCode: 0x04, Parameter: resistance level (0.1 increments)
    const command = new Uint8Array(2);
    command[0] = 0x04; // Set Target Resistance Level

    // Convert percentage to FTMS resistance units (0.1 increments)
    const resistanceValue = Math.round(level);
    command[1] = resistanceValue & 0xFF;

    try {
      await this.controlCharacteristic.writeValue(command);
      console.log(`Set resistance level to ${level}%`);
    } catch (error) {
      console.error('Failed to set resistance level:', error);
      throw error;
    }
  }

  async setTargetPower(watts: number): Promise<void> {
    if (!this.controlCharacteristic) {
      throw new Error('Control characteristic not available');
    }

    // FTMS Control Point - Set Target Power
    // OpCode: 0x05, Parameter: power in watts
    const command = new Uint8Array(3);
    command[0] = 0x05; // Set Target Power
    command[1] = watts & 0xFF;
    command[2] = (watts >> 8) & 0xFF;

    try {
      //await this.controlCharacteristic.writeValue(command);
      console.log(`Set target power to ${watts}W`);
    } catch (error) {
      console.error('Failed to set target power:', error);
      throw error;
    }
  }

  async startWorkout(): Promise<void> {
    if (!this.controlCharacteristic) {
      throw new Error('Control characteristic not available');
    }

    // FTMS Control Point - Request Control
    const command = new Uint8Array(1);
    command[0] = 0x00; // Request Control

    try {
      await this.controlCharacteristic.writeValue(command);
      console.log('Started workout control');
    } catch (error) {
      console.error('Failed to start workout:', error);
      throw error;
    }
  }

  async stopWorkout(): Promise<void> {
    if (!this.controlCharacteristic) {
      throw new Error('Control characteristic not available');
    }

    // FTMS Control Point - Stop
    const command = new Uint8Array(1);
    command[0] = 0x02; // Stop or Pause

    try {
      await this.controlCharacteristic.writeValue(command);
      console.log('Stopped workout');
    } catch (error) {
      console.error('Failed to stop workout:', error);
      throw error;
    }
  }

  async resetWorkout(): Promise<void> {
    if (!this.controlCharacteristic) {
      throw new Error('Control characteristic not available');
    }

    // FTMS Control Point - Reset
    const command = new Uint8Array(1);
    command[0] = 0x01; // Reset

    try {
      await this.controlCharacteristic.writeValue(command);
      console.log('Reset workout');
    } catch (error) {
      console.error('Failed to reset workout:', error);
      throw error;
    }
  }
}