// What a case does to the window's own chrome, and the selectors for this plugin's panes: shared by every case here so
// opening a workspace or a view has one implementation.
const { withHome: sharedHome, withWindow: sharedWindow } = require('./shared-app.cjs');

/** The plugins these cases drive. */
const lists = { workspaces: [{ id: 'terminal-agent', config: { gpuAcceleration: false } }], tabs: ['files', 'terminal'] };

const ACTIVE_TERMINAL = '.terminal-pane.active';
const terminalShows = (page, text) => page.locator(ACTIVE_TERMINAL).locator('.xterm-screen').filter({ hasText: text }).waitFor();

const withHome = (prefix, body) => sharedHome(prefix, lists, body);
const withWindow = (prefix, body) => sharedWindow(prefix, lists, body);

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
