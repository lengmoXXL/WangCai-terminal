// What a case does to the window's own chrome, and the selectors for this plugin's panes: shared by every case here so
// opening a workspace or a view has one implementation.
const { writeFileSync } = require('node:fs');
const { join } = require('node:path');
const testkit = require('@lengmoxxl/wangcai-testkit');

/** The plugins these cases drive. */
const lists = { workspaces: [{ id: 'terminal-agent', config: { gpuAcceleration: false } }], tabs: ['files', 'terminal'] };

const withHome = (prefix, body) => testkit.withHome(prefix, lists, (app) => {
  // The testkit installs Core. Mark it current so firstWindow() never returns the temporary upgrade window.
  const { version } = require(join(testkit.wangcaiApp(), 'desktop/package.json'));
  writeFileSync(join(app.home, '.local/share/wangcai/app-version'), version);
  return body(app);
});

const withWindow = (prefix, body) => withHome(prefix, async ({ home, open }) => {
  const { page } = await open();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  return body({ home, page, errors });
});

const { ACTIVE_TERMINAL, terminalShows } = testkit;

const createWorkspace = async (page) => {
  // The current Core opens the menu on empty space below the workspace rows.
  const box = await page.locator('.workspaces').boundingBox();
  await page.mouse.click(box.x + box.width / 2, box.y + box.height - 4, { button: 'right' });
  await page.locator('#workspace-row-menu').getByRole('menuitem', { name: '新建 本机', exact: true }).click();
  await terminalShows(page, /\S/);
};

/** Opens a view in the sidebar; the permanent tab is drawn once a workspace is in front. */
const openView = async (page, name) => {
  await page.getByRole('tablist', { name: '侧栏标签页' }).getByRole('tab', { name, exact: true }).click();
  const view = page.getByRole('tabpanel', { name, exact: true });
  await (name === '终端' ? view.locator('.terminal-view') : view).waitFor();
};

// Every panel of this plugin, hidden ones included, and that panel as the window shows it.
const panel = '.sidebar-panel[data-plugin=terminal]';
const shown = `${panel}:visible`;
/** The pane of the shell the sidebar tab has in front. */
const frontPane = `${shown} .terminal-pane:not([hidden])`;

module.exports = { withHome, withWindow, ACTIVE_TERMINAL, createWorkspace, openView, panel, shown, frontPane };
