import { describe, it, expect } from 'vitest';
import { runSimulation } from './engine';
import { createDevice, findEquipment } from '../data/equipment';
import { connectionProblem } from '../features/connectionRules';
import { Connection, Device } from '../types/device.types';

const make = (eq: string, id: string): Device => {
  const d = createDevice(findEquipment(eq)!, id, { x: 0, y: 0 });
  d.tag = id.toUpperCase();
  return d;
};
let n = 0;
const link = (from: string, to: string, cable: Connection['cable_type']): Connection => {
  const [fd, fp] = from.split('.');
  const [td, tp] = to.split('.');
  return { id: `k${++n}`, from: { device: fd, port: fp }, to: { device: td, port: tp }, cable_type: cable, cable_length: 5 };
};
const control = (r: ReturnType<typeof runSimulation>) => r.warnings.filter((w) => w.type === 'not_controlled' || w.type === 'panel_no_controller');

describe('управление: RS-232, ИК, сеть', () => {
  const room = () => {
    const ctrl = make('crestron-cp3', 'ctrl');
    const pc = make('generic-laptop', 'pc');
    const proj = make('epson-l1755u', 'proj');
    const tv = make('lg-75up8000', 'tv');
    return { ctrl, pc, proj, tv, video: [link('pc.hdmi_out', 'proj.hdmi_in_1', 'hdmi')] };
  };

  it('без контроллера управление не проверяется', () => {
    const { pc, proj, video } = room();
    expect(control(runSimulation([pc, proj], video))).toEqual([]);
  });

  it('контроллер есть, а проектор к нему не подключён — предупреждение', () => {
    const { ctrl, pc, proj, video } = room();
    const w = control(runSimulation([ctrl, pc, proj], video));
    expect(w.map((x) => x.device)).toEqual(['proj']);
    expect(w[0].message).toContain('подключите RS-232 от контроллера «CTRL» или подключите устройство к той же сети');
  });

  it('по RS-232 или по общей сети — проектор управляется', () => {
    const { ctrl, pc, proj, video } = room();
    expect(control(runSimulation([ctrl, pc, proj], [...video, link('ctrl.rs232_out_1', 'proj.rs232_in', 'rs232')]))).toEqual([]);
    const sw = make('cisco-sg350', 'sw');
    const lan = [link('ctrl.eth', 'sw.eth_1', 'cat6'), link('proj.eth', 'sw.eth_2', 'cat6')];
    expect(control(runSimulation([ctrl, pc, proj, sw], [...video, ...lan]))).toEqual([]);
  });

  it('бытовой телевизор — только ИК-излучателем', () => {
    const { ctrl, tv } = room();
    expect(control(runSimulation([ctrl, tv], []))[0].message).toContain('подключите ИК от контроллера');
    expect(control(runSimulation([ctrl, tv], [link('ctrl.ir_out_1', 'tv.ir_in', 'ir')]))).toEqual([]);
    // ИК-излучатель не втыкается в RS-232
    const { proj } = room();
    expect(connectionProblem([ctrl, proj], [], { device: 'ctrl', port: 'ir_out_1' }, { device: 'proj', port: 'rs232_in' })).toBe('несовместимые сигналы');
  });

  it('сенсорная панель в другой сети, чем контроллер, — кнопки не работают', () => {
    const { ctrl } = room();
    const panel = make('crestron-tsw770', 'tp');
    const a = make('netgear-gs728tp', 'swa');
    const b = make('netgear-gs728tp', 'swb');
    const apart = [link('ctrl.eth', 'swa.eth_1', 'cat6'), link('tp.eth', 'swb.eth_1', 'cat6')];
    expect(control(runSimulation([ctrl, panel, a, b], apart)).map((w) => w.type)).toEqual(['panel_no_controller']);
    const joined = [...apart, link('swa.eth_24', 'swb.eth_24', 'cat6')];
    expect(control(runSimulation([ctrl, panel, a, b], joined))).toEqual([]);
  });
});
