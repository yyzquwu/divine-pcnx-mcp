// Read only: recognize the non-interactive Home login spinner, never a form or consent prompt.
export async function loginTransition(page, selector, origin) {
  try {
    if (page.url() !== `${origin}/#/home` || await page.getByRole('button', {name:'Discard', exact:true}).isVisible()
      || await page.locator('[id^="nxSubmitButton_"]:visible').count()) return false;
    const dialogs = page.locator(selector), texts = await dialogs.allTextContents();
    return texts.length > 0 && texts.length <= 4
      && texts.every(t => /^(?:Waiting\s+)?Logging you in(?:\.{3}|…)\s*$/i.test(t.trim()))
      && await dialogs.locator('button,input,select,textarea,a[href],[role="button"],[role="textbox"],[role="combobox"],[role="checkbox"],[role="switch"],[tabindex]:not([tabindex="-1"]),[contenteditable]:not([contenteditable="false"])').count() === 0;
  } catch { return false; }
}
