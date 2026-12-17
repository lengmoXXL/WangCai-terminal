const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');
const { openMachine } = require('@lengmoxxl/sdk');
const { Terminal } = require('@xterm/headless');
const { until, wangcaiApp, withHome, withWindow } = require('@lengmoxxl/wangcai-testkit');
const { lists, ACTIVE_TERMINAL, createWorkspace, openView, panel, shown, frontPane } = require('./terminal-ui.cjs');

const windowTopic = (topic) => `\u001fwindow:${topic}`;

// The bar the one tab holds its shells in.
const bar = `${shown} .terminal-bar`;
const sessionNames = (page) => page.locator(`${bar} [role=tab]`).allTextContents();
const frontName = (page) => page.locator(`${bar} [aria-selected=true]`).textContent();
// The workspace rows the window draws, in their order.
const tabs = (page) => page.getByRole('tablist', { name: '工作区', exact: true }).getByRole('tab');

// The shells the plugin's own book holds, per workspace: one it was never asked to close stays in the book, so the
// newest entry is the shell the pane is reading.
const book = (home) => JSON.parse(readFileSync(join(home, '.local/share/wangcai/data/terminal/sessions.json'), 'utf8'));
const newestSession = (home) => Object.values(book(home)).flatMap((tab) => tab.shells).at(-1).session;
const binary = join(wangcaiApp(), 'wangcaicli/dist/debug/wangcai');

// The pane draws its rows on a canvas, which tells a test nothing, so its text is read off the stream the node sends
// it and parsed into a terminal of the size the pane held at the attach.
const watch = async (test, home, sessionId) => {
  const node = await openMachine({ type: 'local', binary, env: { HOME: home } });
  // The rows are read off buffer.active, which xterm hands out only with the proposed API allowed.
  const terminal = new Terminal({ cols: 80, rows: 24, scrollback: 10_000, allowProposedApi: true });
  const pty = await node.pty.attach(sessionId);
  pty.onSnapshot((snapshot) => { terminal.reset(); terminal.resize(snapshot.cols, snapshot.rows); terminal.write(snapshot.data); });
  pty.onData((output) => terminal.write(output.data));
  const rows = () => Array.from({ length: terminal.buffer.active.length }, (_, y) => terminal.buffer.active.getLine(y)?.translateToString(true) ?? '');
  const close = () => { node.disconnect(); terminal.dispose(); };
  test.after(close);
  // A reading is of one run of the node: a connection that drops is not chased again, which is what keeps a case
  // that failed halfway from holding the run open.
  node.onState((state) => { if (state.status === 'connecting') close(); });
  return {
    // What it printed, its rows run together the way a line the pane wrapped runs on into the next one.
    text: () => rows().join(''),
    size: () => ({ cols: terminal.cols, rows: terminal.rows }),
  };
};

// A pane drops input while it is between attachments, so the line is typed again until the shell answers.
const typeUntil = (page, scope, command, observed) => until(observed, {
  act: async () => {
    await page.locator(`${scope} .xterm-helper-textarea`).click();
    await page.keyboard.type(command);
    await page.keyboard.press('Enter');
  },
});

