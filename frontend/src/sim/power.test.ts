import { describe, it, expect } from 'vitest';
import { analyzePower, powerTotals } from './power';
import { runSimulation } from './engine';
import { createDevice, findEquipment, withTemplateDefaults } from '../data/equipment';
import { connectionProblem } from '../features/connectionRules';
import { parseProjectDoc } from '../data/projectSchema';
import { Connection, Device } from '../types/device.types';

const make = (eq: string, id: string, props: Record<string, unknown> = {}): Device => {
  const d = createDevice(findEquipment(eq)!, id, { x: 0, y: 0 });
  Object.assign(d.properties, props);
  d.tag = id.toUpperCase();
  return d;
};
let n = 0;
const link = (from: string, to: string, cable: Connection['cable_type'] = 'xlr', length = 2): Connection => {
  const [fd, fp] = from.split('.');
  const [td, tp] = to.split('.');
  return { id: `c${++n}`, from: { device: fd, port: fp }, to: { device: td, port: tp }, cable_type: cable, cable_length: length };
};
const power = (from: string, to: string) => link(from, `${to}.pwr_in`, 'power');
const types = (r: { errors: { type: string }[]; warnings: { type: string }[] }) => [...r.errors, ...r.warnings].map((i) => i.type);

/** Микрофон → микшер → усилитель → пассивная АС. */
function chain() {
  const devices = [make('shure-sm58', 'mic'), make('yamaha-mg12xu', 'mix'), make('crown-xls2502', 'amp'), make('ev-evf1122', 'spk')];
  const connections = [
    link('mic.xlr_out', 'mix.xlr_in_1'),
    link('mix.xlr_out_l', 'amp.xlr_in_l'),
    link('amp.speakon_out_l', 'spk.speakon_in', 'speakon'),
  ];
  return { devices, connections };
}

describe('питание: розетки помещения и выключатели', () => {
  it('без кабелей питания устройство питается от розетки помещения; пассивным питание не нужно', () => {
    const { devices, connections } = chain();
    const a = analyzePower(devices, connections);
    expect(a.devices.amp).toMatchObject({ supply: 'mains', powered: true, feed: { kind: 'socket' }, watts: 300 });
    expect(a.devices.mic.supply).toBeNull();
    expect(a.devices.spk.supply).toBeNull();
    const t = powerTotals(devices, a);
    expect(t).toMatchObject({ watts: 322, devices: 2, unpowered: 0 });
    expect(t.wattsMax).toBe(1230);
    expect(t.btu).toBe(Math.round(322 * 3.412));
    expect(runSimulation(devices, connections).errors).toEqual([]);
  });

  it('выключенный усилитель не пропускает звук: у колонки «нет сигнала» с причиной и кнопкой «Исправить»', () => {
    const { devices, connections } = chain();
    devices[2].properties.power_on = false;
    const r = runSimulation(devices, connections);
    const off = r.warnings.find((w) => w.type === 'power_off');
    expect(off?.fix).toMatchObject({ device: 'amp', property: 'power_on', value: true });
    const noSignal = r.errors.find((e) => e.type === 'no_signal');
    expect(noSignal?.device).toBe('spk');
    expect(noSignal?.message).toContain('«AMP» выключен');
    expect(noSignal?.fix).toMatchObject({ property: 'power_on', value: true });
    // Тракт обрывается на усилителе и отмечен ошибкой
    const flow = r.signal_flows.find((f) => f.type === 'audio')!;
    expect(flow.path).toEqual(['mic', 'mix', 'amp']);
    expect(flow.status).toBe('error');
    // Выключенное устройство не потребляет
    expect(analyzePower(devices, connections).devices.amp.watts).toBe(0);
  });

  it('выключенный источник: тракт есть, но с ошибкой; приёмник не получает «нет сигнала»', () => {
    const pc = make('generic-laptop', 'pc', { power_on: false });
    const tv = make('lg-75up8000', 'tv');
    const r = runSimulation([pc, tv], [link('pc.hdmi_out', 'tv.hdmi_in_1', 'hdmi')]);
    expect(r.signal_flows.find((f) => f.type === 'video')?.status).toBe('error');
    expect(r.errors.some((e) => e.type === 'no_signal')).toBe(false);
    expect(types(r)).toContain('power_off');
  });
});

