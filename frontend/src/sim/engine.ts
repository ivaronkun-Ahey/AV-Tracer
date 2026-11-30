import { Device, Connection, SimulationResult, SignalFlow, SimIssue, SimFix } from '../types/device.types';
import { cableMaxLength } from '../data/cables';
import { buildEdges, reachable, routingMode, signalsCompatible, tracePaths, TracedPath, Domain, MAX_PATHS_PER_SOURCE } from './signalPaths';
import { analyzePower, isPowerConnection, powerNote } from './power';

/**
 * Движок симуляции AV-системы — единственный в проекте, считает в браузере.
 * Если понадобится проверка на сервере (оценки, ИИ-ассистент, API), этот же
 * модуль запускается в Node, а не переписывается на другом языке.
 * Эталонные схемы для регрессии — shared/sim-fixtures (npm run fixtures:update).
 */

/** Нормальный линейный уровень (дБu) на входе усилителя или активной АС. */
export const LINE_MIN_DBU = -10;
export const LINE_MAX_DBU = 20;
/** Номинальный профессиональный линейный уровень — цель исправления «усиление». */
const NOMINAL_DBU = 4;
/** Больше типичного предусилителя не предлагаем: значит, ошибка в схеме, а не в ручке. */
const MAX_FIX_GAIN_DB = 70;

// Компьютер и видеобар выдают звук линейного уровня (параметр output_level, дБu)
const AUDIO_SOURCES = ['microphone', 'array_microphone', 'wireless_mic', 'computer', 'video_bar', 'media_player', 'vc_codec'];
/** Источники звука «нашей» стороны для кодека ВКС. */
const MIC_SOURCES = ['microphone', 'array_microphone', 'wireless_mic', 'video_bar'];
// Компьютер, плеер, видеобар без указанного уровня — бытовой линейный уровень, дБu
const LINE_SOURCES = ['computer', 'media_player', 'video_bar'];
const LINE_SOURCE_DBU = -10;
/** Звук, встроенный в видеосигнал: идёт вместе с видео, в аналоговый тракт — через деэмбеддер. */
const EMBEDDED = new Set(['hdmi', 'sdi', 'hdbaset']);
// DI-бокс без подключённого входа изображает инструмент (гитару, клавиши)
const DI_LEVEL_DBU = -35;
const VIDEO_SOURCES = ['camera', 'media_player', 'computer', 'document_camera', 'video_bar', 'vc_codec'];
const AUDIO_SINKS = ['speaker', 'subwoofer'];
const VIDEO_SINKS = ['display', 'projector'];
// Каскады с регулируемым усилением: предусилитель входа + выходной уровень
const GAIN_STAGES = ['mixer', 'dsp', 'audio_interface'];

// Уровень микрофона без указанной чувствительности, дБu
const MIC_LEVEL_DBU = -50;
// Цифровой выход Dante микрофонного массива — номинальный линейный уровень, дБu
const ARRAY_MIC_LEVEL_DBU = 4;
// Перевод дБВ (чувствительность микрофона) в дБu
const DBV_TO_DBU = 2.2;

const SIG_RU: Record<string, string> = {
  analog_audio: 'аналог. аудио',
  line_100v: 'линия 100 В',
  dmx: 'DMX',
  digital_audio: 'цифр. аудио',
  video: 'видео',
  hdmi: 'HDMI',
  sdi: 'SDI',
  hdbaset: 'HDBaseT',
  network: 'сеть',
  control: 'управление',
  usb: 'USB',
  mains: 'питание ~230 В',
  rs232: 'RS-232',
  ir: 'ИК',
};

const SINK_RU: Record<string, string> = {
  speaker: 'колонка',
  subwoofer: 'сабвуфер',
  display: 'дисплей',
  projector: 'проектор',
};
const ACTIVE_RU: Record<string, string> = { speaker: 'активная колонка', subwoofer: 'активный сабвуфер' };
const PASSIVE_RU: Record<string, string> = { speaker: 'пассивная колонка', subwoofer: 'пассивный сабвуфер' };

const RES_ALIASES: Array<[string, number, number]> = [
  ['8k', 7680, 4320],
  ['4k', 3840, 2160],
  ['uhd', 3840, 2160],
  ['2160p', 3840, 2160],
  ['1440p', 2560, 1440],
  ['wuxga', 1920, 1200],
  ['1200p', 1920, 1200],
  ['fhd', 1920, 1080],
  ['1080p', 1920, 1080],
  ['1080i', 1920, 1080],
  ['720p', 1280, 720],
];

/** Разрешение из строки: '3840x2160', '1920×1080', '4K60', '1080p' и т. п. */
export function parseResolution(value: unknown): { w: number; h: number } | null {
  if (typeof value !== 'string') return null;
  const s = value.trim().toLowerCase();
  const m = /^(\d{3,5})\s*[x×]\s*(\d{3,5})/.exec(s);
  if (m) return { w: Number(m[1]), h: Number(m[2]) };
  for (const [alias, w, h] of RES_ALIASES) {
    if (s.startsWith(alias)) return { w, h };
  }
  return null;
}

const fmtRes = (r: { w: number; h: number }) => `${r.w}×${r.h}`;
const round1 = (x: number) => Math.round(x * 10) / 10;
const portName = (portId: string) => portId.replace(/_/g, ' ').toUpperCase();