test('the terminal view opens its own shell in the sidebar, reattaches it and closes it with its workspace', { timeout: 180000 }, (test) => withHome('wangcai-terminal', lists, async ({ home, open }) => {
  const directory = join(home, '示例 project');
  // The SDK reads server.json from the home it is told, which is this case's own node, not the one a dev run left.
  const machine = () => openMachine({ type: 'local', binary, env: { HOME: home } });
  mkdirSync(directory);

  let { page, close } = await open();
  await page.locator('.workspaces').waitFor();
  assert.equal(await page.locator('.sidebar-tab').count(), 0, 'no workspace draws no tabs');
  assert.equal(await page.locator('.sidebar-right').isVisible(), false, 'and hides the sidebar');

  await createWorkspace(page);
  const workspace = await page.evaluate(async () => (await window.wangcai.call('request', 'terminal-agent', 'config')).workspaces[0]);
  await typeUntil(page, ACTIVE_TERMINAL, `cd '${directory}'`, async () => (await tabs(page).filter({ hasText: '示例 project' }).count()) > 0);

  await openView(page, '终端');
  await page.locator(shown).waitFor();
  assert.equal(await page.locator(shown).getAttribute('aria-label'), '终端', 'the workspace\'s terminals share one tab');
  assert.deepEqual(await sessionNames(page), ['t1'], 'the first shell is the bar\'s first entry');
  const terminalSession = newestSession(home);
  assert.notEqual(terminalSession, workspace.sessionId, 'the view opens a shell of its own');
  const named = await machine();
  const label = (await named.pty.list()).find((session) => session.id === terminalSession)?.label;
  named.disconnect();
  assert.match(label, / - t1$/, 'the node knows the shell by its workspace and its number');
  const view = await watch(test, home, terminalSession);
  await typeUntil(page, shown, 'printf "TERM_PWD=%s\\n" "$PWD"', () => view.text().includes(`TERM_PWD=${directory}`));
  await close();
  const node = await machine();
  await node.pty.close(terminalSession);
  node.disconnect();
  ({ page, close } = await open());
  await openView(page, '终端');
  const recovered = page.locator(panel);
  await recovered.locator('.xterm-screen').waitFor();
  assert.equal(await frontName(page), 't1', 'a shell whose session died keeps its name');
  const replacement = newestSession(home);
  assert.notEqual(replacement, terminalSession, 'the shell that died is replaced by a new one');
  const resumed = await watch(test, home, replacement);
  await typeUntil(page, shown, 'printf "RESUMED_PWD=%s\\n" "$PWD"', () => resumed.text().includes(`RESUMED_PWD=${directory}`));

  // Closing the workspace closes the tab's content: the shell dies and the workspace leaves the plugin's book.
  await page.locator('.workspace').first().click({ button: 'right' });
  await page.getByRole('menuitem', { name: '关闭工作区', exact: true }).click();
  await page.locator('.workspace').first().waitFor({ state: 'detached' });
  await until(() => page.evaluate(async (workspaceId) => { try { await window.wangcai.call('request', 'terminal', 'describe', workspaceId); return false; } catch { return true; } }, workspace.id));
  await until(() => Object.keys(book(home)).length === 0);
  await until(async () => {
    const node = await machine();
    const list = await node.pty.list();
    node.disconnect();
    return list.every((session) => session.id !== replacement);
  });
  assert.equal(await page.locator('.sidebar-tab').count(), 0, 'no workspace leaves no tabs');
  assert.equal(await page.locator('.sidebar-right').isVisible(), false, 'and hides the sidebar');
  await close();

  ({ page, close } = await open());
  await page.locator('.workspaces').waitFor();
  await page.waitForTimeout(500);
  assert.equal(await page.locator(panel).count(), 0, 'a closed workspace leaves no terminal tab');
  assert.equal(await page.locator('.sidebar-tab').count(), 0);
}));