describe('питание: блоки розеток, секвенсор, ИБП', () => {
  it('розетка управляемого блока выключена — устройство без питания, исправление включает розетку', () => {
    const { devices, connections } = chain();
    const pdu = make('generic-pdu-switched-8', 'pdu', { 'outlet:pwr_out_3': false });
    const cs = [...connections, power('pdu.pwr_out_3', 'amp')];
    const r = runSimulation([...devices, pdu], cs);
    const err = r.errors.find((e) => e.type === 'no_power');
    expect(err?.device).toBe('amp');
    expect(err?.message).toContain('розетка 3 «PDU» выключена');
    expect(err?.fix).toMatchObject({ device: 'pdu', property: 'outlet:pwr_out_3', value: true });
    // Блок выключен целиком — всё, что в нём, без питания
    pdu.properties['outlet:pwr_out_3'] = true;
    pdu.properties.power_on = false;
    const a = analyzePower([...devices, pdu], cs);
    expect(a.devices.amp.powered).toBe(false);
    expect(a.devices.amp.reason).toContain('«PDU» выключен');
    expect(a.devices.amp.fix).toMatchObject({ device: 'pdu', property: 'power_on' });
  });

  it('нагрузка блока розеток: сумма потребления с учётом вложенных блоков; перегрузка — ошибка', () => {
    const pdu = make('generic-pdu-8', 'pdu', { rating_a: 10 });
    const amps = ['a1', 'a2', 'a3'].map((id) => make('labgruppen-fp10000q', id));
    const cs = amps.map((a, i) => power(`pdu.pwr_out_${i + 1}`, a.id));
    const a = analyzePower([pdu, ...amps], cs);
    const load = a.sources.find((s) => s.device === 'pdu')!;
    expect(load.watts).toBe(4500);
    expect(load.ratingW).toBe(2300);
    expect(load.outletsUsed).toBe(3);
    expect(a.errors.map((e) => e.type)).toContain('power_overload');
    // Наибольшая нагрузка выше номинала, типичная — в пределах: предупреждение
    const one = analyzePower([pdu, amps[0]], [power('pdu.pwr_out_1', 'a1')]);
    expect(one.errors).toEqual([]);
    expect(one.warnings.map((w) => w.type)).toContain('power_headroom');
  });

  it('ИБП без сети работает от батареи: нагрузка питается, время — по запасу батареи', () => {
    const ups = make('generic-ups-1500', 'ups', { input_mains: false });
    const pdu = make('generic-pdu-8', 'pdu');
    const mix = make('allen-heath-sq5', 'mix');
    const cs = [power('ups.pwr_out_1', 'pdu'), power('pdu.pwr_out_1', 'mix')];
    const a = analyzePower([ups, pdu, mix], cs);
    expect(a.devices.mix.powered).toBe(true);
    const src = a.sources.find((s) => s.device === 'ups')!;
    expect(src).toMatchObject({ onBattery: true, watts: 91 });
    // 216 Вт·ч × 0,85 / 91 Вт ≈ 121 мин
    expect(src.runtimeMin).toBe(121);
    const warn = a.warnings.find((w) => w.type === 'ups_on_battery');
    expect(warn?.message).toContain('примерно на 121 мин');
    expect(warn?.fix).toMatchObject({ property: 'input_mains', value: true });
    // Из сети ИБП в этот момент ничего не берёт
    expect(powerTotals([ups], a).watts).toBe(0);
  });

  it('секвенсор: усилитель на розетке раньше микшера — предупреждение о хлопке', () => {
    const { devices, connections } = chain();
    const seq = make('generic-sequencer-8', 'seq');
    const wrong = [...connections, power('seq.pwr_out_1', 'amp'), power('seq.pwr_out_4', 'mix')];
    expect(types(analyzePower([...devices, seq], wrong))).toContain('power_sequence');
    const right = [...connections, power('seq.pwr_out_1', 'mix'), power('seq.pwr_out_8', 'amp')];
    expect(types(analyzePower([...devices, seq], right))).not.toContain('power_sequence');
  });

  it('кабели питания в кольцо — без питания, без зависания', () => {
    const p1 = make('generic-pdu-8', 'p1');
    const p2 = make('generic-pdu-8', 'p2');
    const a = analyzePower([p1, p2], [power('p1.pwr_out_1', 'p2'), power('p2.pwr_out_1', 'p1')]);
    expect(a.devices.p1.powered).toBe(false);
    expect(a.devices.p1.reason).toContain('кольцо');
  });

  it('в розетку включается одна вилка', () => {
    const pdu = make('generic-pdu-8', 'pdu');
    const m1 = make('yamaha-mg12xu', 'm1');
    const m2 = make('yamaha-mg12xu', 'm2');
    const cs = [power('pdu.pwr_out_1', 'm1')];
    expect(connectionProblem([pdu, m1, m2], cs, { device: 'pdu', port: 'pwr_out_1' }, { device: 'm2', port: 'pwr_in' })).toBe('порт уже занят');
    expect(connectionProblem([pdu, m1, m2], cs, { device: 'pdu', port: 'pwr_out_2' }, { device: 'm2', port: 'pwr_in' })).toBeNull();
    // Кабель питания не соединяется с сигнальным входом
    expect(connectionProblem([pdu, m1, m2], cs, { device: 'pdu', port: 'pwr_out_2' }, { device: 'm2', port: 'xlr_in_1' })).toBe('несовместимые сигналы');
  });

  it('проходной выход питания световых приборов: цепочка длиннее 10 А — предупреждение', () => {
    const heads = Array.from({ length: 6 }, (_, i) => make('generic-moving-head', `h${i}`));
    const cs = heads.slice(1).map((h, i) => power(`h${i}.pwr_thru`, h.id));
    const a = analyzePower(heads, cs);
    expect(a.devices.h5.feed).toMatchObject({ kind: 'outlet', device: 'h4' });
    // Через первый прибор идут ещё пять по 450 Вт = 2250 Вт < 2300 Вт; через второй — меньше
    expect(types(a)).not.toContain('power_link_overload');
    const seven = Array.from({ length: 7 }, (_, i) => make('generic-moving-head', `m${i}`));
    const cs7 = seven.slice(1).map((h, i) => power(`m${i}.pwr_thru`, h.id));
    expect(analyzePower(seven, cs7).warnings.filter((w) => w.type === 'power_link_overload').map((w) => w.device)).toEqual(['m0']);
  });
});

