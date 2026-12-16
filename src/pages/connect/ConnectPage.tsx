import { useState, useEffect } from 'react';
import { useAppStore, useEquipmentStore } from '@/core/storage/app-store';
import { deviceManager } from '@/core/bluetooth/device-manager';
import { EquipmentType } from '@/types';
import { bleLog } from '@/core/bluetooth/ble-logger';
import { BleLinkStuckError } from '@/core/bluetooth/ftms-service';

/*
 * Bluetooth link reset through a page reload.
 * When the device accepts the connection but never answers the notification request
 * (BleLinkStuckError), retrying from the same page reuses the same stuck link: Chrome only
 * fully releases it when the page unloads. So we reload once, remember what the user was
 * doing, and let the device a few seconds to drop the old link before the next attempt
 * (which needs a new tap: the device picker requires a user gesture).
 */
const RESET_KEY = 'opensweat-ble-reset';
const RESET_WAIT_MS = 5000;
const RESET_VALID_MS = 2 * 60 * 1000;

interface PendingReset {
  equipmentType: EquipmentType;
  at: number;
}

function readPendingReset(): PendingReset | null {
  try {
    const raw = sessionStorage.getItem(RESET_KEY);
    if (!raw) return null;
    const reset = JSON.parse(raw) as PendingReset;
    return Date.now() - reset.at < RESET_VALID_MS ? reset : null;
  } catch {
    return null;
  }
}

function clearPendingReset(): void {
  sessionStorage.removeItem(RESET_KEY);
}