test('one tab holds every shell of the workspace, and the bar walks them', { timeout: 240000 }, (test) => withHome('wangcai-terminal-sessions', lists, async ({ home, open }) => {
  let { page, close } = await open();
  await createWorkspace(page);
  await openView(page, '终端');
  await page.locator(shown).waitFor();
  const first = newestSession(home);
  const one = await watch(test, home, first);
  await typeUntil(page, frontPane, "printf 'FIRST_%s\\n' ok", () => one.text().includes('FIRST_ok'));

  // A second shell joins the same tab, and is the one in front.
  await page.locator(`${bar} .terminal-new`).click();
  await until(async () => (await sessionNames(page)).length === 2);
  assert.deepEqual(await sessionNames(page), ['t1', 't2']);
  assert.equal(await frontName(page), 't2', 'a new shell comes to the front');
  assert.equal(await page.locator('.sidebar-tab:visible').count(), 2, 'and opens no tab of its own');
  const second = newestSession(home);
  assert.notEqual(second, first, 'the bar holds a shell of its own');
  const two = await watch(test, home, second);
  await typeUntil(page, frontPane, "printf 'SECOND_%s\\n' ok", () => two.text().includes('SECOND_ok'));

  // Ctrl+Shift+R names the shell in front; Enter takes the name and hands the keys back to the terminal, without the
  // shell seeing a Return of its own: the line typed before the field opened is still waiting after it closes.
  await page.keyboard.type("printf 'PENDING_%s\\n' ok");
  await page.keyboard.press('Control+Shift+R');
  const field = page.locator(`${bar} .terminal-rename`);
  await field.fill('logs');
  await page.keyboard.press('Enter');
  await until(async () => (await sessionNames(page)).includes('logs'));
  assert.deepEqual(await sessionNames(page), ['t1', 'logs']);
  // Nothing runs the waiting line, so there is no event to wait for: the press is given the time to have reached it.
  await page.waitForTimeout(300);
  assert.ok(!two.text().includes('PENDING_ok'), 'the Return that took the name did not reach the shell');
  await page.keyboard.press('Enter');
  await until(() => two.text().includes('PENDING_ok'));
  await page.keyboard.press('Control+Shift+R');
  await field.fill('dropped');
  await page.keyboard.press('Escape');
  await field.waitFor({ state: 'detached' });
  assert.deepEqual(await sessionNames(page), ['t1', 'logs'], 'Escape leaves the name as it was');
  await until(() => two.text().includes('RENAMED_ok'), {
    act: async () => { await page.keyboard.type("printf 'RENAMED_%s\\n' ok"); await page.keyboard.press('Enter'); },
  });

  // The keys walk the bar, and the keys of the page follow the shell they put in front: nothing is clicked between
  // the press and what is typed after it.
  const walk = async (key, name, session, mark) => {
    await page.keyboard.press(key);
    await until(async () => (await frontName(page)) === name);
    await until(() => session.text().includes(`${mark}_ok`), {
      act: async () => { await page.keyboard.type(`printf '${mark}_%s\\n' ok`); await page.keyboard.press('Enter'); },
    });
  };
  await walk('Control+Shift+H', 't1', one, 'BACK');
  await walk('Control+Shift+L', 'logs', two, 'FORWARD');
  await walk('Control+Shift+L', 't1', one, 'WRAPPED');

  await close();
  ({ page, close } = await open());
  await openView(page, '终端');
  await page.locator(`${panel} .xterm-screen`).first().waitFor();
  assert.deepEqual(await sessionNames(page), ['t1', 'logs'], 'both shells come back in the one tab, under the names they have');
  await typeUntil(page, frontPane, "printf 'RESUMED_%s\\n' ok", () => one.text().includes('RESUMED_ok'));

  // Ctrl+Shift+W closes the shell in front and leaves the tab to its neighbour, taking that shell off the node.
  await page.keyboard.press('Control+Shift+L');
  await until(async () => (await frontName(page)) === 'logs');
  await page.keyboard.press('Control+Shift+W');
  await until(async () => (await sessionNames(page)).length === 1);
  assert.deepEqual(await sessionNames(page), ['t1']);
  assert.equal(await frontName(page), 't1', 'the bar falls back to the shell beside the one closed');
  await until(async () => {
    const node = await openMachine({ type: 'local', binary, env: { HOME: home } });
    const list = await node.pty.list();
    node.disconnect();
    return list.every((session) => session.id !== second);
  });

  // Ctrl+Shift+N opens one, under the next number the workspace has not used.
  await page.keyboard.press('Control+Shift+N');
  await until(async () => (await sessionNames(page)).length === 2);
  assert.deepEqual(await sessionNames(page), ['t1', 't3']);
  assert.equal(await frontName(page), 't3', 'a shell the key opened comes to the front');
  await page.locator(`${bar} .terminal-session-close`).nth(1).click();
  await until(async () => (await sessionNames(page)).length === 1);

  // Closing the last shell leaves the permanent tab in place, with its workspace out of the book.
  await page.locator(`${bar} .terminal-session-close`).click();
  await until(async () => (await sessionNames(page)).length === 0);
  await page.locator(shown).waitFor();
  await until(() => Object.keys(book(home)).length === 0);
}));

test('what a program in the terminal copies reaches the system clipboard', { timeout: 180000 }, () => withWindow('wangcai-terminal-clipboard', lists, async ({ page }) => {
  const text = 'OSC52_COPY_ME';
  // What a program copies with: an OSC 52 sequence, which the shell prints for it here.
  const sequence = `\\033]52;c;${Buffer.from(text).toString('base64')}\\007`;
  await createWorkspace(page);
  await openView(page, '终端');
  await page.locator(shown).waitFor();
  // The clipboard is the machine's, so it is told apart from what the same test copied before.
  await page.evaluate(() => navigator.clipboard.writeText('not copied yet'));
  await typeUntil(page, shown, `printf '${sequence}'`, async () => (await page.evaluate(() => navigator.clipboard.readText())) === text);
}));