describe('питание: щит и групповые линии', () => {
  it('перегрузка линии — автомат срабатывает, всё на линии обесточено', () => {
    const qf = make('generic-power-panel-6', 'qf', { 'breaker:pwr_out_1': 10 });
    const pdu = make('generic-pdu-8', 'pdu');
    const pc = make('generic-laptop', 'pc');
    const proj = make('barco-f90', 'proj');
    const led = make('absen-led-wall', 'led');
    const cs = [
      power('qf.pwr_out_1', 'pdu'),
      power('pdu.pwr_out_1', 'proj'),
      power('pdu.pwr_out_2', 'led'),
      link('pc.hdmi_out', 'proj.hdmi_in_1', 'hdmi'),
    ];
    const r = runSimulation([qf, pdu, pc, proj, led], cs);
    const trip = r.errors.find((e) => e.type === 'breaker_trip');
    expect(trip?.message).toContain('Сработал автомат QF1 «QF»: нагрузка линии 2501 Вт');
    expect(trip?.message).toContain('больше 10 А');
    const a = analyzePower([qf, pdu, pc, proj, led], cs);
    expect(a.devices.proj.powered).toBe(false);
    expect(a.devices.proj.reason).toContain('сработал автомат QF1 «QF»');
    const line = a.sources.find((x) => x.device === 'qf')!.lines![0];
    expect(line).toMatchObject({ label: 'QF1', breakerA: 10, tripped: true, watts: 2501 });
    // Проектор на своей линии 16 А — автоматы не срабатывают
    const fixed = [power('qf.pwr_out_1', 'pdu'), power('qf.pwr_out_2', 'proj'), power('pdu.pwr_out_2', 'led'), cs[3]];
    const ok = runSimulation([qf, pdu, pc, proj, led], fixed);
    expect(types(ok)).not.toContain('breaker_trip');
    expect(types(ok)).not.toContain('no_power');
    // Наибольшая нагрузка экрана (4,5 кВт) больше 10 А — предупреждение о запасе
    expect(ok.warnings.find((w) => w.type === 'breaker_headroom')?.message).toContain('Линия QF1');
  });

  it('автомат выключен вручную — подсказка и исправление', () => {
    const qf = make('generic-power-panel-6', 'qf', { 'outlet:pwr_out_3': false });
    const amp = make('crown-xls2502', 'amp');
    const a = analyzePower([qf, amp], [power('qf.pwr_out_3', 'amp')]);
    expect(a.devices.amp.reason).toBe('автомат QF3 «QF» выключен');
    expect(a.devices.amp.fix).toMatchObject({ label: 'Включить автомат QF3 «QF»', property: 'outlet:pwr_out_3', value: true });
  });

  it('звук и свет на одной линии — предупреждение о помехах', () => {
    const qf = make('generic-power-panel-6', 'qf');
    const pdu = make('generic-pdu-8', 'pdu');
    const mix = make('yamaha-mg12xu', 'mix');
    const par = make('generic-led-par', 'par');
    const shared = [power('qf.pwr_out_1', 'pdu'), power('pdu.pwr_out_1', 'mix'), power('pdu.pwr_out_2', 'par')];
    expect(analyzePower([qf, pdu, mix, par], shared).warnings.find((w) => w.type === 'mixed_circuit')?.message).toContain('линии QF1');
    const separate = [power('qf.pwr_out_1', 'mix'), power('qf.pwr_out_2', 'par')];
    expect(types(analyzePower([qf, mix, par], separate))).not.toContain('mixed_circuit');
  });
});

