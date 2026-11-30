import {
  Connection,
  Device,
  POE_CLASSES,
  POWER_SUPPLIES,
  PoeClass,
  PowerSupply,
  SimFix,
  SimIssue,
} from '../types/device.types';

/**
 * Электропитание схемы: от чего питается каждое устройство, включено ли оно,
 * сколько потребляет и не перегружены ли блоки розеток, ИБП и бюджеты PoE.
 *
 * Модель:
 *  - вход питания (порт pwr_in) без кабеля — устройство включено в розетку
 *    своего помещения, она всегда под напряжением; кабелем вход подключается к
 *    розетке блока розеток (PDU), секвенсора, ИБП или к проходному выходу
 *    питания соседнего прибора (powerCON у световых приборов);
 *  - у устройства есть выключатель (power_on); у блока розеток — общий, у
 *    управляемого блока — ещё и у каждой розетки (outlet:<порт>);
 *  - PoE даёт коммутатор с PoE или инжектор: стандарт порта (af/at/bt) должен быть
 *    не ниже класса устройства, сумма потребления — в пределах бюджета коммутатора
 *    (лишние устройства по порядку портов не включаются, как у реальных коммутаторов);
 *  - приёмник HDBaseT питается по кабелю от передатчика (PoH), аудиоинтерфейс — по USB
 *    от компьютера, конденсаторный микрофон — фантомным +48 В от входа микшера;
 *  - ИБП без сети на входе работает от батареи: время — по запасу энергии батареи.
 *
 * Потребление — ориентировочное (из каталога, меняется в свойствах устройства):
 * типичное (у усилителей и активных АС — при 1/8 мощности) и наибольшее.
 * Ток — при 230 В и cos φ ≈ 0,9; тепловыделение принято равным потреблению.
 */

export const MAINS_VOLTAGE = 230;
/** Коэффициент мощности для оценки тока. */
export const POWER_FACTOR = 0.9;
export const BTU_PER_WATT = 3.412;
/** Доля номинала, после которой запас считается недостаточным. */
const HEADROOM = 0.8;
/** Предел проходного выхода питания светового прибора (powerCON TRUE1), А. */
const LINK_MAX_A = 10;

/** Мощность порта PoE: у источника (коммутатора) и у устройства после потерь в кабеле, Вт. */
export const POE_PSE_W: Record<PoeClass, number> = { af: 15.4, at: 30, bt3: 60, bt4: 90 };
export const POE_PD_W: Record<PoeClass, number> = { af: 12.95, at: 25.5, bt3: 51, bt4: 71.3 };
const POE_RANK: Record<PoeClass, number> = { af: 1, at: 2, bt3: 3, bt4: 4 };
export const POE_LABEL: Record<PoeClass, string> = {
  af: 'PoE (802.3af)',
  at: 'PoE+ (802.3at)',
  bt3: 'PoE++ (802.3bt, тип 3)',
  bt4: 'PoE++ (802.3bt, тип 4)',
};
export const POE_SHORT: Record<PoeClass, string> = { af: 'PoE', at: 'PoE+', bt3: 'PoE++', bt4: 'PoE++ 90' };

export const SUPPLY_LABEL: Record<PowerSupply, string> = {
  mains: 'сеть ~230 В',
  adapter: 'блок питания',
  poe: 'PoE',
  phantom: 'фантомное +48 В',
  usb: 'USB',
  poh: 'по HDBaseT (PoH)',
  battery: 'батарея',
};

/** Распределители питания: розетки — порты pwr_out. */
const DISTRIBUTORS = new Set(['pdu', 'power_sequencer', 'ups', 'power_panel']);
/** Номинал автомата групповой линии щита по умолчанию, А. */
export const DEFAULT_BREAKER_A = 16;

/** Откуда приходит питание. */
export type PowerFeed =
  | { kind: 'socket' }
  | { kind: 'outlet'; device: string; port: string }
  | { kind: 'poe'; device: string; port: string }
  | { kind: 'poh'; device: string }
  | { kind: 'usb'; device: string }
  | { kind: 'phantom' }
  | { kind: 'battery' };

export interface DevicePower {
  /** Способ питания (с учётом выбранного источника); null — питание не нужно. */
  supply: PowerSupply | null;
  /** Положение выключателя (у устройств без выключателя — true). */
  switchedOn: boolean;
  /** Устройство работает: питание есть и оно включено. У устройств без питания — true. */
  powered: boolean;
  /** Работает от батареи: сеть пропала (ноутбук, ИБП). */
  onBattery?: boolean;
  feed?: PowerFeed;
  /** Почему питания нет — для подсказки и пометки на схеме. */
  reason?: string;
  fix?: SimFix;
  /** Собственное потребление сейчас, Вт (0 — выключено или без питания). */
  watts: number;
  /** Наибольшее собственное потребление, Вт (установленная мощность). */
  wattsMax: number;
  /** Сколько это устройство отдаёт другим (PoE, PoH, USB), Вт — входит в его нагрузку на сеть. */
  delivered: number;
  poeClass?: PoeClass;
}