test('clicking an OSC 8 file or directory link publishes onclick', { timeout: 180000 }, (test) => withWindow('wangcai-terminal-osc8', lists, async ({ home, page }) => {
  const file = join(home, `a; ${'x'.repeat(249)}.ts`);
  const literalFile = join(home, '示例 literal:42');
  const directory = join(home, 'folder');
  writeFileSync(file, '');
  writeFileSync(literalFile, '');
  mkdirSync(directory);
  const fileLink = `\\033]8;;${pathToFileURL(file)}:12:3\\033\\\\FILE`;
  const webLink = '\\033]8;;https://example.com/\\007WEB\\033]8;;\\007';
  const literalLink = `\\033]8;;${pathToFileURL(literalFile)}\\007LITERAL\\033]8;;\\007`;
  const directoryLink = `\\033]8;;${pathToFileURL(directory)}\\007D\\033]8;;\\007`;
  await createWorkspace(page);
  await openView(page, '终端');
  await page.locator(shown).waitFor();
  const { machine } = await page.evaluate(async () => {
    const { active } = await window.wangcai.call('request', 'terminal-agent', 'config');
    return window.wangcai.call('request', 'terminal', 'describe', active);
  });
  await page.evaluate((topic) => {
    window.clicks = [];
    window.wangcai.subscribe(topic, (file) => window.clicks.push(file));
  }, windowTopic('onclick'));
  const view = await watch(test, home, newestSession(home));
  await typeUntil(page, shown, "clear; printf 'PLAIN\\n'", () => view.text().includes('PLAIN') && !view.text().includes('printf'));
  const screen = await page.locator(`${panel} .xterm-screen`).boundingBox();
  const { cols, rows } = view.size();
  const x = (col) => screen.x + (col + 0.5) * screen.width / cols;
  const y = screen.y + screen.height / rows / 2;
  const pointer = page.locator(`${frontPane} .xterm-cursor-pointer`);
  const clicks = () => page.evaluate(() => window.clicks);

  await page.mouse.move(x(1), y);
  await page.keyboard.type(`clear; printf '%b %b %b %b\\n' '${fileLink}' '${webLink}' '${literalLink}' '${directoryLink}'`);
  await page.keyboard.press('Enter');
  await pointer.waitFor();
  await page.locator(bar).hover();
  await pointer.waitFor({ state: 'hidden' });
  await page.mouse.move(x(1), y);
  await pointer.waitFor();
  await page.mouse.move(x(6), y);
  await pointer.waitFor({ state: 'hidden' });
  await page.mouse.click(x(6), y);
  assert.deepEqual(await clicks(), []);
  await page.mouse.click(x(1), y);
  await until(async () => (await clicks()).length === 1);
  assert.deepEqual((await clicks())[0], { type: 'file', machine, path: file, line: 12, column: 3 });

  await page.mouse.click(x(10), y);
  await until(async () => (await clicks()).length === 2);
  await page.mouse.click(x(17), y);
  await until(async () => (await clicks()).length === 3);
  const [, literal, folder] = await clicks();
  assert.deepEqual(literal, { type: 'file', machine, path: literalFile });
  assert.deepEqual(folder, { type: 'directory', machine, path: directory });
}));

test('scrolling refreshes the OSC 8 link under a stationary pointer', { timeout: 180000 }, (test) => withWindow('wangcai-terminal-osc8-scroll', lists, async ({ home, page }) => {
  const file = join(home, 'file.ts');
  writeFileSync(file, '');
  await createWorkspace(page);
  await openView(page, '终端');
  await page.locator(shown).waitFor();
  await page.evaluate((topic) => window.wangcai.subscribe(topic, (file) => { window.clicked = file; }), windowTopic('onclick'));
  const view = await watch(test, home, newestSession(home));
  const target = `\\033]8;;${pathToFileURL(file)}:`;
  await typeUntil(page, shown, `clear; for ((n=1;n<=230;n++)); do printf '%b%d\\007LINK\\033]8;;\\007 %d\\n' '${target}' "$n" "$n"; done`, () => view.text().includes('LINK 230'));

  const screen = await page.locator(`${frontPane} .xterm-screen`).boundingBox();
  const { cols, rows } = view.size();
  await page.mouse.move(screen.x + screen.width / cols * 1.5, screen.y + screen.height / rows * 2.5);
  await page.locator(`${frontPane} .xterm-cursor-pointer`).waitFor();
  const viewport = page.locator(`${frontPane} .xterm-viewport`);
  const scrollTop = () => viewport.evaluate((element) => element.scrollTop);
  const bottom = await scrollTop();
  await page.mouse.wheel(0, -screen.height * 3);
  await until(async () => (await scrollTop()) < bottom - screen.height);
  await page.mouse.down();
  await page.mouse.up();
  const clicked = () => page.evaluate(() => window.clicked);
  await until(clicked);
  const { path, line } = await clicked();
  assert.equal(path, file);
  assert.ok(line < 230 - rows, 'the click uses a link from the earlier viewport');
}));