/** Число из параметра устройства; пустое/некорректное значение заменяется значением по умолчанию. */
function num(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function positive(value: unknown, fallback: number): number {
  const n = num(value, fallback);
  return n > 0 ? n : fallback;
}

function portDirection(device: Device | undefined, portId: string): string | null {
  return device?.ports.find((p) => p.id === portId)?.direction ?? null;
}

function portSignal(device: Device | undefined, portId: string): string | null {
  if (!device) return null;
  return device.ports.find((p) => p.id === portId)?.signal_type ?? null;
}

function startLevel(d: Device): number {
  const p = d.properties || {};
  if (d.type === 'array_microphone') return ARRAY_MIC_LEVEL_DBU;
  if (d.type === 'di_box') return DI_LEVEL_DBU - Math.abs(num(p.pad, 0));
  if (typeof p.output_level === 'number') return p.output_level - Math.abs(num(p.pad, 0));
  if (LINE_SOURCES.includes(d.type)) return LINE_SOURCE_DBU;
  const base = typeof p.sensitivity === 'number' ? p.sensitivity + DBV_TO_DBU : MIC_LEVEL_DBU;
  return base - Math.abs(num(p.pad, 0));
}

/**
 * Усиление канала, на который пришёл сигнал: gain:<порт> (своё у каждого входа),
 * иначе общее «Усиление входа». Цифровой вход (Dante) предусилителя не имеет.
 */
export function channelGain(d: Device, entry: string | null): number {
  const p = d.properties || {};
  const own = entry ? p[`gain:${entry}`] : undefined;
  if (typeof own === 'number' && Number.isFinite(own)) return own;
  const port = entry ? d.ports.find((x) => x.id === entry) : undefined;
  if (port?.signal_type === 'digital_audio') return 0;
  return num(p.input_gain, 0);
}

/** Поле fix только когда исправление есть (без ключа со значением undefined). */
const withFix = (fix: SimFix | null | undefined | false): { fix?: SimFix } => (fix ? { fix } : {});

/** Исправление уровня: усиление канала entry так, чтобы на выходе каскада был номинал. */
function gainFix(d: Device, entry: string | null, levelOut: number, verb: string): SimFix | undefined {
  if (!entry) return undefined;
  const value = Math.round(channelGain(d, entry) + NOMINAL_DBU - levelOut);
  if (value > MAX_FIX_GAIN_DB) return undefined;
  return {
    kind: 'set_property',
    label: `${verb} усиление входа ${portName(entry)} на «${d.model}» до ${value} дБ`,
    device: d.id,
    property: `gain:${entry}`,
    value,
  };
}

function stageGain(d: Device, entry: string | null): number {
  const p = d.properties || {};
  if (d.type === 'mixer') return channelGain(d, entry) + num(p.master_gain, 0);
  if (d.type === 'dsp') return channelGain(d, entry) + num(p.gain, 0);
  if (d.type === 'audio_interface') return channelGain(d, entry);
  return 0;
}

/**
 * Уровень сигнала вдоль ветви. Контрольная точка — вход первого усилителя или
 * АС (дальше уровень уже не линейный), иначе — выход последнего устройства.
 */
function analyzeAudioPath(traced: TracedPath, byId: Record<string, Device>) {
  const path = traced.devices;
  const src = byId[path[0]];
  let level = startLevel(src);
  let measureIdx = -1;
  for (let i = 1; i < path.length; i++) {
    const t = byId[path[i]].type;
    if (t === 'amplifier' || AUDIO_SINKS.includes(t)) {
      measureIdx = i;
      break;
    }
  }
  const end = measureIdx === -1 ? path.length : measureIdx;
  let lastStage: { device: Device; entry: string | null } | null = null;
  let clip: { device: Device; entry: string | null; level: number } | null = null;
  for (let i = 1; i < end; i++) {
    const d = byId[path[i]];
    if (!GAIN_STAGES.includes(d.type)) continue;
    level = level + stageGain(d, traced.entries[i]);
    lastStage = { device: d, entry: traced.entries[i] };
    if (!clip && level > LINE_MAX_DBU) clip = { device: d, entry: traced.entries[i], level };
  }
  // Кодек ВКС — конечная точка звука микрофонов: уровень — после его предусилителя
  const last = byId[path[path.length - 1]];
  if (measureIdx === -1 && path.length > 1 && last.type === 'vc_codec') {
    const entry = traced.entries[path.length - 1];
    level += channelGain(last, entry);
    lastStage = { device: last, entry };
    if (!clip && level > LINE_MAX_DBU) clip = { device: last, entry, level };
  }
  const at = byId[measureIdx === -1 ? path[path.length - 1] : path[measureIdx]];
  const issues: SimIssue[] = [];
  if (path.length > 1) {
    const lvl = round1(level);
    if (clip) {
      issues.push({
        type: 'level_high',
        device: clip.device.id,
        message: `Перегрузка: ${round1(clip.level)} дБu на выходе «${clip.device.model}» — выше +${LINE_MAX_DBU} дБu, уменьшите усиление`,
        severity: 'medium',
        ...withFix(gainFix(clip.device, clip.entry, clip.level, 'Уменьшить')),
      });
    } else if (level > LINE_MAX_DBU) {
      issues.push({
        type: 'level_high',
        device: at.id,
        message: `Перегрузка: ${lvl} дБu на «${at.model}» — выше +${LINE_MAX_DBU} дБu, уменьшите уровень источника`,
        severity: 'medium',
      });
    }
    if (level < LINE_MIN_DBU) {
      issues.push({
        type: 'level_low',
        device: (lastStage?.device ?? src).id,
        message: lastStage
          ? `Слабый сигнал: ${lvl} дБu на «${at.model}» (норма ${LINE_MIN_DBU}…+${LINE_MAX_DBU} дБu) — увеличьте усиление «${lastStage.device.model}»`
          : `Слабый сигнал: ${lvl} дБu на «${at.model}» — микрофонный уровень нужно поднять предусилителем (микшер, DSP, аудиоинтерфейс)`,
        severity: 'medium',
        ...withFix(lastStage && gainFix(lastStage.device, lastStage.entry, level, 'Поднять')),
      });
    }
  }
  return { level: round1(level), at: at.id, issues };
}

/** Разрешение вдоль ветви: масштабаторы меняют его, коммутаторы и приёмники проверяют. */
function analyzeVideoPath(path: string[], byId: Record<string, Device>) {
  const src = byId[path[0]];
  const srcRes = src.properties?.resolution;
  let resolution = typeof srcRes === 'string' ? srcRes : '1920x1080';
  // Кто задаёт текущее разрешение: источник (resolution) или масштабатор (resolution_out)
  let setBy = { device: src, property: 'resolution' };
  const issues: SimIssue[] = [];
  for (let i = 1; i < path.length; i++) {
    const d = byId[path[i]];
    const p = d.properties || {};
    const sig = parseResolution(resolution);
    if (VIDEO_SINKS.includes(d.type)) {
      const native = parseResolution(p.resolution);
      if (sig && native && sig.w * sig.h > native.w * native.h) {
        issues.push({
          type: 'resolution_downscale',
          device: d.id,
          message: `Сигнал ${fmtRes(sig)} выше родного разрешения ${fmtRes(native)} у «${d.model}» — изображение будет уменьшено`,
          severity: 'low',
        });
      }
    } else {
      const max = parseResolution(p.max_resolution);
      if (sig && max && sig.w * sig.h > max.w * max.h) {
        issues.push({
          type: 'resolution_unsupported',
          device: d.id,
          message: `«${d.model}» принимает до ${fmtRes(max)}, а источник выдаёт ${fmtRes(sig)} — понизьте разрешение источника (EDID) или поставьте масштабатор`,
          severity: 'medium',
          fix: {
            kind: 'set_property',
            label: `Выставить на «${setBy.device.model}» разрешение ${fmtRes(max)}`,
            device: setBy.device.id,
            property: setBy.property,
            value: fmtRes(max).replace('×', 'x'),
          },
        });
      }
      if (typeof p.resolution_out === 'string' && p.resolution_out) {
        resolution = p.resolution_out;
        setBy = { device: d, property: 'resolution_out' };
      }
    }
  }
  return { resolution, issues };
}

export function runSimulation(devices: Device[], connections: Connection[]): SimulationResult {
  // Словарь без прототипа: идентификаторы из файла («constructor», «__proto__») — обычные ключи
  const byId: Record<string, Device> = Object.create(null);
  for (const d of devices) byId[d.id] = d;
  // Кабели питания сигнал не несут: проверки тракта идут по сигнальным кабелям
  const signal = connections.filter((c) => !isPowerConnection(byId, c));
  const edges = buildEdges(byId, signal);
  const incoming = (id: string) => signal.filter((c) => c.to.device === id);

  // Питание: выключенное или обесточенное устройство сигнал не пропускает
  const power = analyzePower(devices, connections);
  const gate = (id: string) => (byId[id] ? powerNote(byId[id], power.devices[id]) : null);
  /** Пояснение для подсказки «нет сигнала»: кто без питания и почему. */
  const powerHint = (id: string) => {
    const p = power.devices[id];
    const note = gate(id);
    if (!note || !p) return null;
    return { note: p.switchedOn && p.reason ? `${note}: ${p.reason}` : note, ...(p.fix ? { fix: p.fix } : {}) };
  };
  const isAudioSource = (d: Device) =>
    AUDIO_SOURCES.includes(d.type) || (d.type === 'di_box' && incoming(d.id).length === 0);

  const warnings: SimIssue[] = [];
  const errors: SimIssue[] = [];
  // Одна и та же проблема на общем участке нескольких ветвей выводится один раз
  const seen = new Set<string>();
  const addFlowWarning = (issue: SimIssue) => {
    const key = `${issue.type}|${issue.device}`;
    if (seen.has(key)) return;
    seen.add(key);
    warnings.push(issue);
  };

  // Фантомное питание подаёт вход, к которому подключено устройство (микшер,
  // аудиоинтерфейс, DSP), а не сам микрофон: проверяем каждый его XLR-кабель
  const phantomMissing = new Set<string>();
  for (const d of devices) {
    if (!d.specs?.requires_phantom) continue;
    for (const c of connections) {
      if (c.from.device !== d.id || d.ports.find((p) => p.id === c.from.port)?.type !== 'xlr') continue;
      const r = byId[c.to.device];
      if (!r) continue;
      const perPort = r.properties?.[`phantom:${c.to.port}`];
      const deviceWide = r.properties?.phantom_power;
      if (perPort === true || (perPort === undefined && deviceWide === true)) continue;
      phantomMissing.add(d.id);
      const canSupply = typeof perPort === 'boolean' || typeof deviceWide === 'boolean';
      // Свой переключатель у входа — включаем его, иначе общий +48V устройства
      const property = typeof perPort === 'boolean' ? `phantom:${c.to.port}` : 'phantom_power';
      errors.push({
        type: 'phantom_power',
        device: d.id,
        connection: c.id,
        message: canSupply
          ? `Для «${d.model}» нужно фантомное питание +48 В, но на «${r.model}» оно выключено — включите его на «${r.model}»`
          : `Для «${d.model}» нужно фантомное питание +48 В, а «${r.model}» не может его подать — подключите через микшер, предусилитель или блок питания +48 В`,
        severity: 'high',
        ...withFix(
          canSupply && { kind: 'set_property', label: `Включить +48 В на «${r.model}»`, device: r.id, property, value: true }
        ),
      });
    }
  }

  // --- Аудиоцепочки: все ветви от каждого источника, по портам и каналам ---
  const audioFlows: SignalFlow[] = [];
  // Где и почему ветвь остановилась (для подсказки «нет сигнала») и как это исправить
  const blocked = new Map<string, { note: string; fix?: SimFix }>();
  const noteBlocked = (traced: TracedPath) => {
    if (!traced.blockedAt || !traced.note || blocked.has(traced.blockedAt)) return;
    const off = powerHint(traced.blockedAt);
    if (off) {
      blocked.set(traced.blockedAt, off);
      return;
    }
    const router = byId[traced.blockedAt];
    const entry = traced.entries[traced.entries.length - 1];
    const index = router.ports.filter((p) => p.direction === 'input').findIndex((p) => p.id === entry) + 1;
    const fix: SimFix | undefined =
      routingMode(router) === 'select' && index > 0
        ? {
            kind: 'set_property',
            label: `Выбрать вход ${index} на «${router.model}»`,
            device: router.id,
            property: 'selected_input',
            value: index,
          }
        : undefined;
    blocked.set(traced.blockedAt, { note: traced.note, ...withFix(fix) });
  };
  // Источники, у которых перебор ветвей остановлен на пределе
  const truncated: Record<Domain, string[]> = { audio: [], video: [] };
  const trace = (id: string, domain: Domain) => {
    const r = tracePaths(id, domain, byId, edges, gate);
    if (r.truncated) truncated[domain].push(id);
    return r.paths;
  };
  for (const d of devices) {
    if (!isAudioSource(d)) continue;
    for (const traced of trace(d.id, 'audio')) {
      noteBlocked(traced);
      // Звук так и не вышел из HDMI/SDI (дошёл до дисплея вместе с видео) — отдельной
      // аудиоцепочкой не показывается и уровень не проверяется
      const embeddedOnly = traced.entries.slice(1).every((entry, i) => EMBEDDED.has(portSignal(byId[traced.devices[i + 1]], entry ?? '') ?? ''));
      if (embeddedOnly && traced.devices.length > 1 && !AUDIO_SINKS.includes(byId[traced.devices[traced.devices.length - 1]].type)) continue;
      const r = analyzeAudioPath(traced, byId);
      r.issues.forEach(addFlowWarning);
      const unpowered = phantomMissing.has(d.id);
      // Источник или устройство на пути без питания — сигнала нет
      const off = gate(d.id) ?? (traced.blockedAt && gate(traced.blockedAt));
      audioFlows.push({
        type: 'audio',
        source: d.id,
        path: traced.devices,
        entry_ports: traced.entries,
        final_level_db: r.level,
        level_at: r.at,
        status: unpowered || off ? 'error' : r.issues.length ? 'warning' : 'ok',
        ...(unpowered
          ? { note: 'нет фантомного питания — микрофон не работает' }
          : off
            ? { note: off }
            : traced.note
              ? { note: traced.note }
              : {}),
      });
    }
  }

  // --- Видеоцепочки (с учётом масштабирования и поддерживаемого разрешения) ---
  const videoFlows: SignalFlow[] = [];
  for (const d of devices) {
    if (!VIDEO_SOURCES.includes(d.type)) continue;
    for (const traced of trace(d.id, 'video')) {
      const r = analyzeVideoPath(traced.devices, byId);
      r.issues.forEach(addFlowWarning);
      noteBlocked(traced);
      const off = gate(d.id) ?? (traced.blockedAt && gate(traced.blockedAt));
      videoFlows.push({
        type: 'video',
        source: d.id,
        path: traced.devices,
        entry_ports: traced.entries,
        resolution: r.resolution,
        status: off ? 'error' : r.issues.length ? 'warning' : 'ok',
        ...(off ? { note: off } : traced.note ? { note: traced.note } : {}),
      });
    }
  }

  // Какие приёмники действительно получают сигнал от источника
  const reached: Record<Domain, Set<string>> = { audio: new Set(), video: new Set() };
  for (const f of [...audioFlows, ...videoFlows]) f.path.slice(1).forEach((id) => reached[f.type].add(id));
  // Перебор остановлен на пределе: куда сигнал от этих источников может дойти по непросмотренным ветвям
  const unexamined: Record<Domain, Set<string>> = { audio: new Set(), video: new Set() };
  for (const domain of ['audio', 'video'] as const) {
    for (const id of truncated[domain]) {
      reachable(id, domain, byId, edges, gate).forEach((x) => !reached[domain].has(x) && unexamined[domain].add(x));
      warnings.push({
        type: 'analysis_incomplete',
        device: id,
        message: `От «${byId[id].model}» больше ${MAX_PATHS_PER_SOURCE} ветвей ${domain === 'audio' ? 'звука' : 'видео'} — симуляция просмотрела не все, выводы по этой части схемы неполные`,
        severity: 'medium',
      });
    }
  }

  // Несовместимость сигналов на соединении (актуально для загруженных файлов)
  for (const c of connections) {
    const fromSig = portSignal(byId[c.from.device], c.from.port);
    const toSig = portSignal(byId[c.to.device], c.to.port);
    if (fromSig && toSig && !signalsCompatible(fromSig, toSig)) {
      errors.push({
        type: 'signal_mismatch',
        device: c.from.device,
        connection: c.id,
        message: `Несовместимые сигналы: ${SIG_RU[fromSig] || fromSig} → ${SIG_RU[toSig] || toSig}`,
        severity: 'high',
        fix: { kind: 'remove_connection', label: `Отключить кабель ${c.label ?? ''}`.trim(), connection: c.id },
      });
    }
  }

  // В один вход (или Ethernet-порт, или розетку) подключено несколько кабелей
  for (const d of devices) {
    for (const port of d.ports) {
      if (port.direction === 'output' && port.signal_type !== 'mains') continue;
      const using = connections.filter(
        (c) =>
          (c.to.device === d.id && c.to.port === port.id) ||
          ((port.direction !== 'input') && c.from.device === d.id && c.from.port === port.id)
      );
      if (using.length > 1) {
        errors.push({
          type: 'input_busy',
          device: d.id,
          connection: using[using.length - 1].id,
          message: `К порту ${portName(port.id)} устройства «${d.model}» подключено несколько кабелей (${using.length}) — в разъём входит только один`,
          severity: 'high',
          fix: {
            kind: 'remove_connection',
            label: `Отключить лишний кабель ${using[using.length - 1].label ?? ''}`.trim(),
            connection: using[using.length - 1].id,
          },
        });
      }
    }
  }

  // Активные/пассивные АС и сабвуферы относительно усилителя
  for (const d of devices) {
    if (!AUDIO_SINKS.includes(d.type)) continue;
    const active = d.properties?.active;
    for (const c of incoming(d.id)) {
      const from = byId[c.from.device];
      if (!from) continue;
      // Громкоговоритель 100 В питается от линии: от усилителя или по проходным клеммам соседнего
      if (d.ports.find((p) => p.id === c.to.port)?.signal_type === 'line_100v') continue;
      if (active === true && from.type === 'amplifier') {
        errors.push({
          type: 'active_on_amp',
          device: d.id,
          message: `«${d.model}» — ${ACTIVE_RU[d.type]} со встроенным усилителем: к выходу усилителя мощности не подключается, подайте линейный сигнал`,
          severity: 'high',
        });
      } else if (active === false && from.type !== 'amplifier') {
        errors.push({
          type: 'passive_no_amp',
          device: d.id,
          message: `«${d.model}» — ${PASSIVE_RU[d.type]}: нужен усилитель мощности`,
          severity: 'high',
        });
      }
    }
  }

  // Питание: выключенные и обесточенные устройства, PoE (класс, бюджет), блоки розеток, ИБП
  errors.push(...power.errors);
  warnings.push(...power.warnings);

  // Пропускная способность сети: по каждому сетевому кабелю — потоки видео
  // (AV-over-IP, IP-камеры). Поток к нескольким декодерам идёт по кабелю один раз
  // (мультикаст), поэтому считаются разные источники потоков, а не тракты.
  for (const issue of networkLoadIssues(videoFlows, byId, signal)) warnings.push(issue);

  // Управление: если в проекте есть контроллер, он должен доставать до каждого
  // устройства с входом управления — кабелем RS-232/ИК или по той же сети
  for (const issue of controlIssues(devices, byId, signal)) warnings.push(issue);

  // Кодек ВКС: дальней стороне нужны сеть, камера и микрофоны, а изображение и звук
  // собеседников выводятся на дисплей и колонки
  const flows = [...audioFlows, ...videoFlows].filter((f) => f.status !== 'error');
  for (const codec of devices) {
    if (codec.type !== 'vc_codec') continue;
    const lan = new Set(codec.ports.filter((p) => p.signal_type === 'network').map((p) => p.id));
    const online = signal.some(
      (c) => (c.from.device === codec.id && lan.has(c.from.port)) || (c.to.device === codec.id && lan.has(c.to.port))
    );
    const into = (type: 'audio' | 'video', sources: string[]) =>
      flows.some((f) => f.type === type && f.path.indexOf(codec.id) > 0 && sources.includes(byId[f.source]?.type));
    const out = (type: 'audio' | 'video', sinks: string[]) =>
      flows.some((f) => f.type === type && f.source === codec.id && f.path.slice(1).some((id) => sinks.includes(byId[id]?.type)));
    const warn = (type: string, message: string, severity: 'low' | 'medium' = 'medium') =>
      warnings.push({ type, device: codec.id, message, severity });
    if (!online) warn('codec_offline', `«${codec.model}» не подключён к сети — звонок не состоится: подключите LAN к сетевому коммутатору`);
    if (!into('video', ['camera', 'video_bar', 'document_camera'])) warn('codec_no_camera', `К «${codec.model}» не подключена камера — дальняя сторона вас не увидит`);
    if (!into('audio', MIC_SOURCES)) warn('codec_no_mic', `К «${codec.model}» не подключены микрофоны — дальняя сторона вас не услышит`);
    if (!out('video', VIDEO_SINKS)) warn('codec_no_display', `Изображение собеседников с «${codec.model}» не выведено на дисплей`, 'low');
    if (!out('audio', AUDIO_SINKS)) {
      warn('codec_no_speaker', `Звук собеседников с «${codec.model}» не выведен на колонки (звук дисплея в модели не учитывается)`, 'low');
    }
  }

  // Бюджет мощности: усилитель → пассивные АС (мощность и сопротивление)
  for (const amp of devices) {
    if (amp.type !== 'amplifier') continue;
    const ampW = num(amp.properties?.power_watts, 0);
    const minOhm = num(amp.properties?.min_impedance_ohms, 4);
    const byPort: Record<string, Device[]> = Object.create(null);
    for (const c of connections) {
      if (c.from.device !== amp.id) continue;
      // Выход на трансляционную линию считается отдельно — по отводам громкоговорителей
      if (amp.ports.find((p) => p.id === c.from.port)?.signal_type === 'line_100v') continue;
      const sink = byId[c.to.device];
      if (!sink) continue;
      if (AUDIO_SINKS.includes(sink.type) && sink.properties?.active === false) {
        (byPort[c.from.port] ||= []).push(sink);
      }
    }
    for (const port of Object.keys(byPort)) {
      const spks = byPort[port];
      const impedances = spks.map((s) => positive(s.properties?.impedance_ohms, 8));
      const parallel = 1 / impedances.reduce((acc, z) => acc + 1 / z, 0);
      const load = round1(parallel);
      const totalHandling = spks.reduce((acc, s) => acc + num(s.properties?.power_handling_watts, 0), 0);
      if (parallel + 1e-9 < minOhm) {
        errors.push({
          type: 'impedance_low',
          device: amp.id,
          message: `Нагрузка ${load} Ω на «${amp.model}» ниже минимума ${minOhm} Ω — риск перегрузки и срабатывания защиты`,
          severity: 'high',
        });
      }
      if (totalHandling > 0 && ampW > 0) {
        if (ampW > totalHandling * 2) {
          warnings.push({
            type: 'power_over',
            device: amp.id,
            message: `Усилитель ${ampW} Вт мощнее суммарной мощности АС ${totalHandling} Вт — риск повреждения на высокой громкости`,
            severity: 'medium',
          });
        } else if (ampW * 2 < totalHandling) {
          warnings.push({
            type: 'power_under',
            device: amp.id,
            message: `Усилитель ${ampW} Вт недостаточен для АС ${totalHandling} Вт — возможен клиппинг`,
            severity: 'medium',
          });
        }
      }
    }
  }

  // Трансляционная линия 70/100 В: громкоговорители с трансформаторами включены
  // параллельно (по проходным клеммам), нагрузка — сумма отводов; её держат не
  // больше 80 % мощности канала. Отводы заданы для 100 В: на 70 В мощность
  // каждого — в (70/100)² ≈ 2 раза меньше.
  for (const amp of devices) {
    if (amp.type !== 'amplifier') continue;
    const ampW = num(amp.properties?.power_watts, 0);
    const voltage = num(amp.properties?.line_voltage, 100);
    const factor = (voltage / 100) ** 2;
    for (const out of amp.ports.filter((p) => p.signal_type === 'line_100v' && p.direction === 'output')) {
      const speakers: Device[] = [];
      const seen = new Set<string>([amp.id]);
      const queue = connections.filter((c) => c.from.device === amp.id && c.from.port === out.id).map((c) => c.to.device);
      while (queue.length) {
        const id = queue.shift()!;
        const d = byId[id];
        if (!d || seen.has(id)) continue;
        seen.add(id);
        speakers.push(d);
        for (const c of connections) {
          if (c.from.device === id && d.ports.find((p) => p.id === c.from.port)?.signal_type === 'line_100v') queue.push(c.to.device);
        }
      }
      if (speakers.length === 0) continue;
      const line = `${amp.tag ?? amp.model} · ${out.id.replace('line100_out', 'выход').replace('_', ' ')}`;
      for (const s of speakers.filter((x) => !(num(x.properties?.tap_watts, 0) > 0))) {
        warnings.push({
          type: 'tap_missing',
          device: s.id,
          message: `У «${s.model}» не выбран отвод трансформатора — нагрузку линии «${line}» не посчитать`,
          severity: 'medium',
        });
      }
      const total = round1(speakers.reduce((acc, x) => acc + num(x.properties?.tap_watts, 0), 0) * factor);
      if (ampW <= 0 || total <= 0) continue;
      const of = `${total} Вт на ${speakers.length} громкоговорител${speakers.length === 1 ? 'ь' : speakers.length < 5 ? 'я' : 'ей'}`;
      const at70 = voltage !== 100 ? ` (на ${voltage} В отводы дают в ${round1(1 / factor)} раза меньше мощности)` : '';
      if (total > ampW) {
        errors.push({
          type: 'line_overload',
          device: amp.id,
          message: `Линия ${voltage} В «${line}»: сумма отводов ${of} больше мощности канала ${ampW} Вт — усилитель перегружен${at70}; уменьшите отводы или разделите громкоговорители на две линии`,
          severity: 'high',
        });
      } else if (total > ampW * 0.8) {
        warnings.push({
          type: 'line_headroom',
          device: amp.id,
          message: `Линия ${voltage} В «${line}»: сумма отводов ${of} — больше 80 % мощности канала ${ampW} Вт, запаса почти нет${at70}`,
          severity: 'low',
        });
      }
    }
  }

  // Свет, DMX512: линия — шина от выхода пульта (или сплиттера) к приборам по
  // цепочке «вход → проходной выход». На сегменте линии — до 32 устройств, в
  // конце — терминатор 120 Ом, разветвлять линию можно только сплиттером.
  // Каналы приборов одной вселенной (512 каналов) не должны пересекаться.
  const dmxOuts = (d: Device) => d.ports.filter((p) => p.signal_type === 'dmx' && p.direction === 'output');
  const dmxCables = (d: Device, port: string) => connections.filter((c) => c.from.device === d.id && c.from.port === port);
  const dmxName = (d: Device) => d.tag ?? d.model;
  const dmxReached = new Set<string>();
  const branchWarned = new Set<string>();
  const warnBranch = (d: Device, n: number) => {
    if (branchWarned.has(d.id)) return;
    branchWarned.add(d.id);
    warnings.push({
      type: 'dmx_branch',
      device: d.id,
      message: `С выхода «${dmxName(d)}» DMX идёт по ${n} кабелям — линию DMX нельзя разветвлять Y-кабелем, поставьте DMX-сплиттер`,
      severity: 'medium',
    });
  };
  for (const desk of devices) {
    if (desk.type !== 'lighting_console') continue;
    dmxOuts(desk).forEach((out, index) => {
      const fixtures: Device[] = [];
      const segments: Array<{ from: Device; port: string }> = [{ from: desk, port: out.id }];
      while (segments.length) {
        const { from, port } = segments.shift()!;
        const first = dmxCables(from, port);
        if (first.length > 1) warnBranch(from, first.length);
        const queue = [...first];
        let loads = 0;
        while (queue.length) {
          const d = byId[queue.shift()!.to.device];
          if (!d || dmxReached.has(d.id)) continue;
          dmxReached.add(d.id);
          loads += 1;
          // Сплиттер — нагрузка этого сегмента, его выходы начинают новые сегменты той же вселенной
          if (d.type === 'dmx_splitter') {
            for (const o of dmxOuts(d)) segments.push({ from: d, port: o.id });
            continue;
          }
          if (d.type === 'light_fixture') fixtures.push(d);
          const next = dmxOuts(d).flatMap((o) => dmxCables(d, o.id));
          if (next.length > 1) warnBranch(d, next.length);
          const terminated = d.properties?.dmx_terminator === true;
          if (next.length === 0 && d.type === 'light_fixture' && !terminated) {
            warnings.push({
              type: 'dmx_no_terminator',
              device: d.id,
              message: `«${dmxName(d)}» — последний на линии DMX, но без терминатора 120 Ом: возможны сбои и мерцание`,
              severity: 'low',
              fix: { kind: 'set_property', label: `Включить терминатор на «${dmxName(d)}»`, device: d.id, property: 'dmx_terminator', value: true },
            });
          } else if (next.length > 0 && terminated) {
            warnings.push({
              type: 'dmx_terminator_middle',
              device: d.id,
              message: `На «${dmxName(d)}» включён терминатор, но линия DMX идёт дальше — терминатор ставят только на последнем приборе`,
              severity: 'medium',
              fix: { kind: 'set_property', label: `Выключить терминатор на «${dmxName(d)}»`, device: d.id, property: 'dmx_terminator', value: false },
            });
          }
          queue.push(...next);
        }
        if (loads > 32) {
          warnings.push({
            type: 'dmx_too_many',
            device: from.id,
            message: `На линии DMX от «${dmxName(from)}» ${loads} устройств — больше 32: разделите линию DMX-сплиттером`,
            severity: 'medium',
          });
        }
      }
      // Адреса приборов вселенной: в пределах 1–512 и без пересечений
      const universe = `«${dmxName(desk)}», вселенная ${index + 1}`;
      const ranges = fixtures.map((d) => {
        const start = num(d.properties?.dmx_address, 1);
        return { d, start, end: start + Math.max(1, num(d.properties?.dmx_channels, 1)) - 1 };
      });
      for (const r of ranges) {
        if (!Number.isInteger(r.start) || r.start < 1 || r.end > 512) {
          errors.push({
            type: 'dmx_address_range',
            device: r.d.id,
            message: `Адрес «${dmxName(r.d)}» (каналы ${r.start}–${r.end}) выходит за пределы вселенной DMX 1–512 (${universe})`,
            severity: 'high',
          });
        }
      }
      const reported = new Set<string>();
      const sorted = [...ranges].sort((a, b) => a.start - b.start);
      for (let i = 0; i < sorted.length; i++) {
        for (let j = i + 1; j < sorted.length && sorted[j].start <= sorted[i].end; j++) {
          const a = sorted[i];
          const b = sorted[j];
          // Одинаковый адрес и режим — приборы намеренно работают вместе
          if (a.start === b.start && a.end === b.end) continue;
          if (reported.has(b.d.id)) continue;
          reported.add(b.d.id);
          warnings.push({
            type: 'dmx_address_overlap',
            device: b.d.id,
            message: `Каналы «${dmxName(a.d)}» (${a.start}–${a.end}) и «${dmxName(b.d)}» (${b.start}–${b.end}) пересекаются (${universe}) — приборы будут реагировать на чужие каналы; задайте «${dmxName(b.d)}» адрес ${a.end + 1}`,
            severity: 'medium',
            fix: { kind: 'set_property', label: `Задать «${dmxName(b.d)}» адрес ${a.end + 1}`, device: b.d.id, property: 'dmx_address', value: a.end + 1 },
          });
        }
      }
    });
  }
  for (const d of devices) {
    if (d.type !== 'light_fixture' || dmxReached.has(d.id)) continue;
    const fed = connections.some((c) => c.to.device === d.id && portSignal(d, c.to.port) === 'dmx');
    errors.push({
      type: 'dmx_no_signal',
      device: d.id,
      message: fed
        ? `На «${dmxName(d)}» не приходит DMX: в цепочке нет пульта управления светом`
        : `На «${dmxName(d)}» не подан DMX — подключите вход DMX к пульту или к проходному выходу предыдущего прибора`,
      severity: 'high',
    });
  }

  // Длина кабеля относительно рекомендуемой для типа разъёма
  for (const c of connections) {
    const max = cableMaxLength(c.cable_type);
    const length = num(c.cable_length, 0);
    if (length > max) {
      // HDMI или USB между помещениями — типичная ошибка: для таких трасс есть удлинители
      const fromRoom = byId[c.from.device]?.room;
      const toRoom = byId[c.to.device]?.room;
      const betweenRooms = !!fromRoom && !!toRoom && fromRoom !== toRoom;
      const advice =
        betweenRooms && (c.cable_type === 'hdmi' || c.cable_type === 'usb')
          ? ' — между помещениями используйте HDBaseT-удлинитель или AV-over-IP'
          : ' — возможны потери сигнала';
      warnings.push({
        type: 'cable_length',
        device: c.from.device,
        connection: c.id,
        message: `Кабель ${String(c.cable_type).toUpperCase()} ${length} м превышает рекомендуемые ${max} м${advice}`,
        severity: 'low',
      });
    }
  }

  // Приёмник без кабеля на входе — и приёмник, до которого не доходит сигнал источника
  const upstream = (id: string): Set<string> => {
    const found = new Set<string>();
    const queue = [id];
    while (queue.length) {
      const cur = queue.shift()!;
      for (const c of signal) {
        // Вверх по течению: по кабелю против направления; связь двух
        // двунаправленных портов (коммутатор ↔ коммутатор) — в обе стороны
        const bothWays =
          portDirection(byId[c.from.device], c.from.port) === 'bidirectional' &&
          portDirection(byId[c.to.device], c.to.port) === 'bidirectional';
        const prev = c.to.device === cur ? c.from.device : bothWays && c.from.device === cur ? c.to.device : null;
        if (prev && prev !== id && !found.has(prev) && byId[prev]) {
          found.add(prev);
          queue.push(prev);
        }
      }
    }
    return found;
  };
  for (const d of devices) {
    const domain: Domain | null = AUDIO_SINKS.includes(d.type) ? 'audio' : VIDEO_SINKS.includes(d.type) ? 'video' : null;
    if (!domain) continue;
    if (incoming(d.id).length === 0) {
      errors.push({
        type: 'no_input',
        device: d.id,
        message: `На вход «${d.model}» (${SINK_RU[d.type] || d.type}) не подан сигнал — подключите источник`,
        severity: 'high',
      });
      continue;
    }
    if (reached[domain].has(d.id)) continue;
    // Сигнал сюда может прийти по непросмотренной ветви — «нет сигнала» не установлено
    if (unexamined[domain].has(d.id)) {
      warnings.push({
        type: 'analysis_incomplete',
        device: d.id,
        message: `Не удалось проверить, приходит ли ${domain === 'audio' ? 'звук' : 'видео'} на «${d.model}»: схема слишком разветвлённая, этот приёмник не попал в просмотренные ветви`,
        severity: 'medium',
      });
      continue;
    }
    const up = [...upstream(d.id)];
    const block = up.map((id) => blocked.get(id)).find(Boolean);
    const blockNote = block?.note;
    const hasSource = up.some((id) => (domain === 'audio' ? isAudioSource(byId[id]) : VIDEO_SOURCES.includes(byId[id].type)));
    // Ближайшее по цепочке устройство, которое коммутирует сигнал не «на все выходы»
    const router = up.map((id) => byId[id]).find((x) => routingMode(x) !== 'all' && x.ports.length > 0);
    const ROUTER_HINT = {
      select: 'проверьте выбранный вход на',
      matrix: 'проверьте таблицу коммутации (вход>выход) на',
      channel: 'проверьте, что вход и выход в одном канале (L/R, 1/2) на',
    } as const;
    const hint = blockNote
      ? blockNote
      : !hasSource
        ? `в подключённой цепочке нет источника (${domain === 'audio' ? 'микрофона, радиосистемы, компьютера' : 'камеры, плеера, компьютера'})`
        : router && routingMode(router) !== 'all'
          ? `${ROUTER_HINT[routingMode(router) as keyof typeof ROUTER_HINT]} «${router.model}»`
          : 'сигнал теряется по дороге — проверьте, что кабели идут в порты с этим сигналом (Ethernet-порт управления видео и звук не передаёт)';
    errors.push({
      type: 'no_signal',
      device: d.id,
      message: `На «${d.model}» не приходит ${domain === 'audio' ? 'звук' : 'видео'}: ${hint}`,
      severity: 'high',
      ...withFix(block?.fix),
    });
  }

  const incompleteSources = [...truncated.audio, ...truncated.video];
  return {
    valid: errors.length === 0,
    signal_flows: [...audioFlows, ...videoFlows],
    warnings,
    errors,
    ...(incompleteSources.length
      ? { incomplete: { sources: [...new Set(incompleteSources)], sinks: [...new Set([...unexamined.audio, ...unexamined.video])] } }
      : {}),
  };
}

/** Скорость сетевого порта по умолчанию, Мбит/с (Gigabit Ethernet). */
export const DEFAULT_PORT_MBPS = 1000;
/** Поток IP-камеры или стримера без указанного битрейта, Мбит/с. */
const DEFAULT_STREAM_MBPS = 20;

/** Скорость порта устройства: у коммутатора — свойство port_speed_mbps. */
function portSpeed(d: Device | undefined): number {
  return num(d?.properties?.port_speed_mbps, DEFAULT_PORT_MBPS);
}

export interface LinkLoad {
  /** Источник потока (кодер, IP-камера) → битрейт, Мбит/с. */
  streams: Map<string, number>;
  /** Кто принимает потоки за этим кабелем (декодеры): каждому нужен один поток. */
  receivers: Set<string>;
}

/**
 * Нагрузка сетевых кабелей потоками видео. Подписки (IGMP) в модели нет, поэтому
 * оценка: по кабелю идёт не больше потоков, чем приёмников за ним, и не больше,
 * чем источников перед ним; берутся самые «тяжёлые» потоки.
 */
export function networkLoad(flows: SignalFlow[], byId: Record<string, Device>, connections: Connection[]): Map<string, LinkLoad> {
  const load = new Map<string, LinkLoad>();
  const isNet = (d: Device | undefined, port: string) => d?.ports.find((p) => p.id === port)?.signal_type === 'network';
  for (const f of flows) {
    if (f.type !== 'video' || !f.entry_ports) continue;
    const cables: string[] = [];
    let stream: { id: string; mbps: number } | null = null;
    let receiver = '';
    for (let i = 1; i < f.path.length; i++) {
      const prev = f.path[i - 1];
      const cur = f.path[i];
      const entry = f.entry_ports[i];
      const cable =
        connections.find((c) => c.from.device === prev && c.to.device === cur && c.to.port === entry) ??
        connections.find((c) => c.to.device === prev && c.from.device === cur && c.from.port === entry);
      if (!cable || !isNet(byId[cable.from.device], cable.from.port) || !isNet(byId[cable.to.device], cable.to.port)) continue;
      // Кто отправил поток в сеть: устройство, из которого сигнал впервые вышел в сетевой кабель
      stream ??= { id: prev, mbps: num(byId[prev]?.properties?.bitrate_mbps, DEFAULT_STREAM_MBPS) };
      cables.push(cable.id);
      receiver = cur;
    }
    if (!stream) continue;
    for (const id of cables) {
      const entry = load.get(id) ?? { streams: new Map<string, number>(), receivers: new Set<string>() };
      entry.streams.set(stream.id, stream.mbps);
      entry.receivers.add(receiver);
      load.set(id, entry);
    }
  }
  return load;
}

/** Итог по кабелю: сколько Мбит/с из скольких и какие потоки (самые тяжёлые, не больше числа приёмников). */
export function linkUsage(load: LinkLoad, from: Device | undefined, to: Device | undefined) {
  const k = Math.min(load.streams.size, load.receivers.size);
  const heaviest = [...load.streams.entries()].sort((x, y) => y[1] - x[1]).slice(0, k);
  return {
    total: heaviest.reduce((acc, [, mbps]) => acc + mbps, 0),
    capacity: Math.min(portSpeed(from), portSpeed(to)),
    sources: heaviest.map(([id]) => id),
  };
}

function networkLoadIssues(flows: SignalFlow[], byId: Record<string, Device>, connections: Connection[]): SimIssue[] {
  const issues: SimIssue[] = [];
  for (const [id, load] of networkLoad(flows, byId, connections)) {
    const c = connections.find((x) => x.id === id)!;
    const a = byId[c.from.device];
    const b = byId[c.to.device];
    const { total, capacity, sources } = linkUsage(load, a, b);
    if (total <= capacity) continue;
    const names = sources.map((x) => byId[x]?.tag ?? byId[x]?.model ?? x).join(', ');
    issues.push({
      type: 'bandwidth',
      device: c.from.device,
      connection: c.id,
      message: `По кабелю${c.label ? ` ${c.label}` : ''} между «${a.tag ?? a.model}» и «${b.tag ?? b.model}» идут потоки видео ${names} — ${total} Мбит/с больше ${capacity >= 1000 ? `${capacity / 1000} Гбит/с` : `${capacity} Мбит/с`}: изображение будет с артефактами или пропадёт; нужен канал быстрее (10 Гбит/с, SFP+) или меньше потоков через этот кабель`,
      severity: 'medium',
    });
  }
  return issues;
}

const isLanPort = (d: Device | undefined, portId: string) => {
  const p = d?.ports.find((x) => x.id === portId);
  return !!p && p.type === 'cat6' && (p.signal_type === 'network' || p.signal_type === 'digital_audio');
};
/** Через эти устройства сеть идёт дальше; остальные — оконечные. */
const NETWORK_NODES = new Set(['network_switch', 'poe_injector']);

/** Устройства в той же сети, что и заданные: по сетевым кабелям через коммутаторы. */
export function sameNetwork(start: string[], byId: Record<string, Device>, connections: Connection[]): Set<string> {
  const found = new Set<string>(start);
  const queue = [...start];
  while (queue.length) {
    const cur = queue.shift()!;
    for (const c of connections) {
      const end = c.from.device === cur ? { here: c.from.port, other: c.to } : c.to.device === cur ? { here: c.to.port, other: c.from } : null;
      if (!end || !isLanPort(byId[cur], end.here) || !isLanPort(byId[end.other.device], end.other.port)) continue;
      if (found.has(end.other.device)) continue;
      found.add(end.other.device);
      // Дальше сеть идёт только через коммутаторы (и от стартовых устройств)
      if (NETWORK_NODES.has(byId[end.other.device]?.type)) queue.push(end.other.device);
    }
  }
  return found;
}

function controlIssues(devices: Device[], byId: Record<string, Device>, connections: Connection[]): SimIssue[] {
  const controllers = devices.filter((d) => d.type === 'controller');
  if (controllers.length === 0) return [];
  const name = (d: Device) => d.tag ?? d.model;
  const net = sameNetwork(
    controllers.map((d) => d.id),
    byId,
    connections
  );
  const issues: SimIssue[] = [];
  for (const d of devices) {
    const inputs = d.ports.filter((p) => (p.signal_type === 'rs232' || p.signal_type === 'ir') && p.direction === 'input');
    if (inputs.length === 0) continue;
    const wired = connections.some(
      (c) => c.to.device === d.id && inputs.some((p) => p.id === c.to.port) && byId[c.from.device]?.type === 'controller'
    );
    if (wired || net.has(d.id)) continue;
    const kinds = [...new Set(inputs.map((p) => (p.signal_type === 'ir' ? 'ИК' : 'RS-232')))].join(' или ');
    issues.push({
      type: 'not_controlled',
      device: d.id,
      message: `«${name(d)}» не подключён к системе управления: подключите ${kinds} от контроллера «${name(controllers[0])}»${d.ports.some((p) => isLanPort(d, p.id)) ? ' или подключите устройство к той же сети' : ''}`,
      severity: 'low',
    });
  }
  for (const panel of devices) {
    if (panel.type !== 'touch_panel' || net.has(panel.id)) continue;
    if (!connections.some((c) => c.from.device === panel.id || c.to.device === panel.id)) continue;
    issues.push({
      type: 'panel_no_controller',
      device: panel.id,
      message: `Сенсорная панель «${name(panel)}» не в одной сети с контроллером «${name(controllers[0])}» — кнопки панели ничем не управляют`,
      severity: 'medium',
    });
  }
  return issues;
}
