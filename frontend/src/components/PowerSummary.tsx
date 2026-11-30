import React, { useMemo } from 'react';
import { Box, Typography, Table, TableBody, TableCell, TableHead, TableRow, LinearProgress } from '@mui/material';
import { useAppSelector } from '../store';
import { formatWatts, powerReport } from '../features/powerReport';
import { deviceTags } from '../data/deviceTags';
import { ampsOf, POE_LABEL, PowerTotals } from '../sim/power';
import { RACK_HEAT_LIMIT_W, rackVentilation } from '../data/racks';

const fmt = (n: number) => String(Math.round(n * 10) / 10).replace('.', ',');

/**
 * Сводка электропитания в панели симуляции: сколько потребляет система, по
 * помещениям и шкафам; нагрузка блоков розеток и ИБП; бюджеты PoE коммутаторов.
 */
const PowerSummary: React.FC = () => {
  const devices = useAppSelector((s) => s.canvas.devices);
  const connections = useAppSelector((s) => s.canvas.connections);
  const rooms = useAppSelector((s) => s.canvas.rooms);
  const racks = useAppSelector((s) => s.canvas.racks);
  const report = useMemo(() => powerReport({ devices, connections, rooms, racks }), [devices, connections, rooms, racks]);
  const tags = useMemo(() => deviceTags(devices), [devices]);
  const { total, analysis } = report;
  if (total.devices === 0) return null;

  const groups: Array<[string, PowerTotals]> = [
    ...report.rooms.map((g) => [g.name, g.totals] as [string, PowerTotals]),
    ...report.racks.map((g) => {
      const rack = racks.find((r) => r.name === g.name);
      const hot = !!rack && g.totals.watts > RACK_HEAT_LIMIT_W[rackVentilation(rack)];
      return [`шкаф ${g.name}${hot ? ' — перегрев' : ''}`, g.totals] as [string, PowerTotals];
    }),
  ];
  const loads = [
    ...analysis.sources.map((s) => ({
      id: s.device,
      title: `${tags[s.device]}: ${formatWatts(s.watts)} из ${formatWatts(s.ratingW)}${s.onBattery ? ` · от батареи${s.runtimeMin !== undefined ? ` ≈ ${s.runtimeMin} мин` : ''}` : ''}`,
      value: s.watts,
      max: s.ratingW,
    })),
    ...analysis.poe.map((p) => ({
      id: p.device,
      title: `${tags[p.device]} · PoE: ${fmt(p.wattsMax)} из ${fmt(p.budgetW)} Вт (${p.ports} устр., ${POE_LABEL[p.standard]})`,
      value: p.wattsMax,
      max: p.budgetW,
    })),
  ];

  return (
    <Box data-testid="power-summary">
      <Typography variant="subtitle2" color="text.secondary" gutterBottom>
        Электропитание
      </Typography>
      <Typography variant="body2" sx={{ mb: 1 }}>
        Потребление <b>{formatWatts(total.watts)}</b> ({fmt(total.amps)} А) · наибольшее {formatWatts(total.wattsMax)} (
        {fmt(ampsOf(total.wattsMax))} А) · тепловыделение {total.btu} БТЕ/ч
        {total.unpowered > 0 && (
          <Box component="span" sx={{ color: 'warning.main' }}>
            {' '}
            · без питания или выключено: {total.unpowered}
          </Box>
        )}
      </Typography>
      {groups.length > 0 && (
        <Table size="small" sx={{ mb: 1, '& td, & th': { py: 0.25, px: 1, borderColor: '#30363d' } }}>
          <TableHead>
            <TableRow>
              <TableCell />
              <TableCell align="right">Сейчас</TableCell>
              <TableCell align="right">Наибольшее</TableCell>
              <TableCell align="right">Ток, А</TableCell>
              <TableCell align="right">БТЕ/ч</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {groups.map(([name, t]) => (
              <TableRow key={name}>
                <TableCell>{name}</TableCell>
                <TableCell align="right">{formatWatts(t.watts)}</TableCell>
                <TableCell align="right">{formatWatts(t.wattsMax)}</TableCell>
                <TableCell align="right">{fmt(t.amps)}</TableCell>
                <TableCell align="right">{t.btu}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
      {loads.map((l) => {
        const pct = l.max > 0 && Number.isFinite(l.max) ? (l.value / l.max) * 100 : 0;
        return (
          <Box key={`${l.id}:${l.title}`} sx={{ mb: 0.75 }}>
            <Typography variant="caption">{l.title}</Typography>
            <LinearProgress
              variant="determinate"
              value={Math.min(100, pct)}
              color={pct > 100 ? 'error' : pct > 80 ? 'warning' : 'success'}
              sx={{ height: 5, borderRadius: 3 }}
            />
          </Box>
        );
      })}
      <Typography variant="caption" color="text.secondary" component="p">
        Потребление ориентировочное; ток — при 230 В и cos φ ≈ 0,9. Без кабеля питания устройство включено в розетку своего помещения.
      </Typography>
    </Box>
  );
};

export default PowerSummary;