test('a pane attaches again when the socket to the node drops', { timeout: 180000 }, (test) => withWindow('wangcai-terminal-socket', lists, async ({ home, page }) => {
  await createWorkspace(page);
  // A slept laptop or a dropped tunnel takes the pane's own socket with it, so the test holds the
  // sockets the pane opens and closes the one it is reading from.
  await page.evaluate(() => {
    const Native = window.WebSocket;
    window.__sockets = [];
    window.WebSocket = class extends Native {
      constructor(url) { super(url); window.__sockets.push(this); }
    };
  });
  await openView(page, '终端');
  await page.locator(shown).waitFor();
  const view = await watch(test, home, newestSession(home));
  await typeUntil(page, shown, "printf 'BEFORE_DROP_%s\\n' ok", () => view.text().includes('BEFORE_DROP_ok'));
  assert.equal(await page.evaluate(() => window.__sockets.length), 1, 'the pane reads from a socket of its own');
  await page.evaluate(() => window.__sockets.at(-1).close());
  const drop = page.locator('.notification.error');
  await drop.waitFor();
  assert.equal(await drop.locator('.notification-text').textContent(), '终端连接已断开，正在重连…', 'the drop is a card in the corner, not a banner in the pane');
  // The card leaves after seconds, so the pane keeps a cue of its own while it reconnects, over the rows it still holds.
  const cue = page.locator(`${frontPane} .terminal-reconnecting`);
  await cue.waitFor();
  assert.equal(await cue.textContent(), '正在重连…', 'the pane says it is reconnecting beyond the card');
  assert.equal(await page.locator(`${frontPane} .xterm-screen`).count(), 1, 'the grid it already drew stays on screen');
  await until(() => page.evaluate(() => window.__sockets.length === 2));
  await typeUntil(page, shown, "printf 'AFTER_DROP_%s\\n' ok", () => view.text().includes('AFTER_DROP_ok'));
  await cue.waitFor({ state: 'detached' });
  assert.match(readFileSync(join(home, '.local/share/wangcai/logs/terminal.log'), 'utf8'), /终端连接已断开，正在重连…/, 'the drop is written to the plugin log');
}));

test('a key that shows the view puts the keys in its terminal', { timeout: 180000 }, (test) => withHome('wangcai-terminal-keys', lists, async ({ home, open }) => {
  const { page } = await open();
  const away = () => page.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
  const showView = async () => {
    for (const key of ['Control+Space', 't']) await page.keyboard.press(key);
    // The key reaches the view through the main process, so the keys are this view's only once its terminal holds them.
    await until(() => page.evaluate((selector) => document.querySelector(`${selector} .xterm-helper-textarea`) === document.activeElement, panel));
  };
  await createWorkspace(page);
  // The keys are elsewhere: nothing in the window holds them until the key asks for the view.
  await away();
  await showView();
  const view = await watch(test, home, newestSession(home));
  await until(() => view.text().includes('$'));
  // Nothing is clicked between the key and the typing: showing the view is what puts the keys in it.
  const type = async (command, want) => {
    await page.keyboard.type(command);
    await page.keyboard.press('Enter');
    await until(() => view.text().includes(want));
  };
  await type("printf 'OPENED_%s\\n' ok", 'OPENED_ok');
  // The view is open now, so the same key brings it forward instead of opening it.
  await away();
  await showView();
  await type("printf 'SHOWN_%s\\n' ok", 'SHOWN_ok');
}));

test('Ctrl+Shift+Q leaves the terminal', { timeout: 180000 }, () => withHome('wangcai-terminal-leave', lists, async ({ open }) => {
  const { page } = await open();
  await createWorkspace(page);
  await openView(page, '终端');
  await page.locator(`${shown} .xterm-helper-textarea`).click();
  await page.keyboard.press('Control+Shift+Q');
  // The keys stay where the press put them: the terminal does not take them back.
  await until(() => page.evaluate((selector) => document.querySelector(selector) === document.activeElement, panel));
}));
