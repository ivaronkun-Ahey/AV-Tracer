import { Device, ProjectDoc } from '../types/device.types';
import { deviceTags } from '../data/deviceTags';
import { deviceTypeLabel, portLabel } from '../data/labels';
import { roomNameOf } from '../data/rooms';
import {
  analyzePower,
  poeClassOf,
  powerSupplyOf,
  powerTotals,
  PowerAnalysis,
  PowerFeed,
  PowerTotals,
  POE_LABEL,
  SUPPLY_LABEL,
} from '../sim/power';

/**
 * Отчёт по электропитанию: потребление каждого устройства, итоги по проекту,
 * помещениям и шкафам, нагрузка блоков розеток и ИБП, бюджеты PoE. Один отчёт
 * для панели симуляции, CSV, документа для печати и листа «Таблица электрических нагрузок».
 */

export interface PowerRow {
  tag: string;
  device: string;
  type: string;
  /** Наименование для таблиц: тип и модель; у типовых устройств — только модель (она и есть описание). */
  name: string;
  room: string;
  rack: string;
  /** Способ питания: «сеть ~230 В», «PoE+ (802.3at)»… */
  supply: string;
  /** Откуда питание сейчас. */
  feed: string;
  state: 'работает' | 'от батареи' | 'выключено' | 'нет питания';
  watts: number;
  wattsMax: number;
}

export interface PowerGroup {
  name: string;
  totals: PowerTotals;
}

export interface PowerReport {
  analysis: PowerAnalysis;
  rows: PowerRow[];
  total: PowerTotals;
  rooms: PowerGroup[];
  racks: PowerGroup[];
}

const fmt = (n: number) => String(Math.round(n * 10) / 10).replace('.', ',');
export const formatWatts = (w: number) => (w >= 1000 ? `${fmt(w / 1000)} кВт` : `${fmt(w)} Вт`);

/** Откуда приходит питание — по-русски, с обозначениями устройств. */
export function feedText(feed: PowerFeed | undefined, devices: Device[]): string {
  const tags = deviceTags(devices);
  const name = (id: string) => tags[id] ?? devices.find((d) => d.id === id)?.model ?? id;
  const port = (id: string, portId: string) => {
    const m = /^pwr_out_(\d+)$/.exec(portId);
    if (m) return `розетка ${m[1]}`;
    const p = devices.find((x) => x.id === id)?.ports.find((x) => x.id === portId);
    return p ? portLabel(p) : portId;
  };
  switch (feed?.kind) {
    case 'socket':
      return 'розетка помещения';
    case 'outlet':
      return `${name(feed.device)}, ${port(feed.device, feed.port)}`;
    case 'poe':
      return `PoE от ${name(feed.device)} (${port(feed.device, feed.port)})`;
    case 'poh':
      return `HDBaseT от ${name(feed.device)}`;
    case 'usb':
      return `USB от ${name(feed.device)}`;
    case 'phantom':
      return '+48 В от входа микшера';
    case 'battery':
      return 'батарея';
    default:
      return '';
  }
}

/** Способ питания устройства словами (для таблиц). */
export function supplyText(d: Device): string {
  const supply = powerSupplyOf(d);
  if (!supply) return '';
  return supply === 'poe' ? POE_LABEL[poeClassOf(d)] : SUPPLY_LABEL[supply];
}

export function powerReport({ devices, connections, rooms, racks = [] }: ProjectDoc): PowerReport {
  const analysis = analyzePower(devices, connections);
  const tags = deviceTags(devices);
  const rows: PowerRow[] = [];
  for (const d of devices) {
    const s = analysis.devices[d.id];
    if (!s?.supply) continue;
    rows.push({
      tag: tags[d.id] ?? '',
      device: `${d.manufacturer === 'Типовое' ? '' : `${d.manufacturer} `}${d.model}`,
      type: deviceTypeLabel(d.type),
      name: d.manufacturer === 'Типовое' ? d.model : `${deviceTypeLabel(d.type)} ${d.manufacturer} ${d.model}`,
      room: roomNameOf(rooms, d.room),
      rack: racks.find((r) => r.id === d.rack?.rack)?.name ?? '',
      supply: supplyText(d),
      feed: s.powered ? feedText(s.feed, devices) : s.switchedOn ? (s.reason ?? '') : '',
      state: s.powered ? (s.onBattery ? 'от батареи' : 'работает') : s.switchedOn ? 'нет питания' : 'выключено',
      watts: s.supply === 'phantom' ? 0 : s.watts,
      wattsMax: s.supply === 'phantom' ? 0 : s.wattsMax,
    });
  }
  const group = (name: string, members: Device[]): PowerGroup => ({ name, totals: powerTotals(members, analysis) });
  const roomGroups = rooms
    .map((r) => group(r.name, devices.filter((d) => d.room === r.id)))
    .filter((g) => g.totals.devices > 0);
  if (rooms.length > 0) {
    const outside = devices.filter((d) => !d.room || !rooms.some((r) => r.id === d.room));
    const g = group('Вне помещений', outside);
    if (g.totals.devices > 0) roomGroups.push(g);
  }
  const rackGroups = racks
    .map((r) => group(r.name, devices.filter((d) => d.rack?.rack === r.id)))
    .filter((g) => g.totals.devices > 0);
  return { analysis, rows, total: powerTotals(devices, analysis), rooms: roomGroups, racks: rackGroups };
}
