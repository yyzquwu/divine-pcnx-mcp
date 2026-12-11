export async function visibleOnce(locator) {
  await locator.waitFor({ state: 'visible' });
  return await locator.count() === 1;
}

export function visibleReportFrame(frame) {
  return visibleOnce(frame.locator('iframe[id$="_iframe"]:visible'));
}

export function selectCsvFormat(frame) {
  return frame.locator('#FormatOptions').selectOption({ label: 'Separated Values (CSV)' });
}
