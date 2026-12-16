import { FTMSService } from './ftms-service';
import { FTMSData, EquipmentProfile, EquipmentType } from '@/types';
import { storageManager } from '@/core/storage/local-storage-manager';
import { bleLog } from './ble-logger';

export class DeviceManager {
  private ftmsService: FTMSService;
  private currentEquipment: EquipmentProfile | null = null;
  private dataListeners = new Set<(data: FTMSData) => void>();
  private connectionListeners = new Set<(connected: boolean) => void>();

  constructor() {
    this.ftmsService = new FTMSService();
    this.setupEventHandlers();
  }

  private setupEventHandlers(): void {
    this.ftmsService.onData((data: FTMSData) => {
      this.dataListeners.forEach(listener => {
        try {
          listener(data);
        } catch (error) {
          console.error('Data listener threw:', error);
        }
      });
    });

    this.ftmsService.onDisconnect(() => {
      bleLog.warn('Device disconnected (DeviceManager)');
      this.currentEquipment = null;
      this.notifyConnectionChange(false);
    });
  }

  private notifyConnectionChange(connected: boolean): void {
    this.connectionListeners.forEach(listener => {
      try {
        listener(connected);
      } catch (error) {
        console.error('Connection listener threw:', error);
      }
    });
  }

  private buildProfile(id: string, name: string | undefined, equipmentType: EquipmentType): EquipmentProfile {
    return {
      id,
      name: name || 'Unknown Device',
      type: equipmentType,
      bluetoothId: id,
      characteristics: {
        serviceUUID: '1826',
        dataCharacteristic: equipmentType === 'bike' ? '2AD2' : '2ACD',
        controlCharacteristic: '2AD9'
      },
      capabilities: {
        canControlResistance: equipmentType === 'bike',
        canControlSpeed: equipmentType === 'treadmill',
        hasHeartRateMonitor: true
      },
      createdAt: Date.now(),
      lastConnected: Date.now()
    };
  }

  async connectToEquipment(
    equipmentType: EquipmentType,
    onStatus?: (status: string) => void
  ): Promise<EquipmentProfile> {
    try {
      const device = await this.ftmsService.connect(equipmentType, onStatus);
      const equipmentProfile = this.buildProfile(device.id, device.name, equipmentType);

      // Save equipment profile
      await storageManager.saveEquipment(equipmentProfile);
      this.currentEquipment = equipmentProfile;
      this.notifyConnectionChange(true);

      bleLog.info(`Connected to equipment: ${equipmentProfile.name}`);
      return equipmentProfile;

    } catch (error) {
      bleLog.error('Failed to connect to equipment:', error);
      throw error;
    }
  }

  async disconnect(): Promise<void> {
    try {
      await this.ftmsService.disconnect();
      this.currentEquipment = null;

      this.notifyConnectionChange(false);

      console.log('Disconnected from equipment');
    } catch (error) {
      console.error('Failed to disconnect:', error);
      throw error;
    }
  }

  isConnected(): boolean {
    return this.ftmsService.isConnected();
  }

  getCurrentEquipment(): EquipmentProfile | null {
    return this.currentEquipment;
  }

  getDeviceInfo(): { name?: string; id?: string } {
    return {
      name: this.ftmsService.getDeviceName(),
      id: this.ftmsService.getDeviceId()
    };
  }

  // Control methods
  async setResistance(level: number): Promise<void> {
    if (!this.currentEquipment?.capabilities.canControlResistance) {
      throw new Error('Current equipment does not support resistance control');
    }

    if (level < 0 || level > 100) {
      throw new Error('Resistance level must be between 0 and 100');
    }

    return this.ftmsService.setResistanceLevel(level);
  }

  async setTargetPower(watts: number): Promise<void> {
    if (watts < 0) {
      throw new Error('Target power must be positive');
    }

    return this.ftmsService.setTargetPower(watts);
  }

  async startWorkout(): Promise<void> {
    return this.ftmsService.startWorkout();
  }

  async stopWorkout(): Promise<void> {
    return this.ftmsService.stopWorkout();
  }

  async resetWorkout(): Promise<void> {
    return this.ftmsService.resetWorkout();
  }

  // Event handlers: several listeners can subscribe; each call returns its unsubscribe function
  onData(callback: (data: FTMSData) => void): () => void {
    this.dataListeners.add(callback);
    return () => {
      this.dataListeners.delete(callback);
    };
  }

  onConnectionChange(callback: (connected: boolean) => void): () => void {
    this.connectionListeners.add(callback);
    return () => {
      this.connectionListeners.delete(callback);
    };
  }

  // Equipment management
  async getStoredEquipment(): Promise<EquipmentProfile[]> {
    return storageManager.getEquipment();
  }

  async removeEquipment(id: string): Promise<void> {
    return storageManager.deleteEquipment(id);
  }

  async updateLastConnected(equipmentId: string): Promise<void> {
    return storageManager.updateLastConnected(equipmentId);
  }

  async getLastConnectedEquipment(): Promise<EquipmentProfile | null> {
    try {
      const equipment = await storageManager.getEquipment();
      // Return the most recently connected equipment
      return equipment.length > 0 ? equipment[0] : null; // Already sorted by lastConnected DESC
    } catch (error) {
      console.error('Failed to get last connected equipment:', error);
      return null;
    }
  }

  /**
   * Reconnects to the last used equipment without showing the device picker.
   * requestDevice() needs a user gesture so it can't be used on app start; instead this goes
   * through navigator.bluetooth.getDevices() (devices the user already granted). If that API is
   * unavailable or the device isn't granted, it returns false and the user connects manually.
   */
  async attemptAutoReconnect(): Promise<boolean> {
    try {
      if (this.ftmsService.isConnected()) {
        bleLog.info('Auto-reconnect: already connected, skipping');
        return true;
      }

      const lastEquipment = await this.getLastConnectedEquipment();
      if (!lastEquipment) {
        bleLog.info('Auto-reconnect: no previously connected equipment found');
        return false;
      }

      bleLog.info(`Auto-reconnect: trying ${lastEquipment.name} (${lastEquipment.type}, id=${lastEquipment.bluetoothId ?? lastEquipment.id})`);

      const device = await this.ftmsService.reconnectKnownDevice(
        lastEquipment.bluetoothId ?? lastEquipment.id,
        lastEquipment.type
      );
      if (!device) {
        bleLog.info('Auto-reconnect: device not reachable without the picker, manual connection needed');
        return false;
      }

      const equipmentProfile: EquipmentProfile = {
        ...lastEquipment,
        name: device.name || lastEquipment.name,
        lastConnected: Date.now()
      };
      await storageManager.saveEquipment(equipmentProfile);
      this.currentEquipment = equipmentProfile;
      this.notifyConnectionChange(true);

      bleLog.info(`Auto-reconnect: reconnected to ${equipmentProfile.name}`);
      return true;
    } catch (error) {
      bleLog.warn('Auto-reconnect failed:', error);
      return false;
    }
  }
}

// Singleton instance
export const deviceManager = new DeviceManager();