export default function ConnectPage() {
  const { bluetooth, connectedEquipment, setBluetoothState, setConnectedEquipment } = useAppStore();
  const { isScanning, connectionError, setScanning, setConnectionError } = useEquipmentStore();
  const [pendingReset, setPendingReset] = useState<PendingReset | null>(readPendingReset);
  const [selectedDeviceType, setSelectedDeviceType] = useState<EquipmentType>(
    () => readPendingReset()?.equipmentType ?? 'bike'
  );
  const [connectStatus, setConnectStatus] = useState<string>('');
  const [logCopied, setLogCopied] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  // Countdown while the device drops the previous link after a reset reload
  const resetReadyAt = pendingReset ? pendingReset.at + RESET_WAIT_MS : 0;
  const resetSecondsLeft = Math.max(0, Math.ceil((resetReadyAt - now) / 1000));
  useEffect(() => {
    if (!resetReadyAt) return;
    const timer = window.setInterval(() => {
      const t = Date.now();
      setNow(t);
      if (t >= resetReadyAt) window.clearInterval(timer);
    }, 250);
    return () => window.clearInterval(timer);
  }, [resetReadyAt]);

  const handleCopyLog = async () => {
    const text = bleLog.dump() || '(log is empty)';
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // Clipboard API unavailable: fall back to a prompt the user can copy from
      window.prompt('Copy the BLE log:', text);
    }
    setLogCopied(true);
    setTimeout(() => setLogCopied(false), 2000);
  };

  const handleConnect = async () => {
    if (!('bluetooth' in navigator)) {
      setConnectionError('Bluetooth is not supported in this browser');
      return;
    }

    setScanning(true);
    setConnectionError(undefined);
    setConnectStatus('Waiting for device selection...');

    try {
      const equipmentProfile = await deviceManager.connectToEquipment(selectedDeviceType, setConnectStatus);

      // Update app state
      setConnectedEquipment(equipmentProfile);
      setBluetoothState({
        isConnected: true,
        deviceId: equipmentProfile.id,
        deviceName: equipmentProfile.name,
        lastConnected: Date.now()
      });

      console.log('Connected to device:', equipmentProfile.name);
      clearPendingReset();
      setPendingReset(null);

    } catch (error) {
      console.error('Connection failed:', error);

      if (error instanceof BleLinkStuckError) {
        if (!readPendingReset()) {
          // First time: reload the page to fully release the Bluetooth link
          const reset: PendingReset = { equipmentType: selectedDeviceType, at: Date.now() };
          sessionStorage.setItem(RESET_KEY, JSON.stringify(reset));
          bleLog.warn('Bluetooth link stuck: reloading the page to release it');
          setConnectStatus('Resetting Bluetooth link...');
          window.location.reload();
          return;
        }
        // Already reset once and still stuck: don't loop, ask the user to reset the hardware
        clearPendingReset();
        setPendingReset(null);
        setConnectionError(
          'The bike still did not respond after resetting the Bluetooth link. ' +
          "Turn the bike off and on, switch your phone's Bluetooth off and on, then try again."
        );
        return;
      }

      setConnectionError(error instanceof Error ? error.message : 'Connection failed');
    } finally {
      setScanning(false);
      setConnectStatus('');
    }
  };

  const handleDisconnect = async () => {
    try {
      await deviceManager.disconnect();
      setConnectedEquipment(undefined);
      setBluetoothState({
        isConnected: false,
        deviceId: undefined,
        deviceName: undefined
      });
    } catch (error) {
      console.error('Disconnect failed:', error);
    }
  };

  const deviceTypes = [
    {
      id: 'bike' as const,
      name: 'Indoor Bike',
      icon: '🚴',
      description: 'Training Bike 900, Challenge Bike'
    },
    {
      id: 'treadmill' as const,
      name: 'Treadmill',
      icon: '🏃',
      description: 'Run100E, W900, T900D'
    },
    {
      id: 'rower' as const,
      name: 'Rowing Machine',
      icon: '🚣',
      description: 'WoodRower, Training Rower 900'
    }
  ];

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="text-center">
        <h2 className="text-2xl font-bold text-gray-900 mb-2">
          Connect Equipment
        </h2>
        <p className="text-gray-600">
          Connect your Domyos equipment via Bluetooth
        </p>
      </div>

      {/* Connection Status */}
      {bluetooth.isConnected && connectedEquipment ? (
        <div className="bg-green-50 border border-green-200 rounded-xl p-4">
          <div className="flex items-center justify-between">
            <div>
              <h3 className="font-semibold text-green-900">
                ✅ Connected
              </h3>
              <p className="text-green-700 mt-1">
                {connectedEquipment.name}
              </p>
              <p className="text-sm text-green-600 mt-1">
                {connectedEquipment.type.charAt(0).toUpperCase() + connectedEquipment.type.slice(1)}
              </p>
            </div>
            <button
              onClick={handleDisconnect}
              className="bg-red-600 text-white px-4 py-2 rounded-lg hover:bg-red-700 transition-colors"
            >
              Disconnect
            </button>
          </div>
        </div>
      ) : (
        <>
          {/* Device Type Selection */}
          <div>
            <h3 className="text-lg font-semibold text-gray-900 mb-4">
              Select Equipment Type
            </h3>
            <div className="space-y-3">
              {deviceTypes.map((type) => (
                <button
                  key={type.id}
                  onClick={() => setSelectedDeviceType(type.id)}
                  className={`w-full p-4 rounded-xl border-2 text-left transition-colors ${
                    selectedDeviceType === type.id
                      ? 'border-blue-500 bg-blue-50'
                      : 'border-gray-200 bg-white hover:border-gray-300'
                  }`}
                >
                  <div className="flex items-center space-x-3">
                    <span className="text-2xl">{type.icon}</span>
                    <div>
                      <h4 className="font-semibold text-gray-900">
                        {type.name}
                      </h4>
                      <p className="text-sm text-gray-600">
                        {type.description}
                      </p>
                    </div>
                  </div>
                </button>
              ))}
            </div>
          </div>

          {/* Shown after an automatic reset reload */}
          {pendingReset && !isScanning && (
            <div className="bg-amber-50 border border-amber-200 rounded-xl p-4 text-sm text-amber-900">
              The bike didn't respond, so the Bluetooth link was reset.{' '}
              {resetSecondsLeft > 0
                ? 'Please wait a moment...'
                : <>Tap <strong>Connect</strong> and select your bike again.</>}
            </div>
          )}

          {/* Connect Button */}
          <div>
            <button
              onClick={handleConnect}
              disabled={isScanning || resetSecondsLeft > 0}
              className="w-full bg-blue-600 text-white py-4 px-6 rounded-xl font-semibold hover:bg-blue-700 disabled:bg-gray-400 disabled:cursor-not-allowed transition-colors"
            >
              {isScanning ? (
                <div className="flex items-center justify-center space-x-2">
                  <div className="w-5 h-5 border-2 border-white border-t-transparent rounded-full animate-spin"></div>
                  <span>{connectStatus || 'Scanning for devices...'}</span>
                </div>
              ) : resetSecondsLeft > 0 ? (
                `Resetting Bluetooth link... ${resetSecondsLeft}s`
              ) : (
                `Connect ${selectedDeviceType.charAt(0).toUpperCase() + selectedDeviceType.slice(1)}`
              )}
            </button>
          </div>
        </>
      )}

      {/* Error Display */}
      {connectionError && (
        <div className="bg-red-50 border border-red-200 rounded-xl p-4">
          <h3 className="font-semibold text-red-900 mb-2">
            Connection Error
          </h3>
          <p className="text-red-700 text-sm">
            {connectionError}
          </p>
        </div>
      )}

      {/* Instructions */}
      <div className="bg-gray-50 rounded-xl p-4">
        <h3 className="font-semibold text-gray-900 mb-3">
          Connection Instructions
        </h3>
        <ol className="text-sm text-gray-700 space-y-2">
          <li className="flex items-start space-x-2">
            <span className="bg-blue-600 text-white text-xs rounded-full w-5 h-5 flex items-center justify-center flex-shrink-0 mt-0.5">1</span>
            <span>Make sure your Domyos equipment is powered on</span>
          </li>
          <li className="flex items-start space-x-2">
            <span className="bg-blue-600 text-white text-xs rounded-full w-5 h-5 flex items-center justify-center flex-shrink-0 mt-0.5">2</span>
            <span>Enable Bluetooth on your device</span>
          </li>
          <li className="flex items-start space-x-2">
            <span className="bg-blue-600 text-white text-xs rounded-full w-5 h-5 flex items-center justify-center flex-shrink-0 mt-0.5">3</span>
            <span>Select the correct equipment type above</span>
          </li>
          <li className="flex items-start space-x-2">
            <span className="bg-blue-600 text-white text-xs rounded-full w-5 h-5 flex items-center justify-center flex-shrink-0 mt-0.5">4</span>
            <span>Tap "Connect" and select your device</span>
          </li>
        </ol>
      </div>

      {/* Bluetooth debug log */}
      <div className="flex space-x-3">
        <button
          onClick={handleCopyLog}
          className="flex-1 bg-gray-100 text-gray-800 py-2 px-4 rounded-lg text-sm hover:bg-gray-200 transition-colors"
        >
          {logCopied ? 'Copied!' : 'Copy Bluetooth debug log'}
        </button>
        <button
          onClick={() => bleLog.clear()}
          className="bg-gray-100 text-gray-800 py-2 px-4 rounded-lg text-sm hover:bg-gray-200 transition-colors"
        >
          Clear log
        </button>
      </div>

      {/* Supported Equipment */}
      <div className="bg-white border border-gray-200 rounded-xl p-4">
        <h3 className="font-semibold text-gray-900 mb-3">
          Supported Equipment
        </h3>
        <div className="text-sm text-gray-700 space-y-1">
          <p><strong>Bikes:</strong> Training Bike 900, Challenge Bike</p>
          <p><strong>Treadmills:</strong> Run100E, W900, T900D, RUN500</p>
          <p><strong>Rowers:</strong> WoodRower, Training Rower 900</p>
          <p><strong>Ellipticals:</strong> EL520, EL540</p>
        </div>
      </div>
    </div>
  );
}