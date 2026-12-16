const assert = require('node:assert/strict');
const { test } = require('node:test');
const { until, withWindow } = require('@lengmoxxl/wangcai-testkit');
const { lists, createWorkspace, openView, shown, frontPane } = require('./terminal-ui.cjs');

test('closing the last shell leaves the selected permanent tab alone', () => withWindow('terminal-switch', lists, async ({ page }) => {
  await createWorkspace(page);
  await openView(page, '文件');
  await page.locator('.sidebar-panel[data-plugin=files]:visible').waitFor();
  await openView(page, '终端');
  await page.locator(`${shown} .terminal-session-close`).evaluate(close => {
    close.click();
    document.querySelector('.sidebar-tab [role=tab]').click();
  });
  const tabs = page.locator('.sidebar-tab:visible [role=tab]');
  await until(async () => await tabs.count() === 2);
  assert.deepEqual(await tabs.allTextContents(), ['文件', '终端']);
  assert.equal(await tabs.first().getAttribute('aria-selected'), 'true');
}));

test('two simultaneous closes remove both shells and keep the remaining one selected', () => withWindow('terminal-closes', lists, async ({ page }) => {
  await createWorkspace(page);
  await openView(page, '终端');
  const sessions = page.locator(`${shown} .terminal-session`);
  await page.locator(`${shown} .terminal-new`).evaluate(button => { button.click(); button.click(); });
  await until(async () => await sessions.count() === 3);
  await sessions.evaluateAll(items => {
    for (const item of items.slice(1)) item.querySelector('.terminal-session-close').click();
  });
  await until(async () => await sessions.count() === 1);
  assert.equal(await sessions.locator('[aria-selected=true]').textContent(), 't1');
}));

test('selecting another shell while the front one closes leaves the keyboard in the chosen shell', () => withWindow('terminal-close-focus', lists, async ({ page }) => {
  await createWorkspace(page);
  await openView(page, '终端');
  const sessions = page.locator(`${shown} .terminal-session`);
  await page.locator(`${shown} .terminal-new`).click();
  await until(async () => await sessions.count() === 2);
  const field = page.locator(`${frontPane} .xterm-helper-textarea`);
  await field.focus();
  // Both clicks precede the reply from the machine.
  await sessions.evaluateAll(([first, second]) => {
    second.querySelector('.terminal-session-close').click();
    first.querySelector('[role=tab]').click();
  });
  await until(async () => await sessions.count() === 1);
  assert.equal(await sessions.locator('[aria-selected=true]').textContent(), 't1');
  await until(() => field.evaluate(input => input === document.activeElement));
}));
