const serviceUUID = "55555555-1234-5678-1234-56789abcdef5";
const characteristicUUID = "55555555-1234-5678-1234-56789abcdef4";

let lightChar;
const el = document.getElementById("status");

const connect = async () => {
  try {
    const device = await navigator.bluetooth.requestDevice({
      filters: [{ acceptAllDevices: true, services: [serviceUUID] }],
    });
    const server = await device.gatt.connect();
    const svc = await server.getPrimaryService(serviceUUID);
    lightChar = await svc.getCharacteristic(characteristicUUID);
    el.textContent = "Success";
  } catch (e) {
    el.textContent = e.message;
  }
};

const lightPixel = async () => {
  if (lightChar == null) {
    el.textContent = "Not Connected";
    return;
  }
  await lightChar.writeValueWithResponse(new Uint8Array([0x00, 0x00, 0x01]));
};
