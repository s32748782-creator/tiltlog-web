// Web Bluetooth link to the USR tiltmeter. Follows the original Android sequence:
// link code 200 ms after the channels are chosen, notifications 200 ms later,
// then Modbus commands 600 ms apart (MainActivity / OperationPanelActivity).
import { CMD, FrameAssembler, bytesToHex, decodeCoefficientFields, decodeSerial, decodeRealData } from './protocol.js';
import { decodeField } from './codec.js';

export const SERVICE_UUID = '0003cdd0-0000-1000-8000-00805f9b0131';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function describe(p) {
  const out = [];
  if (p.read) out.push('Read');
  if (p.write) out.push('Write');
  if (p.writeWithoutResponse) out.push('WriteNoResp');
  if (p.notify) out.push('Notify');
  if (p.indicate) out.push('Indicate');
  return out.join(' & ') || '—';
}

export class TiltLink {
  /**
   * @param {{log?: (line: string) => void, onState?: (state: string, info: string) => void}} handlers
   */
  constructor({ log = () => {}, onState = () => {} } = {}) {
    this.log = log;
    this.onState = onState;
    this.trace = false;          // log every packet while true
    this.linkCode = '123456';
    this.device = null;
    this.notifyChar = null;
    this.writeChar = null;
    this.connected = false;
    this.initialized = false;    // coefficients and serial number have been asked for
    this.useWithResponse = false;
    this.assembler = new FrameAssembler();
    this.pending = null;         // { ok(frame), fail(err) } for the request in flight
    this.queue = Promise.resolve();
    this.serial = null;
    this.coefficients = null;    // { a: [A1..A4], b: [B1..B4] }
    this.coefficientTexts = null;
  }

  static supported() {
    return typeof navigator !== 'undefined' && !!navigator.bluetooth;
  }

  /** Must be called from a click (the browser shows its device chooser). */
  async connect({ showAll = false } = {}) {
    if (this.device) this.disconnect();
    // Never carry values of the previous instrument over to the next one.
    this.serial = null;
    this.coefficients = null;
    this.coefficientTexts = null;
    const optionalServices = [SERVICE_UUID];
    const options = showAll
      ? { acceptAllDevices: true, optionalServices }
      : { filters: [{ namePrefix: 'BL2' }], optionalServices };
    this.onState('connecting', '');
    const device = await navigator.bluetooth.requestDevice(options);
    this.device = device;
    device.addEventListener('gattserverdisconnected', () => this.handleDisconnect());
    this.log(`選擇裝置 ${device.name || '未命名'}（${device.id.slice(0, 8)}）`);
    this.onState('connecting', device.name || '儀器');
    await this.setup();
  }