/** Групповая линия щита: автомат и нагрузка. */
export interface PanelLine {
  port: string;
  /** Обозначение автомата: QF1… */
  label: string;
  watts: number;
  wattsMax: number;
  breakerA: number;
  /** Автомат сработал от перегрузки — линия обесточена. */
  tripped: boolean;
}

export interface SourceLoad {
  device: string;
  kind: 'pdu' | 'power_sequencer' | 'ups' | 'power_panel';
  /** Нагрузка сейчас и наибольшая, Вт. */
  watts: number;
  wattsMax: number;
  /** Номинал: блок розеток — ток автомата × 230 В, ИБП — активная мощность. */
  ratingW: number;
  outletsUsed: number;
  outletsTotal: number;
  onBattery?: boolean;
  /** Время работы от батареи при текущей нагрузке, мин. */
  runtimeMin?: number;
  /** Щит: групповые линии. */
  lines?: PanelLine[];
}

export interface PoeLoad {
  device: string;
  /** Потребление устройств PoE сейчас и наибольшее, Вт. */
  watts: number;
  wattsMax: number;
  budgetW: number;
  standard: PoeClass;
  /** Сколько устройств питается от этого источника PoE. */
  ports: number;
}

export interface PowerTotals {
  /** Потребление сейчас, Вт. */
  watts: number;
  /** Установленная мощность (сумма наибольших), Вт. */
  wattsMax: number;
  /** Ток при текущем потреблении, А. */
  amps: number;
  /** Тепловыделение, БТЕ/ч (по текущему потреблению). */
  btu: number;
  /** Устройств, которым нужно питание; из них без питания или выключено. */
  devices: number;
  unpowered: number;
}

export interface PowerAnalysis {
  devices: Record<string, DevicePower>;
  sources: SourceLoad[];
  poe: PoeLoad[];
  errors: SimIssue[];
  warnings: SimIssue[];
}

const num = (v: unknown, fallback: number) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
const isSupply = (v: unknown): v is PowerSupply => typeof v === 'string' && (POWER_SUPPLIES as readonly string[]).includes(v);
const isPoeClass = (v: unknown): v is PoeClass => typeof v === 'string' && (POE_CLASSES as readonly string[]).includes(v);
const round1 = (x: number) => Math.round(x * 10) / 10;

export const ampsOf = (watts: number) => round1(watts / (MAINS_VOLTAGE * POWER_FACTOR));
export const btuOf = (watts: number) => Math.round(watts * BTU_PER_WATT);

/** Подпись устройства в сообщениях: обозначение (AMP-01), иначе модель. */
const nameOf = (d: Device) => d.tag ?? d.model;
const portTitle = (id: string) => {
  const m = /^pwr_out_(\d+)$/.exec(id);
  return m ? `розетка ${m[1]}` : id.replace(/_/g, ' ').toUpperCase();
};
/** Выход распределителя в сообщениях: «розетка 3 «PDU-01»» или «автомат QF3 «ЩР-01»». */
function outletName(d: Device, portId: string): { name: string; off: string } {
  if (d.type === 'power_panel') {
    const label = d.ports.find((p) => p.id === portId)?.label ?? portTitle(portId);
    return { name: `автомат ${label} «${nameOf(d)}»`, off: 'выключен' };
  }
  return { name: `${portTitle(portId)} «${nameOf(d)}»`, off: 'выключена' };
}
const outletKey = (device: string, port: string) => `${device}\u0000${port}`;
/** Номинал автомата линии щита, А. */
export const breakerOf = (panel: Device, portId: string) => num(panel.properties?.[`breaker:${portId}`], DEFAULT_BREAKER_A);

/** Способ питания устройства: выбранный источник, если их два, иначе из каталога (у старых файлов — по признакам). */
export function powerSupplyOf(d: Device): PowerSupply | null {
  const base = d.specs?.power_supply;
  if (isSupply(base)) {
    const chosen = d.properties?.power_source;
    const options = d.specs?.power_source_options;
    if (isSupply(chosen) && (!Array.isArray(options) || options.includes(chosen))) return chosen;
    return base;
  }
  if (d.specs?.requires_poe || d.properties?.requires_poe) return 'poe';
  if (d.specs?.requires_phantom) return 'phantom';
  return null;
}

/** Класс PoE устройства (у старых файлов без класса — 802.3af). */
export function poeClassOf(d: Device): PoeClass {
  return isPoeClass(d.specs?.poe_class) ? d.specs!.poe_class as PoeClass : 'af';
}

/** Стандарт PoE коммутатора или инжектора (у старых файлов — PoE+). */
export function poeStandardOf(d: Device): PoeClass {
  return isPoeClass(d.specs?.poe_standard) ? d.specs!.poe_standard as PoeClass : 'at';
}

/** Подаёт ли порт устройства питание PoE (без учёта того, включено ли само устройство). */
export function isPoeSourcePort(d: Device, portId: string): boolean {
  // У «голого» устройства без описания портов (ручные тесты, старые файлы) годится любой порт
  if (d.type === 'network_switch') return d.properties?.poe === true && (d.ports.length === 0 || d.ports.some((p) => p.id === portId));
  if (d.type === 'poe_injector') return portId === 'eth_poe';
  return false;
}

