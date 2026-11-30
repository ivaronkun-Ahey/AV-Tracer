import React, { useMemo } from 'react';
import { Box, Typography, FormControlLabel, Switch, TextField, Button, LinearProgress } from '@mui/material';
import BuildIcon from '@mui/icons-material/Build';
import { useAppDispatch, useAppSelector } from '../store';
import { updateDeviceProperty } from '../features/canvasSlice';
import { Device, PowerSupply, SimFix } from '../types/device.types';
import {
  analyzePower,
  ampsOf,
  hasPowerSwitch,
  poeClassOf,
  powerSupplyOf,
  PowerAnalysis,
  POE_LABEL,
  SUPPLY_LABEL,
} from '../sim/power';
import { portLabel } from '../data/labels';
import { feedText } from '../features/powerReport';
import NumberField from './NumberField';

const fmt = (n: number) => String(Math.round(n * 10) / 10).replace('.', ',');

/**
 * Питание устройства в панели свойств: состояние и откуда питание, выключатель,
 * выбор источника (PoE или блок питания), потребление; у блоков розеток и ИБП —
 * нагрузка и розетки, у коммутатора — бюджет PoE.
 */
const PowerSection: React.FC<{ device: Device }> = ({ device }) => {
  const dispatch = useAppDispatch();
  const devices = useAppSelector((s) => s.canvas.devices);
  const connections = useAppSelector((s) => s.canvas.connections);
  const analysis: PowerAnalysis = useMemo(() => analyzePower(devices, connections), [devices, connections]);
  const state = analysis.devices[device.id];
  const supply = powerSupplyOf(device);
  const source = analysis.sources.find((x) => x.device === device.id);
  const poe = analysis.poe.find((x) => x.device === device.id);
  if (!supply && !source && !poe) return null;

  const set = (property: string, value: boolean | number | string) =>
    dispatch(updateDeviceProperty({ id: device.id, property, value }));
  const applyFix = (fix: SimFix) => {
    if (fix.kind === 'set_property') dispatch(updateDeviceProperty({ id: fix.device, property: fix.property, value: fix.value }));
  };

  const options = device.specs?.power_source_options;
  const consumption = device.properties.consumption_w;
  const max = typeof device.specs?.consumption_max_w === 'number' ? device.specs.consumption_max_w : undefined;
  const outlets = device.ports.filter((p) => p.signal_type === 'mains' && p.direction === 'output');

  return (
    <Box sx={{ mt: 1, mb: 1 }} data-testid="power-section">
      <Typography variant="subtitle2" color="text.secondary" gutterBottom>
        Питание
      </Typography>

      {supply && state && (
        <>
          <Typography variant="body2" sx={{ mb: 0.5 }}>
            {SUPPLY_LABEL[supply]}
            {supply === 'poe' ? ` · нужен ${POE_LABEL[poeClassOf(device)]}` : ''}
          </Typography>
          <Typography
            variant="body2"
            sx={{ mb: 1, fontWeight: 600, color: state.powered ? 'success.main' : state.switchedOn ? 'error.main' : 'text.secondary' }}
            data-testid="power-state"
          >
            {state.powered
              ? `${state.onBattery ? 'Работает от батареи' : 'Работает'} · питание: ${feedText(state.feed, devices)}`
              : state.switchedOn
                ? `Нет питания: ${state.reason}`
                : 'Выключено'}
          </Typography>
          {!state.powered && state.switchedOn && state.fix && (
            <Button size="small" variant="outlined" startIcon={<BuildIcon />} onClick={() => applyFix(state.fix!)} sx={{ mb: 1 }}>
              {state.fix.label}
            </Button>
          )}
          {hasPowerSwitch(device) && (
            <FormControlLabel
              sx={{ display: 'flex', mb: 0.5 }}
              control={<Switch checked={device.properties.power_on !== false} onChange={(e) => set('power_on', e.target.checked)} />}
              label={<Typography variant="body2">Питание включено</Typography>}
            />
          )}
          {Array.isArray(options) && options.length > 1 && (
            <TextField
              select
              label="Источник питания"
              size="small"
              fullWidth
              value={String(device.properties.power_source ?? supply)}
              onChange={(e) => set('power_source', e.target.value)}
              SelectProps={{ native: true }}
              InputLabelProps={{ shrink: true }}
              sx={{ mb: 1.5 }}
            >
              {options.map((o) => (
                <option key={String(o)} value={String(o)}>
                  {o === 'poe' ? POE_LABEL[poeClassOf(device)] : SUPPLY_LABEL[o as PowerSupply] ?? String(o)}
                </option>
              ))}
            </TextField>
          )}
          {typeof consumption === 'number' && supply !== 'phantom' && (
            <NumberField
              key={`${device.id}:consumption_w`}
              label="Потребление (Вт)"
              size="small"
              fullWidth
              value={consumption}
              helperText={`ориентировочно${max !== undefined && max > consumption ? `; наибольшее — ${fmt(max)} Вт` : ''}`}
              onCommit={(n) => set('consumption_w', Math.max(0, n))}
              sx={{ mb: 1.5 }}
            />
          )}
        </>
      )}

      {poe && (
        <LoadBar
          title={`PoE: ${fmt(poe.wattsMax)} из ${fmt(poe.budgetW)} Вт (${poe.ports} устр., порты до ${POE_LABEL[poe.standard]})`}
          value={poe.wattsMax}
          max={poe.budgetW}
        />
      )}

      {source && (
        <>
          <LoadBar
            title={`Нагрузка: ${fmt(source.watts)} Вт (${fmt(ampsOf(source.watts))} А) из ${fmt(source.ratingW)} Вт; наибольшая — ${fmt(source.wattsMax)} Вт`}
            value={source.watts}
            max={source.ratingW}
          />
          {source.onBattery && (
            <Typography variant="caption" color="warning.main" sx={{ display: 'block', mb: 1 }}>
              Работает от батареи{source.runtimeMin !== undefined ? `: примерно ${source.runtimeMin} мин при текущей нагрузке` : ''}
            </Typography>
          )}
          <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mb: 0.5 }}>
            {source.lines ? 'Групповые линии' : 'Розетки'} (занято {source.outletsUsed} из {source.outletsTotal})
          </Typography>
          {source.lines?.map((line) => {
            const plugged = connections.find((c) => c.from.device === device.id && c.from.port === line.port);
            const to = plugged && devices.find((d) => d.id === plugged.to.device);
            const key = `outlet:${line.port}`;
            return (
              <Box key={line.port} sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 0.5 }} data-testid={`panel-line-${line.label}`}>
                <Switch
                  size="small"
                  checked={device.properties[key] !== false}
                  onChange={(e) => set(key, e.target.checked)}
                  inputProps={{ 'aria-label': `Автомат ${line.label}` }}
                />
                <Box sx={{ flex: 1, minWidth: 0 }}>
                  <Typography variant="body2" noWrap>
                    {line.label} — {to ? to.tag ?? to.model : 'свободна'}
                  </Typography>
                  <Typography variant="caption" sx={{ color: line.tripped ? 'error.main' : 'text.secondary' }}>
                    {line.tripped ? 'сработал от перегрузки · ' : ''}
                    {fmt(line.watts)} Вт ({fmt(ampsOf(line.watts))} А)
                  </Typography>
                </Box>
                <NumberField
                  key={`${device.id}:breaker:${line.port}`}
                  label="А"
                  size="small"
                  value={line.breakerA}
                  onCommit={(n) => n > 0 && set(`breaker:${line.port}`, n)}
                  sx={{ width: 64 }}
                  inputProps={{ 'aria-label': `Номинал автомата ${line.label}, А` }}
                />
              </Box>
            );
          })}
          {!source.lines && outlets.map((p) => {
            const plugged = connections.find((c) => c.from.device === device.id && c.from.port === p.id);
            const to = plugged && devices.find((d) => d.id === plugged.to.device);
            const key = `outlet:${p.id}`;
            const switchable = typeof device.properties[key] === 'boolean';
            const label = `${portLabel(p).replace('PWR OUT ', 'Розетка ')} — ${to ? to.tag ?? to.model : 'свободна'}`;
            return switchable ? (
              <FormControlLabel
                key={p.id}
                sx={{ display: 'flex', mb: 0 }}
                control={<Switch size="small" checked={device.properties[key] !== false} onChange={(e) => set(key, e.target.checked)} />}
                label={<Typography variant="body2">{label}</Typography>}
              />
            ) : (
              <Typography key={p.id} variant="body2" sx={{ py: 0.25 }}>
                {label}
              </Typography>
            );
          })}
        </>
      )}
    </Box>
  );
};

const LoadBar: React.FC<{ title: string; value: number; max: number }> = ({ title, value, max }) => {
  const pct = max > 0 && Number.isFinite(max) ? Math.min(100, (value / max) * 100) : 0;
  const color = pct > 100 || value > max ? 'error' : pct > 80 ? 'warning' : 'success';
  return (
    <Box sx={{ mb: 1 }}>
      <Typography variant="caption" sx={{ display: 'block', mb: 0.5 }}>
        {title}
      </Typography>
      <LinearProgress variant="determinate" value={pct} color={color} sx={{ height: 6, borderRadius: 3 }} />
    </Box>
  );
};

export default PowerSection;