  async setup() {
    try {
      const server = await this.device.gatt.connect();
      this.log('已建立連線，尋找服務…');
      const service = await server.getPrimaryService(SERVICE_UUID);
      const chars = await service.getCharacteristics();
      chars.forEach((c) => this.log(`  ${c.uuid}：${describe(c.properties)}`));
      this.notifyChar = chars.find((c) => c.properties.notify || c.properties.indicate) || null;
      this.writeChar = chars.find((c) => c.properties.write || c.properties.writeWithoutResponse) || null;
      if (!this.notifyChar || !this.writeChar) throw new Error('找不到儀器的讀寫通道');
      this.log(`使用通知 ${this.notifyChar.uuid}、寫入 ${this.writeChar.uuid}`);

      this.trace = true;
      await sleep(200);
      await this.sendLinkCode();
      await sleep(200);
      this.notifyChar.addEventListener('characteristicvaluechanged', (e) => {
        const v = e.target.value;
        this.onBytes(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
      });
      await this.notifyChar.startNotifications();
      this.log('通知已啟用');
      this.connected = true;
      this.onState('ready', this.device.name || '儀器');

      await sleep(600);
      this.coefficients = await this.tryRead('校正係數', () => this.readCoefficients());
      if (this.coefficients) this.log('校正係數已讀取');
      await sleep(600);
      this.serial = await this.readSerial();

      // Like the original: if the instrument answered nothing, try the other write type once.
      if (!this.serial && !this.coefficients && this.writeChar.properties.write && this.writeChar.properties.writeWithoutResponse) {
        this.useWithResponse = !this.useWithResponse;
        this.log(`沒有回應，改用${this.useWithResponse ? '有回應寫入' : '無回應寫入'}並重送連線密碼`);
        await this.sendLinkCode();
        await sleep(400);
        this.coefficients = await this.tryRead('校正係數', () => this.readCoefficients());
        this.serial = await this.readSerial();
      }
      this.log(this.serial ? `SN ${this.serial}` : '讀不到 SN（儀器沒有回應指令）');
      this.trace = false;
      this.initialized = this.connected;
    } catch (e) {
      this.log(`連線失敗：${e.message}`);
      this.disconnect();
      throw e;
    }
  }

  async tryRead(label, fn) {
    try {
      return await fn();
    } catch (e) {
      this.log(`${label}讀取失敗：${e.message}`);
      return null;
    }
  }

  /** Sends one command and resolves with the next complete reply frame. Requests run one at a time. */
  request(bytes, timeout = 1000) {
    const p = this.queue.then(() => this.sendAndWait(bytes, timeout));
    this.queue = p.catch(() => {});
    return p;
  }

  sendAndWait(bytes, timeout) {
    return new Promise((resolve, reject) => {
      if (!this.connected || !this.writeChar) {
        reject(new Error('尚未連線'));
        return;
      }
      this.assembler.reset();
      const timer = setTimeout(() => {
        this.pending = null;
        reject(new Error('儀器沒有回應'));
      }, timeout);
      this.pending = {
        ok: (frame) => {
          clearTimeout(timer);
          resolve(frame);
        },
        fail: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      };
      this.writeBytes(bytes).catch((err) => {
        clearTimeout(timer);
        this.pending = null;
        reject(err);
      });
    });
  }

  /** Android writes without response unless told otherwise; we do the same by default. */
  async writeBytes(bytes) {
    const data = Uint8Array.from(bytes);
    if (this.trace) this.log(`送出：${bytesToHex(data)}`);
    const w = this.writeChar;
    const p = w.properties;
    if (p.writeWithoutResponse && !(this.useWithResponse && p.write)) {
      await w.writeValueWithoutResponse(data);
    } else {
      await w.writeValueWithResponse(data);
    }
  }

  async sendLinkCode() {
    const bytes = new TextEncoder().encode(this.linkCode);
    await this.writeBytes(bytes);
    this.log(`已送出連線密碼「${this.linkCode}」：${bytesToHex(bytes)}`);
  }

  onBytes(bytes) {
    if (this.trace) this.log(`收到：${bytesToHex(bytes)}`);
    const frame = this.assembler.feed(bytes);
    if (frame && this.pending) {
      const p = this.pending;
      this.pending = null;
      p.ok(frame);
    }
  }

  async readSerial() {
    for (let i = 0; i < 2; i++) {
      try {
        const frame = await this.request(CMD.serial, 1200);
        const s = decodeSerial(frame);
        if (s) return s;
      } catch (e) {
        this.log(`SN 讀取：${e.message}`);
      }
      await sleep(300);
    }
    return null;
  }

  /** Part 1 (A1..A4, B1) and part 2 (B2..B4), 600 ms apart, as in OperationPanelActivity. */
  async readCoefficients() {
    const f1 = await this.request(CMD.coeffFirst, 1500);
    await sleep(600);
    const f2 = await this.request(CMD.coeffSecond, 1500);
    const fields = [...(decodeCoefficientFields(f1, 5) || []), ...(decodeCoefficientFields(f2, 3) || [])];
    if (fields.length !== 8) throw new Error('校正係數回覆格式不對');
    const decoded = fields.map(decodeField);
    if (decoded.some((d) => !d)) throw new Error('校正係數無法解讀');
    this.coefficientTexts = decoded.map((d) => d.text);
    this.coefficients = {
      a: decoded.slice(0, 4).map((d) => d.value),
      b: decoded.slice(4).map((d) => d.value),
    };
    return this.coefficients;
  }

  get writeTypeLabel() {
    return this.useWithResponse ? '有回應寫入' : '無回應寫入（同原版）';
  }

  toggleWriteType() {
    this.useWithResponse = !this.useWithResponse;
    this.log(`改用${this.writeTypeLabel}`);
  }

  /** Sends the serial-number and real-data commands and logs every packet both ways. */
  async communicationTest() {
    if (!this.connected) {
      this.log('通訊測試：尚未連線');
      return;
    }
    const previous = this.trace;
    this.trace = true;
    this.log(`通訊測試開始（${this.writeTypeLabel}）`);
    try {
      const f = await this.request(CMD.serial, 1500);
      this.log(`SN 回覆：${decodeSerial(f) ?? bytesToHex(f)}`);
    } catch (e) {
      this.log(`SN 指令：${e.message}`);
    }
    try {
      const d = decodeRealData(await this.request(CMD.realData, 1500));
      this.log(d
        ? `即時讀值：A ${d.angleA.toFixed(5)}  B ${d.angleB.toFixed(5)}  溫度 ${d.tempA.toFixed(1)} / ${d.tempB.toFixed(1)}`
        : '即時讀值無法解讀');
    } catch (e) {
      this.log(`即時讀值指令：${e.message}`);
    }
    this.trace = previous;
  }

  handleDisconnect() {
    const was = this.connected;
    this.connected = false;
    this.initialized = false;
    if (this.pending) {
      const p = this.pending;
      this.pending = null;
      p.fail(new Error('儀器已斷線'));
    }
    this.notifyChar = null;
    this.writeChar = null;
    this.onState('idle', '');
    if (was) this.log('連線中斷');
  }

  disconnect() {
    if (this.device?.gatt?.connected) this.device.gatt.disconnect();
    this.handleDisconnect();
  }
}