/** Бюджет PoE источника, Вт: у коммутатора — свойство poe_budget_w, у старых файлов — без ограничения. */
export function poeBudgetOf(d: Device): number {
  return num(d.properties?.poe_budget_w, Infinity);
}

/** Фантомное питание на этот вход: свой переключатель входа или общий +48V устройства. */
export function phantomOn(receiver: Device, portId: string): boolean {
  const perPort = receiver.properties?.[`phantom:${portId}`];
  const deviceWide = receiver.properties?.phantom_power;
  return perPort === true || (perPort === undefined && deviceWide === true);
}

export function isPowerPort(d: Device | undefined, portId: string): boolean {
  return d?.ports.find((p) => p.id === portId)?.signal_type === 'mains';
}

/** Кабель питания (сетевой), а не сигнальный. */
export function isPowerConnection(byId: Record<string, Device>, c: Connection): boolean {
  return c.cable_type === 'power' || isPowerPort(byId[c.from.device], c.from.port) || isPowerPort(byId[c.to.device], c.to.port);
}

/** Есть ли у устройства выключатель питания. */
export const hasPowerSwitch = (d: Device) => typeof d.properties?.power_on === 'boolean';

/**
 * Расчёт в два прохода: сначала нагрузки линий щитов, затем — с отключёнными
 * автоматами перегруженных линий (всё, что от них питается, обесточено).
 */
export function analyzePower(devices: Device[], connections: Connection[]): PowerAnalysis {
  const first = analyzeOnce(devices, connections, new Set());
  const trips = first.sources.flatMap((s) =>
    (s.lines ?? []).filter((l) => l.watts > l.breakerA * MAINS_VOLTAGE).map((l) => ({ panel: s.device, line: l }))
  );
  if (trips.length === 0) return first;
  const second = analyzeOnce(devices, connections, new Set(trips.map((t) => outletKey(t.panel, t.line.port))));
  for (const { panel, line } of trips) {
    // Показываем нагрузку, от которой сработал автомат
    const shown = second.sources.find((x) => x.device === panel)?.lines?.find((l) => l.port === line.port);
    if (shown) Object.assign(shown, { watts: line.watts, wattsMax: line.wattsMax });
    const d = devices.find((x) => x.id === panel)!;
    second.errors.unshift({
      type: 'breaker_trip',
      device: panel,
      message: `Сработал автомат ${line.label} «${nameOf(d)}»: нагрузка линии ${round1(line.watts)} Вт (${ampsOf(line.watts)} А) больше ${line.breakerA} А — всё, что питается от этой линии, обесточено; разнесите нагрузку по разным линиям`,
      severity: 'high',
    });
  }
  return second;
}

