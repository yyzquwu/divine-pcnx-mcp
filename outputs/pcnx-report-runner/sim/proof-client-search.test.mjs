import assert from 'node:assert/strict';

export async function proveHomeCommaSpacing(page) {
  const search = page.getByRole('textbox', { name: 'What can I help you find?', exact: true });
  const hit = page.getByRole('row').filter({ hasText: 'Synthetic, Alpha (000901)' });
  const spaces = ['', ' ', '  '];
  try {
    for (const before of spaces) for (const after of spaces) {
      const query = `Synthetic${before},${after}Alpha`;
      await search.fill(query);
      assert.equal(await hit.count(), 1, JSON.stringify(query));
    }
  } finally {
    await search.clear();
  }
}
