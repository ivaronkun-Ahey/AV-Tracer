import { describe, it, expect } from 'vitest';
import { runSimulation } from './engine';
import { createDevice, findEquipment } from '../data/equipment';
import { Connection, Device } from '../types/device.types';

const make = (eq: string, id: string): Device => {
  const d = createDevice(findEquipment(eq)!, id, { x: 0, y: 0 });
  d.tag = id.toUpperCase();
  return d;
};
let n = 0;
const link = (from: string, to: string, cable: Connection['cable_type'] = 'cat6'): Connection => {
  const [fd, fp] = from.split('.');
  const [td, tp] = to.split('.');
  return { id: `n${++n}`, label: `N-${n}`, from: { device: fd, port: fp }, to: { device: td, port: tp }, cable_type: cable, cable_length: 10 };
};

/**
 * Кодеры на коммутаторе A, декодеры на коммутаторе B, между коммутаторами —
 * один кабель (магистраль).
 */
function building(encoders: number, decodersPerEncoder = 1) {
  const devices: Device[] = [make('netgear-gs728tp', 'swa'), make('netgear-gs728tp', 'swb')];
  const connections: Connection[] = [link('swa.eth_24', 'swb.eth_24')];
  let port = 1;
  for (let e = 1; e <= encoders; e++) {
    devices.push(make('sony-srg300h', `cam${e}`), make('crestron-nvx-enc', `enc${e}`));
    connections.push(link(`cam${e}.hdmi_out`, `enc${e}.hdmi_in`, 'hdmi'), link(`enc${e}.network_out`, `swa.eth_${e}`));
    for (let k = 1; k <= decodersPerEncoder; k++) {
      const id = `dec${e}_${k}`;
      devices.push(make('crestron-nvx-dec', id), make('lg-75up8000', `tv${e}_${k}`));
      connections.push(link(`swb.eth_${port++}`, `${id}.network_in`), link(`${id}.hdmi_out`, `tv${e}_${k}.hdmi_in_1`, 'hdmi'));
    }
  }
  return { devices, connections };
}

describe('пропускная способность сети', () => {
  it('один поток NVX по магистрали 1 Гбит/с помещается', () => {
    const { devices, connections } = building(1);
    const r = runSimulation(devices, connections);
    expect(r.warnings.filter((w) => w.type === 'bandwidth')).toEqual([]);
    expect(r.errors).toEqual([]);
  });

  it('два потока NVX по одной магистрали — больше 1 Гбит/с', () => {
    const { devices, connections } = building(2);
    const r = runSimulation(devices, connections);
    const w = r.warnings.filter((x) => x.type === 'bandwidth');
    expect(w).toHaveLength(1);
    expect(w[0].connection).toBe(connections[0].id);
    expect(w[0].message).toContain('ENC1, ENC2 — 1900 Мбит/с больше 1 Гбит/с');
  });

  it('поток к нескольким декодерам идёт по магистрали один раз (мультикаст)', () => {
    const { devices, connections } = building(1, 3);
    expect(runSimulation(devices, connections).warnings.filter((w) => w.type === 'bandwidth')).toEqual([]);
  });

  it('магистраль 10 Гбит/с — два потока помещаются', () => {
    const { devices, connections } = building(2);
    for (const d of devices) if (d.type === 'network_switch') d.properties.port_speed_mbps = 10000;
    expect(runSimulation(devices, connections).warnings.filter((w) => w.type === 'bandwidth')).toEqual([]);
  });
});
