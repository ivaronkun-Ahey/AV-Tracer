import { test, expect, Page } from '@playwright/test';
import { readFileSync } from 'node:fs';

function collectErrors(page: Page) {
  const errors: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  page.on('pageerror', (e) => errors.push(String(e)));
  return errors;
}

test('питание: пример с ИБП и PoE, выключение усилителя, исправление, сводка и CSV', async ({ page }) => {
  const errors = collectErrors(page);
  page.on('dialog', (d) => d.accept());
  await page.goto('/');
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await page.getByRole('button', { name: 'Примеры' }).click();
  await page.getByText('Электропитание аппаратной').click();
  await expect(page.getByText('Устройств: 11')).toBeVisible();

  // Схема рабочая; в панели симуляции — сводка по питанию
  await page.getByRole('button', { name: 'Симуляция' }).click();
  await expect(page.getByText('Система собрана корректно')).toBeVisible();
  const summary = page.getByTestId('power-summary');
  await expect(summary.getByText(/^Потребление \d/)).toBeVisible();
  await expect(summary.getByText(/NSW-01 · PoE: 25 из 190 Вт/)).toBeVisible();
  await page.keyboard.press('Escape');

  // Откуда питание у коммутатора — видно в свойствах
  await page.getByText('NSW-01 ·').first().click();
  await expect(page.getByTestId('power-state')).toHaveText('Работает · питание: PDU-01, розетка 1');
  await page.getByRole('button', { name: 'Все устройства' }).click();

  // Выключаем усилитель — колонки без звука, «Исправить» включает его обратно
  await page.getByText('AMP-01 ·').first().click();
  await page.getByLabel('Питание включено').click();
  await expect(page.getByTestId('power-state')).toHaveText('Выключено');
  await page.getByRole('button', { name: 'Симуляция' }).click();
  await expect(page.getByText('Найдены ошибки')).toBeVisible();
  await expect(page.getByText(/не приходит звук: «AMP-01» выключен/).first()).toBeVisible();
  await page.getByRole('button', { name: 'Исправить: Включить питание «AMP-01»' }).first().click();
  await expect(page.getByText('Система собрана корректно')).toBeVisible();
  await page.keyboard.press('Escape');

  // Автосейв (отложен до 0,4 с) — формат 6, у усилителя выключатель и вход питания
  const autosave = () => page.evaluate(() => JSON.parse(localStorage.getItem('av-tracer:autosave') || '{}'));
  const ampOf = (doc: { devices?: Array<{ tag: string; properties: Record<string, unknown> }> }) =>
    doc.devices?.find((d) => d.tag === 'AMP-01');
  await expect.poll(async () => ampOf(await autosave())?.properties.power_on).toBe(true);
  const saved = await autosave();
  expect(saved.schemaVersion).toBe(6);
  expect(saved.devices.find((d: { tag: string }) => d.tag === 'AMP-01').ports.some((p: { id: string }) => p.id === 'pwr_in')).toBe(true);

  // Таблица потребления для Excel
  await page.getByRole('button', { name: 'Экспорт' }).click();
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByText('Электропитание (CSV)').click()]);
  const csv = readFileSync((await download.path())!, 'utf8');
  expect(csv).toContain('AMP-01');
  expect(csv).toContain('PoE (802.3af)');
  expect(csv).toContain('Итого по проекту');
  expect(errors).toEqual([]);
});

test('кабели питания можно скрыть с холста через меню «Вид»', async ({ page }) => {
  page.on('dialog', (d) => d.accept());
  await page.goto('/');
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await page.getByRole('button', { name: 'Вид', exact: true }).click();
  await page.getByText('Кабели питания').click();
  await page.keyboard.press('Escape');
  await expect
    .poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('av-tracer:prefs') || '{}').showPowerCables))
    .toBe(false);
});