describe('питание: PoE', () => {
  /** Массив → коммутатор → процессор → активная колонка. */
  function dante(switchEq = 'netgear-gs728tp') {
    const devices = [make('shure-mxa910', 'arr'), make(switchEq, 'sw'), make('qsc-core-110f', 'dsp'), make('jbl-prx815w', 'spk')];
    const connections = [
      link('arr.dante_out', 'sw.eth_1', 'cat6'),
      link('sw.eth_2', 'dsp.dante_in', 'cat6'),
      link('dsp.xlr_out_1', 'spk.xlr_in'),
    ];
    return { devices, connections };
  }

  it('массив от коммутатора с PoE работает; потребление PoE входит в нагрузку коммутатора', () => {
    const { devices, connections } = dante();
    const r = runSimulation(devices, connections);
    expect(r.errors).toEqual([]);
    const a = analyzePower(devices, connections);
    expect(a.devices.arr).toMatchObject({ powered: true, feed: { kind: 'poe', device: 'sw', port: 'eth_1' }, poeClass: 'af' });
    expect(a.devices.sw.delivered).toBe(8);
    expect(a.poe.find((p) => p.device === 'sw')).toMatchObject({ watts: 8, wattsMax: 13, budgetW: 190, ports: 1, standard: 'at' });
  });

  it('коммутатор без PoE — массив без питания: звука нет, ошибка no_poe', () => {
    const { devices, connections } = dante('cisco-sg350');
    const r = runSimulation(devices, connections);
    expect(r.errors.find((e) => e.type === 'no_poe')?.message).toContain('не подаёт PoE');
    expect(r.signal_flows.every((f) => f.status === 'error')).toBe(true);
  });

  it('PoE-инжектор подаёт питание и пропускает данные', () => {
    const { devices, connections } = dante('cisco-sg350');
    const inj = make('generic-poe-injector', 'inj');
    const cs = [
      link('arr.dante_out', 'inj.eth_poe', 'cat6'),
      link('inj.eth_data', 'sw.eth_1', 'cat6'),
      ...connections.slice(1),
    ];
    const r = runSimulation([...devices, inj], cs);
    expect(r.errors).toEqual([]);
    expect(r.signal_flows.find((f) => f.source === 'arr')?.path).toEqual(['arr', 'inj', 'sw', 'dsp', 'spk']);
    // Не тем портом: питание идёт только из «PoE OUT»
    const wrong = [link('arr.dante_out', 'inj.eth_data', 'cat6'), link('inj.eth_poe', 'sw.eth_1', 'cat6'), ...connections.slice(1)];
    expect(types(runSimulation([...devices, inj], wrong))).toContain('no_poe');
  });

  it('класс PoE: устройству PoE+ мало порта PoE (802.3af)', () => {
    const enc = make('crestron-nvx-enc', 'enc');
    const sw = make('netgear-gs728tp', 'sw');
    sw.specs = { ...sw.specs, poe_standard: 'af' };
    const r = runSimulation([enc, sw], [link('enc.network_out', 'sw.eth_1', 'cat6')]);
    const err = r.errors.find((e) => e.type === 'poe_class');
    expect(err?.message).toContain('нужен PoE+ (802.3at)');
    // У кодера есть второй способ питания — исправление переключает на блок питания
    expect(err?.fix).toMatchObject({ property: 'power_source', value: 'adapter' });
    enc.properties.power_source = 'adapter';
    expect(runSimulation([enc, sw], [link('enc.network_out', 'sw.eth_1', 'cat6')]).errors).toEqual([]);
  });

  it('бюджет PoE: устройства по порядку портов, не уместившиеся не включаются', () => {
    const sw = make('netgear-gs728tp', 'sw', { poe_budget_w: 60 });
    const cams = Array.from({ length: 3 }, (_, i) => make('canon-cr-n500', `cam${i + 1}`, { power_source: 'poe' }));
    const cs = cams.map((c, i) => link(`${c.id}.ip_out`, `sw.eth_${i + 1}`, 'cat6'));
    const a = analyzePower([sw, ...cams], cs);
    // По 25 Вт: две камеры — 50 Вт, третьей уже не хватает
    expect([1, 2, 3].map((i) => a.devices[`cam${i}`].powered)).toEqual([true, true, false]);
    const err = a.errors.find((e) => e.type === 'poe_budget');
    expect(err?.device).toBe('sw');
    expect(err?.message).toContain('CAM3');
    expect(a.poe[0]).toMatchObject({ wattsMax: 50, ports: 2 });
    // В пределах, но больше 80 % — предупреждение
    const two = analyzePower([sw, ...cams.slice(0, 2)], cs.slice(0, 2));
    expect(two.warnings.map((w) => w.type)).toContain('poe_headroom');
  });

  it('PoE-устройство, ни к чему не подключённое, ошибок не даёт', () => {
    expect(runSimulation([make('shure-mxa910', 'arr')], []).errors).toEqual([]);
  });
});