function analyzeOnce(devices: Device[], connections: Connection[], tripped: Set<string>): PowerAnalysis {
  const byId: Record<string, Device> = Object.create(null);
  for (const d of devices) byId[d.id] = d;

  // Индексы кабелей: что подключено к каждому порту
  const atPort = new Map<string, Connection[]>();
  const key = (device: string, port: string) => `${device}\u0000${port}`;
  const addAt = (device: string, port: string, c: Connection) => {
    const k = key(device, port);
    const list = atPort.get(k);
    if (list) list.push(c);
    else atPort.set(k, [c]);
  };
  for (const c of connections) {
    addAt(c.from.device, c.from.port, c);
    addAt(c.to.device, c.to.port, c);
  }
  const cablesAt = (device: string, port: string) => atPort.get(key(device, port)) ?? [];
  const other = (c: Connection, deviceId: string) =>
    c.from.device === deviceId ? { device: c.to.device, port: c.to.port } : { device: c.from.device, port: c.from.port };

  const result: Record<string, DevicePower> = Object.create(null);
  const resolving = new Set<string>();
  /** Розетки, отключённые бюджетом PoE (устройство → причина). */
  const poeDropped = new Map<string, string>();

  const switchedOn = (d: Device) => d.properties?.power_on !== false;
  const turnOn = (d: Device): SimFix => ({
    kind: 'set_property',
    label: `Включить питание «${nameOf(d)}»`,
    device: d.id,
    property: 'power_on',
    value: true,
  });

  /** Есть ли напряжение на входе питания устройства (без учёта его выключателя). */
  const mainsAtInput = (d: Device): { live: boolean; feed: PowerFeed; reason?: string; fix?: SimFix } => {
    const input = d.ports.find((p) => p.signal_type === 'mains' && p.direction === 'input');
    const cable = input ? cablesAt(d.id, input.id).find((c) => c.to.device === d.id) : undefined;
    if (!cable) return { live: true, feed: { kind: 'socket' } };
    const up = byId[cable.from.device];
    const feed: PowerFeed = { kind: 'outlet', device: cable.from.device, port: cable.from.port };
    if (!up) return { live: false, feed, reason: 'кабель питания ведёт к несуществующему устройству' };
    // Проходной выход питания (powerCON THRU): напряжение есть, если оно есть на входе прибора
    if (!DISTRIBUTORS.has(up.type)) {
      if (resolving.has(up.id)) return { live: false, feed, reason: 'кабели питания замкнуты в кольцо' };
      resolving.add(up.id);
      const upstream = mainsAtInput(up);
      resolving.delete(up.id);
      return upstream.live
        ? { live: true, feed }
        : { live: false, feed, reason: `нет напряжения на входе «${nameOf(up)}»: ${upstream.reason}`, fix: upstream.fix };
    }
    const source = resolve(up);
    const { name: where, off } = outletName(up, cable.from.port);
    if (!source.powered) {
      return { live: false, feed, reason: `${where}: ${source.switchedOn ? source.reason : `«${nameOf(up)}» выключен`}`, fix: source.fix };
    }
    if (tripped.has(outletKey(up.id, cable.from.port))) {
      return { live: false, feed, reason: `сработал ${where} — перегрузка линии` };
    }
    if (up.properties?.[`outlet:${cable.from.port}`] === false) {
      return {
        live: false,
        feed,
        reason: `${where} ${off}`,
        fix: { kind: 'set_property', label: `Включить ${where}`, device: up.id, property: `outlet:${cable.from.port}`, value: true },
      };
    }
    return { live: true, feed };
  };

  /** Источник PoE для устройства: первый подключённый порт с PoE (рабочий, с достаточным стандартом). */
  const poeFeed = (d: Device): Partial<DevicePower> & { powered: boolean } => {
    const need = poeClassOf(d);
    const lanPorts = d.ports.filter((p) => p.type === 'cat6' && (p.signal_type === 'network' || p.signal_type === 'digital_audio'));
    const cables =
      d.ports.length === 0
        ? connections.filter((c) => c.from.device === d.id || c.to.device === d.id)
        : lanPorts.flatMap((p) => cablesAt(d.id, p.id));
    const peers = cables.map((c) => other(c, d.id));
    const pse = peers.filter((p) => byId[p.device] && isPoeSourcePort(byId[p.device], p.port));
    if (pse.length === 0) {
      const plainSwitch = peers.map((p) => byId[p.device]).find((x) => x?.type === 'network_switch');
      return {
        powered: false,
        reason: peers.length === 0
          ? 'не подключено к сети — питание PoE не приходит'
          : plainSwitch
            ? `«${nameOf(plainSwitch)}» не подаёт PoE — подключите к коммутатору с PoE или через PoE-инжектор`
            : 'подключённые устройства не подают PoE — подключите к коммутатору с PoE или через PoE-инжектор',
      };
    }
    let lastReason = '';
    for (const p of pse) {
      const src = byId[p.device];
      const s = resolve(src);
      if (!s.powered) {
        lastReason = `источник PoE «${nameOf(src)}» без питания`;
        continue;
      }
      const std = poeStandardOf(src);
      if (POE_RANK[std] < POE_RANK[need]) {
        lastReason = `нужен ${POE_LABEL[need]}, а «${nameOf(src)}» даёт только ${POE_LABEL[std]}`;
        continue;
      }
      return { powered: true, feed: { kind: 'poe', device: src.id, port: p.port } };
    }
    return { powered: false, reason: lastReason };
  };

  /** Питание по HDBaseT от передатчика (PoH). */
  const pohFeed = (d: Device): Partial<DevicePower> & { powered: boolean } => {
    const input = d.ports.find((p) => p.signal_type === 'hdbaset' && p.direction === 'input');
    const cable = input && cablesAt(d.id, input.id).find((c) => c.to.device === d.id);
    const tx = cable && byId[cable.from.device];
    if (!tx) return { powered: false, reason: 'питание по HDBaseT (PoH) приходит от передатчика — подключите вход HDBT' };
    const s = resolve(tx);
    if (!s.powered) return { powered: false, reason: `передатчик «${nameOf(tx)}» без питания — питание по кабелю (PoH) не приходит`, fix: s.fix };
    return { powered: true, feed: { kind: 'poh', device: tx.id } };
  };

  /** Питание по USB от компьютера. */
  const usbFeed = (d: Device): Partial<DevicePower> & { powered: boolean } => {
    const hosts = d.ports
      .filter((p) => p.signal_type === 'usb')
      .flatMap((p) => cablesAt(d.id, p.id).map((c) => byId[other(c, d.id).device]))
      .filter((x): x is Device => !!x && x.type === 'computer');
    for (const host of hosts) {
      if (resolve(host).powered) return { powered: true, feed: { kind: 'usb', device: host.id } };
    }
    return {
      powered: false,
      reason: hosts.length > 0 ? `компьютер «${nameOf(hosts[0])}» без питания` : 'питание по USB — подключите USB к компьютеру',
    };
  };

  /** Фантомное питание: на всех XLR-выходах устройства +48 В включено (и приёмник работает). */
  const phantomFeed = (d: Device): Partial<DevicePower> & { powered: boolean } => {
    const cables = connections.filter((c) => c.from.device === d.id && d.ports.find((p) => p.id === c.from.port)?.type === 'xlr');
    const ok = cables.length > 0 && cables.every((c) => !!byId[c.to.device] && phantomOn(byId[c.to.device], c.to.port));
    return ok ? { powered: true, feed: { kind: 'phantom' } } : { powered: false, reason: 'нет фантомного питания +48 В' };
  };

  function resolve(d: Device): DevicePower {
    const done = result[d.id];
    if (done) return done;
    const supply = powerSupplyOf(d);
    const on = switchedOn(d);
    const watts = num(d.properties?.consumption_w, 0);
    const wattsMax = Math.max(watts, num(d.specs?.consumption_max_w, watts));
    const base = { supply, switchedOn: on, watts: 0, wattsMax, delivered: 0 };
    if (!supply) return (result[d.id] = { ...base, supply: null, powered: true, wattsMax: 0 });
    if (resolving.has(d.id)) return { ...base, powered: false, reason: 'кабели питания замкнуты в кольцо' };
    resolving.add(d.id);
    let state: DevicePower;
    if (!on) {
      state = { ...base, powered: false, reason: `«${nameOf(d)}» выключен`, fix: turnOn(d) };
    } else {
      let feed: Partial<DevicePower> & { powered: boolean };
      if (supply === 'mains' || supply === 'adapter') {
        const m = mainsAtInput(d);
        feed = m.live ? { powered: true, feed: m.feed } : { powered: false, feed: m.feed, reason: m.reason, fix: m.fix };
        // ИБП без сети работает от батареи
        if (d.type === 'ups') {
          const mainsOk = m.live && d.properties?.input_mains !== false;
          if (!mainsOk && num(d.properties?.battery_wh, 0) > 0) feed = { powered: true, onBattery: true, feed: { kind: 'battery' } };
        }
      } else if (supply === 'poe') {
        feed = poeFeed(d);
      } else if (supply === 'poh') {
        feed = pohFeed(d);
      } else if (supply === 'usb') {
        feed = usbFeed(d);
      } else if (supply === 'phantom') {
        feed = phantomFeed(d);
      } else {
        feed = { powered: true, feed: { kind: 'battery' } };
      }
      // Ноутбук, стример и т. п. работают от батареи, когда сети нет
      if (!feed.powered && d.specs?.battery === true) feed = { powered: true, onBattery: true, feed: { kind: 'battery' } };
      state = { ...base, ...feed, watts: feed.powered && !feed.onBattery ? watts : 0 } as DevicePower;
      if (feed.powered && feed.onBattery && d.type === 'ups') state.watts = 0;
      // Устройство от батареи тоже работает, но из сети не потребляет
    }
    if (supply === 'poe') state.poeClass = poeClassOf(d);
    resolving.delete(d.id);
    return (result[d.id] = state);
  }

  for (const d of devices) resolve(d);

  // --- Бюджет PoE: устройства по порядку портов; не уместившиеся в бюджет не включаются ---
  const poeLoads: PoeLoad[] = [];
  const errors: SimIssue[] = [];
  const warnings: SimIssue[] = [];
  for (const src of devices) {
    if (src.type !== 'network_switch' && src.type !== 'poe_injector') continue;
    const fed = src.ports.flatMap((p) =>
      devices.filter((d) => {
        const f = result[d.id].feed;
        return result[d.id].powered && f?.kind === 'poe' && f.device === src.id && f.port === p.id;
      })
    );
    if (fed.length === 0) {
      if (src.type === 'network_switch' && src.properties?.poe === true && Number.isFinite(poeBudgetOf(src))) {
        poeLoads.push({ device: src.id, watts: 0, wattsMax: 0, budgetW: poeBudgetOf(src), standard: poeStandardOf(src), ports: 0 });
      }
      continue;
    }
    const budget = poeBudgetOf(src);
    let allocated = 0;
    const dropped: Device[] = [];
    for (const d of fed) {
      // Коммутатор резервирует мощность по наибольшему потреблению устройства
      const need = result[d.id].wattsMax;
      if (allocated + need > budget + 1e-9) {
        dropped.push(d);
        continue;
      }
      allocated += need;
    }
    for (const d of dropped) {
      poeDropped.set(d.id, src.id);
      result[d.id] = {
        ...result[d.id],
        powered: false,
        watts: 0,
        reason: `бюджет PoE «${nameOf(src)}» исчерпан — устройство не включится`,
      };
    }
    const powered = fed.filter((d) => !poeDropped.has(d.id));
    const watts = powered.reduce((acc, d) => acc + result[d.id].watts, 0);
    const wattsMax = powered.reduce((acc, d) => acc + result[d.id].wattsMax, 0);
    poeLoads.push({ device: src.id, watts: round1(watts), wattsMax: round1(wattsMax), budgetW: budget, standard: poeStandardOf(src), ports: powered.length });
    if (dropped.length > 0) {
      const need = fed.reduce((acc, d) => acc + result[d.id].wattsMax, 0);
      errors.push({
        type: 'poe_budget',
        device: src.id,
        message: `Бюджет PoE «${nameOf(src)}» превышен: устройствам нужно до ${round1(need)} Вт из ${budget} Вт — не включатся: ${dropped.map(nameOf).join(', ')}. Возьмите коммутатор с бóльшим бюджетом PoE или питайте часть устройств от блоков питания или инжекторов`,
        severity: 'high',
      });
    } else if (Number.isFinite(budget) && wattsMax > budget * HEADROOM) {
      warnings.push({
        type: 'poe_headroom',
        device: src.id,
        message: `Бюджет PoE «${nameOf(src)}» почти исчерпан: до ${round1(wattsMax)} Вт из ${budget} Вт (больше ${HEADROOM * 100} %)`,
        severity: 'low',
      });
    }
  }

  // PoE, PoH и USB, отданные другим устройствам, — нагрузка источника на сеть
  for (const d of devices) {
    const f = result[d.id].feed;
    if (result[d.id].powered && (f?.kind === 'poe' || f?.kind === 'poh' || f?.kind === 'usb') && result[f.device]) {
      result[f.device].delivered += result[d.id].watts;
    }
  }

  /** Нагрузка через порт питания: всё, что включено в эту розетку, со всем, что питает оно само. */
  const loadThrough = (device: string, port: string, seen: Set<string>): { watts: number; wattsMax: number } => {
    let watts = 0;
    let wattsMax = 0;
    for (const c of cablesAt(device, port)) {
      if (c.from.device !== device) continue;
      const d = byId[c.to.device];
      if (!d || seen.has(d.id)) continue;
      seen.add(d.id);
      const l = deviceLoad(d, seen);
      watts += l.watts;
      wattsMax += l.wattsMax;
    }
    return { watts, wattsMax };
  };
  /** Полная нагрузка устройства на свой вход питания. */
  function deviceLoad(d: Device, seen: Set<string>): { watts: number; wattsMax: number } {
    const s = result[d.id];
    let watts = s.powered && !s.onBattery ? s.watts + s.delivered : 0;
    // PoE: коммутатор резервирует наибольшее потребление устройств
    let wattsMax = s.wattsMax + poeLoads.filter((p) => p.device === d.id).reduce((acc, p) => acc + p.wattsMax, 0);
    for (const p of d.ports) {
      if (p.signal_type !== 'mains' || p.direction !== 'output') continue;
      const l = loadThrough(d.id, p.id, seen);
      // ИБП от батареи из сети не берёт ничего
      if (!(d.type === 'ups' && s.onBattery)) watts += l.watts;
      wattsMax += l.wattsMax;
    }
    return { watts, wattsMax };
  }

  /** Все устройства, которые питаются через этот выход (с вложенными блоками и цепочками). */
  const downstream = (device: string, port: string): Device[] => {
    const found: Device[] = [];
    const seen = new Set([device]);
    const queue = [{ device, port }];
    while (queue.length) {
      const cur = queue.shift()!;
      for (const c of cablesAt(cur.device, cur.port)) {
        if (c.from.device !== cur.device) continue;
        const d = byId[c.to.device];
        if (!d || seen.has(d.id)) continue;
        seen.add(d.id);
        found.push(d);
        for (const p of d.ports) if (p.signal_type === 'mains' && p.direction === 'output') queue.push({ device: d.id, port: p.id });
      }
    }
    return found;
  };

  // --- Щиты, блоки розеток, секвенсоры, ИБП: нагрузка относительно номинала ---
  const sources: SourceLoad[] = [];
  for (const d of devices) {
    if (!DISTRIBUTORS.has(d.type)) continue;
    const outlets = d.ports.filter((p) => p.signal_type === 'mains' && p.direction === 'output');
    let watts = 0;
    let wattsMax = 0;
    for (const p of outlets) {
      const l = loadThrough(d.id, p.id, new Set([d.id]));
      watts += l.watts;
      wattsMax += l.wattsMax;
    }
    const ups = d.type === 'ups';
    const panel = d.type === 'power_panel';
    const ratingW = ups ? num(d.properties?.rating_w, 0) : num(d.properties?.rating_a, panel ? 40 : 16) * MAINS_VOLTAGE;
    const s = result[d.id];
    const used = outlets.filter((p) => cablesAt(d.id, p.id).some((c) => c.from.device === d.id)).length;
    const entry: SourceLoad = {
      device: d.id,
      kind: d.type as SourceLoad['kind'],
      watts: round1(watts),
      wattsMax: round1(wattsMax),
      ratingW,
      outletsUsed: used,
      outletsTotal: outlets.length,
    };
    if (ups && s.onBattery) {
      entry.onBattery = true;
      const wh = num(d.properties?.battery_wh, 0);
      // КПД инвертора ≈ 0,85; без нагрузки — время не ограничено нагрузкой
      entry.runtimeMin = watts > 0 ? Math.round(((wh * 0.85) / watts) * 60) : undefined;
      if (s.powered) {
        warnings.push({
          type: 'ups_on_battery',
          device: d.id,
          message: `«${nameOf(d)}» работает от батареи (нет сети на входе)${entry.runtimeMin !== undefined ? `: при нагрузке ${round1(watts)} Вт хватит примерно на ${entry.runtimeMin} мин` : ''}`,
          severity: 'low',
          ...(d.properties?.input_mains === false
            ? { fix: { kind: 'set_property', label: `Вернуть сеть на вход «${nameOf(d)}»`, device: d.id, property: 'input_mains', value: true } as SimFix }
            : {}),
        });
      }
    }
    if (panel) {
      entry.lines = outlets.map((p) => {
        const l = loadThrough(d.id, p.id, new Set([d.id]));
        return {
          port: p.id,
          label: p.label ?? portTitle(p.id),
          watts: round1(l.watts),
          wattsMax: round1(l.wattsMax),
          breakerA: breakerOf(d, p.id),
          tripped: tripped.has(outletKey(d.id, p.id)),
        };
      });
      for (const line of entry.lines) {
        if (line.tripped || line.wattsMax <= line.breakerA * MAINS_VOLTAGE) continue;
        warnings.push({
          type: 'breaker_headroom',
          device: d.id,
          message: `Линия ${line.label} «${nameOf(d)}»: при наибольшей нагрузке ${round1(line.wattsMax)} Вт (${ampsOf(line.wattsMax)} А) больше автомата ${line.breakerA} А — на пиках он может сработать`,
          severity: 'low',
        });
      }
      // Звук и свет на одной линии: помехи от диммеров и импульсных блоков питания приборов слышны в колонках
      for (const p of outlets) {
        const fed = downstream(d.id, p.id);
        const audio = fed.find((x) => x.category === 'audio' && powerSupplyOf(x));
        const light = fed.find((x) => x.type === 'light_fixture');
        if (audio && light) {
          warnings.push({
            type: 'mixed_circuit',
            device: d.id,
            message: `На линии ${p.label ?? portTitle(p.id)} «${nameOf(d)}» и звук («${nameOf(audio)}»), и свет («${nameOf(light)}») — помехи от диммеров слышны в колонках; питайте звук и свет от разных линий`,
            severity: 'low',
          });
        }
      }
    }
    sources.push(entry);
    if (ratingW <= 0) continue;
    const what = ups ? 'ИБП' : d.type === 'power_sequencer' ? 'секвенсора' : panel ? 'щита' : 'блока розеток';
    const rated = ups ? `${ratingW} Вт` : `${num(d.properties?.rating_a, panel ? 40 : 16)} А (${ratingW} Вт)`;
    if (watts > ratingW) {
      errors.push({
        type: 'power_overload',
        device: d.id,
        message: `Перегрузка ${what} «${nameOf(d)}»: нагрузка ${round1(watts)} Вт больше номинала ${rated} — ${ups ? 'ИБП отключит нагрузку' : 'сработает автомат'}; разнесите оборудование по разным блокам или линиям`,
        severity: 'high',
      });
    } else if (wattsMax > ratingW * (ups ? HEADROOM : 1)) {
      warnings.push({
        type: 'power_headroom',
        device: d.id,
        message: ups
          ? `ИБП «${nameOf(d)}»: при наибольшей нагрузке ${round1(wattsMax)} Вт запаса нет (больше ${HEADROOM * 100} % от ${ratingW} Вт)`
          : `${panel ? 'Щит' : 'Блок'} «${nameOf(d)}»: при наибольшей нагрузке ${round1(wattsMax)} Вт больше номинала ${rated} — на пиках может сработать ${panel ? 'вводной ' : ''}автомат`,
        severity: 'low',
      });
    }
  }

  // --- Проходной выход питания световых приборов: суммарный ток цепочки ---
  for (const d of devices) {
    if (DISTRIBUTORS.has(d.type)) continue;
    for (const p of d.ports) {
      if (p.signal_type !== 'mains' || p.direction !== 'output') continue;
      const l = loadThrough(d.id, p.id, new Set([d.id]));
      const limitW = LINK_MAX_A * MAINS_VOLTAGE;
      if (l.wattsMax > limitW) {
        warnings.push({
          type: 'power_link_overload',
          device: d.id,
          message: `Через проходной выход питания «${nameOf(d)}» идёт до ${round1(l.wattsMax)} Вт — больше ${LINK_MAX_A} А (${limitW} Вт): начните новую цепочку от отдельной розетки`,
          severity: 'medium',
        });
      }
    }
  }

  // --- Секвенсор: усилители и активные АС включаются после микшеров и процессоров ---
  const AMPS = new Set(['amplifier', 'speaker', 'subwoofer']);
  const PRE = new Set(['mixer', 'dsp', 'audio_interface', 'switcher', 'vc_codec', 'wireless_mic']);
  const outletOf = (d: Device): { seq: string; index: number } | null => {
    const f = result[d.id].feed;
    if (f?.kind !== 'outlet' || byId[f.device]?.type !== 'power_sequencer') return null;
    const m = /_(\d+)$/.exec(f.port);
    return m ? { seq: f.device, index: Number(m[1]) } : null;
  };
  const signalUpstream = (id: string): Set<string> => {
    const found = new Set<string>();
    const queue = [id];
    while (queue.length) {
      const cur = queue.shift()!;
      for (const c of connections) {
        if (c.to.device !== cur || isPowerConnection(byId, c)) continue;
        if (!found.has(c.from.device) && byId[c.from.device]) {
          found.add(c.from.device);
          queue.push(c.from.device);
        }
      }
    }
    return found;
  };
  for (const amp of devices) {
    if (!AMPS.has(amp.type) || !result[amp.id].supply) continue;
    const at = outletOf(amp);
    if (!at) continue;
    const late = [...signalUpstream(amp.id)]
      .map((id) => byId[id])
      .filter((u) => PRE.has(u.type))
      .map((u) => ({ u, o: outletOf(u) }))
      .find(({ o }) => o && o.seq === at.seq && o.index > at.index);
    if (late) {
      warnings.push({
        type: 'power_sequence',
        device: amp.id,
        message: `«${nameOf(amp)}» включается раньше «${nameOf(late.u)}» (розетки ${at.index} и ${late.o!.index} секвенсора «${nameOf(byId[at.seq])}») — при включении в колонках будет хлопок; подключите усилители и активные АС к последним розеткам`,
        severity: 'low',
      });
    }
  }

  // --- Устройства без питания и выключенные ---
  for (const d of devices) {
    const s = result[d.id];
    if (!s.supply || s.supply === 'phantom') continue;
    if (s.powered) {
      if (s.onBattery && d.type !== 'ups') {
        warnings.push({
          type: 'on_battery',
          device: d.id,
          message: `«${nameOf(d)}» работает от батареи: на входе питания нет напряжения (${mainsAtInput(d).reason ?? 'нет сети'})`,
          severity: 'low',
          ...withFix(mainsAtInput(d).fix),
        });
      }
      continue;
    }
    if (!s.switchedOn) {
      warnings.push({ type: 'power_off', device: d.id, message: `«${nameOf(d)}» выключен — сигнал через него не проходит`, severity: 'low', fix: turnOn(d) });
      continue;
    }
    if (poeDropped.has(d.id)) continue;
    // Устройство ни к чему не подключено (стоит на схеме про запас) — тракта через него нет, проверять нечего
    if (!connections.some((c) => c.from.device === d.id || c.to.device === d.id)) continue;
    if (s.supply === 'poe') {
      const canAdapter = Array.isArray(d.specs?.power_source_options) && d.specs!.power_source_options.includes('adapter');
      const classProblem = s.reason?.startsWith('нужен');
      errors.push({
        type: classProblem ? 'poe_class' : 'no_poe',
        device: d.id,
        message: `«${nameOf(d)}» требует питания ${POE_LABEL[poeClassOf(d)]}: ${s.reason}`,
        severity: 'high',
        ...withFix(
          canAdapter && {
            kind: 'set_property',
            label: `Питать «${nameOf(d)}» от блока питания`,
            device: d.id,
            property: 'power_source',
            value: 'adapter',
          }
        ),
      });
      continue;
    }
    errors.push({ type: 'no_power', device: d.id, message: `«${nameOf(d)}» без питания: ${s.reason}`, severity: 'high', ...withFix(s.fix) });
  }

  return { devices: result, sources, poe: poeLoads, errors, warnings };
}

const withFix = (fix: SimFix | null | undefined | false): { fix?: SimFix } => (fix ? { fix } : {});

/** Пометка для тракта сигнала: почему устройство его не пропускает (null — работает). */
export function powerNote(d: Device, p: DevicePower | undefined): string | null {
  if (!p || p.powered || !p.supply || p.supply === 'phantom') return null;
  return p.switchedOn ? `«${nameOf(d)}» без питания` : `«${nameOf(d)}» выключен`;
}

/** Сводка по набору устройств: потребление, установленная мощность, ток, тепло. */
export function powerTotals(devices: Device[], analysis: PowerAnalysis): PowerTotals {
  let watts = 0;
  let wattsMax = 0;
  let count = 0;
  let unpowered = 0;
  for (const d of devices) {
    const s = analysis.devices[d.id];
    if (!s?.supply) continue;
    count += 1;
    if (!s.powered) unpowered += 1;
    // Фантомное питание пренебрежимо мало; PoE, PoH и USB — собственное потребление устройства
    // (в сеть его отдаёт источник, в сумму по схеме оно входит один раз)
    if (s.supply === 'phantom') continue;
    watts += s.watts;
    wattsMax += s.wattsMax;
  }
  return { watts: round1(watts), wattsMax: round1(wattsMax), amps: ampsOf(watts), btu: btuOf(watts), devices: count, unpowered };
}

/** Короткое описание питания для холста и таблиц: «~230 В · 45 Вт», «PoE+ · 14 Вт». */
export function supplyShort(d: Device): string {
  const supply = powerSupplyOf(d);
  if (!supply) return '';
  const watts = num(d.properties?.consumption_w, 0);
  const w = `${String(watts).replace('.', ',')} Вт`;
  switch (supply) {
    case 'mains':
      return `~230 В · ${w}`;
    case 'adapter':
      return `БП · ${w}`;
    case 'poe':
      return `${POE_SHORT[poeClassOf(d)]} · ${w}`;
    case 'phantom':
      return '+48 В фантом';
    case 'usb':
      return `USB · ${w}`;
    case 'poh':
      return `PoH · ${w}`;
    case 'battery':
      return `батарея · ${w}`;
  }
}