describe('питание: HDBaseT, USB, батарея', () => {
  it('приёмник HDBaseT питается по кабелю от передатчика; передатчик выключен — изображения нет', () => {
    const pc = make('generic-laptop', 'pc');
    const tx = make('generic-hdbt-tx', 'tx');
    const rx = make('generic-hdbt-rx', 'rx');
    const proj = make('epson-l1755u', 'proj');
    const cs = [
      link('pc.hdmi_out', 'tx.hdmi_in', 'hdmi'),
      link('tx.hdbt_out', 'rx.hdbt_in', 'cat6', 30),
      link('rx.hdmi_out', 'proj.hdmi_in_1', 'hdmi'),
    ];
    const ok = analyzePower([pc, tx, rx, proj], cs);
    expect(ok.devices.rx).toMatchObject({ powered: true, feed: { kind: 'poh', device: 'tx' } });
    expect(ok.devices.tx.delivered).toBe(4);
    tx.properties.power_on = false;
    const r = runSimulation([pc, tx, rx, proj], cs);
    expect(r.errors.find((e) => e.device === 'proj' && e.type === 'no_signal')?.message).toContain('«TX» выключен');
    // Приёмник без питания из-за передатчика — тоже видно
    expect(r.errors.find((e) => e.device === 'rx')?.message).toContain('передатчик «TX» без питания');
  });

  it('проектор принимает HDBaseT сам — приёмник не нужен', () => {
    const pc = make('generic-laptop', 'pc');
    const tx = make('generic-hdbt-tx', 'tx');
    const proj = make('epson-l1755u', 'proj');
    const r = runSimulation([pc, tx, proj], [link('pc.hdmi_out', 'tx.hdmi_in', 'hdmi'), link('tx.hdbt_out', 'proj.hdbt_in', 'cat6', 40)]);
    expect(r.errors).toEqual([]);
    expect(r.signal_flows.find((f) => f.type === 'video')?.path).toEqual(['pc', 'tx', 'proj']);
  });

  it('аудиоинтерфейс питается по USB от компьютера: без него звука нет', () => {
    const mic = make('shure-sm58', 'mic');
    const aif = make('focusrite-2i2', 'aif');
    const spk = make('jbl-prx815w', 'spk');
    const cs = [link('mic.xlr_out', 'aif.xlr_in_1'), link('aif.trs_out_l', 'spk.xlr_in', 'trs')];
    const r = runSimulation([mic, aif, spk], cs);
    expect(r.errors.find((e) => e.type === 'no_power')?.message).toContain('подключите USB к компьютеру');
    const pc = make('generic-laptop', 'pc');
    const withPc = runSimulation([mic, aif, spk, pc], [...cs, link('aif.usb_out', 'pc.usb_in', 'usb')]);
    expect(withPc.errors).toEqual([]);
    expect(analyzePower([mic, aif, spk, pc], [...cs, link('aif.usb_out', 'pc.usb_in', 'usb')]).devices.aif.feed).toMatchObject({ kind: 'usb' });
  });

  it('ноутбук работает от батареи, когда розетка выключена', () => {
    const pdu = make('generic-pdu-switched-8', 'pdu', { 'outlet:pwr_out_1': false });
    const pc = make('generic-laptop', 'pc');
    const tv = make('lg-75up8000', 'tv');
    const cs = [power('pdu.pwr_out_1', 'pc'), link('pc.hdmi_out', 'tv.hdmi_in_1', 'hdmi')];
    const r = runSimulation([pdu, pc, tv], cs);
    expect(r.errors).toEqual([]);
    expect(r.warnings.find((w) => w.type === 'on_battery')?.fix).toMatchObject({ property: 'outlet:pwr_out_1' });
    expect(analyzePower([pdu, pc, tv], cs).devices.pc).toMatchObject({ powered: true, onBattery: true, watts: 0 });
  });
});

describe('питание в старых проектах', () => {
  it('проект версии 5 открывается: появляются входы питания и выключатели, кабели на месте', () => {
    const tpl = findEquipment('crown-xls2502')!;
    const old = createDevice(tpl, 'amp', { x: 0, y: 0 });
    old.ports = old.ports.filter((p) => p.id !== 'pwr_in');
    delete old.properties.power_on;
    delete old.properties.consumption_w;
    const mic = createDevice(findEquipment('shure-sm58')!, 'mic', { x: 0, y: 0 });
    const parsed = parseProjectDoc({
      schemaVersion: 5,
      rooms: [],
      racks: [],
      devices: [mic, old],
      connections: [link('mic.xlr_out', 'amp.xlr_in_l')],
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const amp = parsed.devices.find((d) => d.id === 'amp')!;
    expect(amp.ports.some((p) => p.id === 'pwr_in')).toBe(true);
    expect(amp.properties).toMatchObject({ power_on: true, consumption_w: 300 });
    expect(parsed.connections).toHaveLength(1);
    expect(parsed.notes.join(' ')).toContain('электропитание');
    // Добавленные порты не дублируются при повторном открытии
    expect(withTemplateDefaults(amp).ports).toHaveLength(amp.ports.length);
  });
});
