const { test } = require('node:test');
const assert = require('node:assert/strict');
const { existsSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');
const { openMachine } = require('@lengmoxxl/sdk');
const { Terminal } = require('@xterm/headless');
const { until, wangcaiApp } = require('@lengmoxxl/wangcai-testkit');
const { withHome, withWindow, ACTIVE_TERMINAL, createWorkspace, openView, panel, shown, frontPane } = require('./terminal-ui.cjs');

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
// The SDK reads server.json from the test's home, where the app started its own node.
const machine = home => openMachine({ type: 'local', binary, env: { HOME: home } });
const waitForClosed = async (home, sessionId) => {
  const node = await machine(home);
  try {
    await until(async () => (await node.pty.list()).every(item => item.id !== sessionId));
  } finally { node.disconnect(); }
};

// The pane draws its rows on a canvas, which tells a test nothing, so its text is read off the stream the node sends
// it and parsed into a terminal of the size the pane held at the attach.
const watch = async (test, home, sessionId) => {
  const node = await machine(home);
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
    // The pane can fit its grid after this observer received the initial 80×24 snapshot.
    size: async () => (await node.pty.list()).find(session => session.id === sessionId),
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

test('the terminal view opens its own shell in the sidebar, reattaches it and closes it with its workspace', { timeout: 180000 }, (test) => withHome('wangcai-terminal', async ({ home, open }) => {
  const directory = join(home, '示例 project');
  mkdirSync(directory);

  let { page, close } = await open();
  await page.locator('.workspaces').waitFor();
  assert.equal(await page.locator('.sidebar-tab').count(), 0, 'no workspace draws no tabs');
  assert.equal(await page.locator('.sidebar-right').isVisible(), false, 'and hides the sidebar');

  await createWorkspace(page);
  const workspace = await page.evaluate(async () => (await window.wangcai.call('request', 'terminal-agent', 'config')).workspaces[0]);
  await typeUntil(page, ACTIVE_TERMINAL, `cd '${directory}'`, async () => (await tabs(page).filter({ hasText: '示例 project' }).count()) > 0);

  await page.getByRole('tab', { name: '终端', exact: true }).waitFor();
  const before = await machine(home);
  try {
    assert.deepEqual((await before.pty.list()).map(item => item.id), [workspace.sessionId], 'an unused sidebar tab starts no shell');
  } finally { before.disconnect(); }
  await openView(page, '终端');
  assert.equal(await page.locator(shown).getAttribute('aria-label'), '终端', 'the workspace\'s terminals share one tab');
  assert.deepEqual(await sessionNames(page), ['t1'], 'the first shell is the bar\'s first entry');
  const terminalSession = newestSession(home);
  assert.notEqual(terminalSession, workspace.sessionId, 'the view opens a shell of its own');
  const named = await machine(home);
  const label = (await named.pty.list()).find((session) => session.id === terminalSession)?.label;
  named.disconnect();
  assert.equal(label, '示例 project - t1', 'the label uses the workspace name at first selection');
  const view = await watch(test, home, terminalSession);
  await typeUntil(page, shown, 'printf "TERM_PWD=%s\\n" "$PWD"', () => view.text().includes(`TERM_PWD=${directory}`));
  await close();
  const node = await machine(home);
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
  await waitForClosed(home, replacement);
  assert.equal(await page.locator('.sidebar-tab').count(), 0, 'no workspace leaves no tabs');
  assert.equal(await page.locator('.sidebar-right').isVisible(), false, 'and hides the sidebar');
  await close();

  ({ page, close } = await open());
  await page.locator('.workspaces').waitFor();
  await page.waitForTimeout(500);
  assert.equal(await page.locator(panel).count(), 0, 'a closed workspace leaves no terminal tab');
  assert.equal(await page.locator('.sidebar-tab').count(), 0);
}));

test('detaching a workspace and bringing it back keeps its sidebar shells', () => withHome('terminal-detach', async ({ home, open }) => {
  const { page, desktop } = await open();
  await createWorkspace(page);
  await openView(page, '终端');
  await page.locator(`${bar} .terminal-new`).click();
  await until(async () => (await sessionNames(page)).length === 2);
  const original = book(home);
  const detach = async () => {
    await tabs(page).first().click({ button: 'right' });
    const [child] = await Promise.all([
      desktop.waitForEvent('window'),
      page.getByRole('menuitem', { name: '拆出窗口', exact: true }).click(),
    ]);
    await openView(child, '终端');
    assert.deepEqual(await sessionNames(child), ['t1', 't2']);
    assert.deepEqual(book(home), original);
    return child;
  };

  const child = await detach();
  await child.close();
  await page.locator('.workspace:not([data-detached])').click();
  await openView(page, '终端');
  assert.deepEqual(await sessionNames(page), ['t1', 't2']);
  assert.deepEqual(book(home), original);

  await detach();
  await tabs(page).first().click({ button: 'right' });
  await page.getByRole('menuitem', { name: '关闭工作区', exact: true }).click();
  await until(() => Object.keys(book(home)).length === 0, { timeout: 10000 });
}));

test('closing an unselected workspace after restart stops only its shells', () => withHome('terminal-background', async ({ home, open }) => {
  let { page, close } = await open();
  await createWorkspace(page);
  await openView(page, '终端');
  await createWorkspace(page);
  await until(async () => await tabs(page).count() === 2);
  await openView(page, '终端');
  const original = book(home);
  assert.equal(Object.keys(original).length, 2);
  await close();

  ({ page } = await open());
  const background = page.locator('.workspace[aria-selected=false]');
  const id = await background.getAttribute('data-workspace');
  const session = original[id].shells[0].session;
  await background.click({ button: 'right' });
  await page.getByRole('menuitem', { name: '关闭工作区', exact: true }).click();
  await until(() => !book(home)[id], { timeout: 5000 });
  delete original[id];
  assert.deepEqual(book(home), original);
  await waitForClosed(home, session);
}));

test('one tab holds every shell of the workspace, and the bar walks them', { timeout: 240000 }, (test) => withHome('wangcai-terminal-sessions', async ({ home, open }) => {
  let { page, close } = await open();
  await createWorkspace(page);
  await openView(page, '终端');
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
  await waitForClosed(home, second);

  // Ctrl+Shift+N opens one, under the next number the workspace has not used.
  await page.keyboard.press('Control+Shift+N');
  await until(async () => (await sessionNames(page)).length === 2);
  assert.deepEqual(await sessionNames(page), ['t1', 't3']);
  assert.equal(await frontName(page), 't3', 'a shell the key opened comes to the front');
  await page.locator(`${bar} .terminal-session-close`).nth(1).click();
  await until(async () => (await sessionNames(page)).length === 1);

  // Closing the last shell leaves the permanent tab in place, with its workspace out of the book.
  await page.keyboard.press('Control+Shift+W');
  await until(async () => (await sessionNames(page)).length === 0);
  await page.locator(shown).waitFor();
  await until(() => Object.keys(book(home)).length === 0);
  await page.keyboard.press('Control+Shift+N');
  assert.equal(await frontName(page), 't4');
}));

test('what a program in the terminal copies reaches the system clipboard', { timeout: 180000 }, () => withWindow('wangcai-terminal-clipboard', async ({ page }) => {
  const text = 'OSC52_COPY_ME';
  // What a program copies with: an OSC 52 sequence, which the shell prints for it here.
  const sequence = `\\033]52;c;${Buffer.from(text).toString('base64')}\\007`;
  await createWorkspace(page);
  await openView(page, '终端');
  // The clipboard is the machine's, so it is told apart from what the same test copied before.
  await page.evaluate(() => navigator.clipboard.writeText('not copied yet'));
  await typeUntil(page, shown, `printf '${sequence}'`, async () => (await page.evaluate(() => navigator.clipboard.readText())) === text);
}));

test('clicking an OSC 8 file or directory link publishes onclick', { timeout: 180000 }, (test) => withWindow('wangcai-terminal-osc8', async ({ home, page }) => {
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
  const { cols, rows } = await view.size();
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
  assert.deepEqual(folder, { type: 'file', machine, path: directory });
}));

test('an exec click opens the terminal and fills a command without running it', { timeout: 180000 }, (test) => withWindow('wangcai-terminal-exec', async ({ home, page }) => {
  await createWorkspace(page);
  const workspaceId = await page.evaluate(async () => (await window.wangcai.call('request', 'terminal-agent', 'config')).active);
  const machine = { id: 'local', name: '本机' };
  const publish = (uri) => page.evaluate((payload) => window.wangcai.call('publish', 'onclick', payload, 'window'), {
    type: 'exec', uri, machine, workspaceId, cwd: home,
  });

  await publish('exec://touch%20inserted-marker');
  await page.locator(shown).waitFor();
  await until(async () => (await sessionNames(page)).length === 1);
  assert.deepEqual(await sessionNames(page), ['t1'], 'the link opens the terminal and its first shell');
  const view = await watch(test, home, newestSession(home));
  await until(() => view.text().includes('touch inserted-marker'));
  assert.equal(existsSync(join(home, 'inserted-marker')), false, 'the default only fills the prompt');
  await page.locator(`${frontPane} .xterm-helper-textarea`).click();
  await page.keyboard.press('Enter');
  await until(() => existsSync(join(home, 'inserted-marker')));
}));

test('scrolling refreshes the OSC 8 link under a stationary pointer', { timeout: 180000 }, (test) => withWindow('wangcai-terminal-osc8-scroll', async ({ home, page }) => {
  const file = join(home, 'file.ts');
  writeFileSync(file, '');
  await createWorkspace(page);
  await openView(page, '终端');
  await page.evaluate((topic) => window.wangcai.subscribe(topic, (file) => { window.clicked = file; }), windowTopic('onclick'));
  const view = await watch(test, home, newestSession(home));
  const target = `\\033]8;;${pathToFileURL(file)}:`;
  await typeUntil(page, shown, `clear; for ((n=1;n<=230;n++)); do printf '%b%d\\007LINK\\033]8;;\\007 %d\\n' '${target}' "$n" "$n"; done`, () => view.text().includes('LINK 230'));

  const screen = await page.locator(`${frontPane} .xterm-screen`).boundingBox();
  const { cols, rows } = await view.size();
  await page.mouse.move(screen.x + screen.width / cols * 1.5, screen.y + screen.height / rows * 2.5);
  await page.locator(`${frontPane} .xterm-cursor-pointer`).waitFor();
  const viewport = page.locator(`${frontPane} .xterm-viewport`);
  const scrollTop = () => viewport.evaluate((element) => element.scrollTop);
  // The node stream can report the output before the page finishes drawing it; let the viewport settle before scrolling.
  let lastTop = -1;
  let lastHeight = -1;
  let stable = 0;
  await until(async () => {
    const { top, height } = await viewport.evaluate((element) => ({ top: element.scrollTop, height: element.scrollHeight }));
    stable = top === lastTop && height === lastHeight && top > 0 ? stable + 1 : 0;
    lastTop = top;
    lastHeight = height;
    return stable >= 3;
  }, { interval: 100 });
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

test('the sidebar switches tabs and delivers Ctrl+C while a shell floods the pane', { timeout: 60000 }, () => withWindow('terminal-flood', async ({ home, page, errors }) => {
  await createWorkspace(page);
  await openView(page, '终端');
  await typeUntil(page, frontPane, 'touch ready', () => existsSync(join(home, 'ready')));
  // Bound the producer even if the interrupt fails. The shell creates a marker only on normal completion.
  await page.keyboard.type('yes flood | head -c 33554432 && touch finished');
  await page.keyboard.press('Enter');
  const viewport = page.locator(`${frontPane} .xterm-viewport`);
  await until(() => viewport.evaluate(element => element.scrollHeight > element.clientHeight * 2));
  await openView(page, '文件');
  await openView(page, '终端');
  await page.keyboard.press('Control+c');
  await page.keyboard.type('touch resumed');
  await page.keyboard.press('Enter');
  await until(() => existsSync(join(home, 'resumed')), { timeout: 10000 });
  assert.equal(existsSync(join(home, 'finished')), false);
  assert.deepEqual(errors, []);
}));

test('a pane takes Ctrl+C as soon as the reconnecting cue disappears', { timeout: 60000 }, () => withWindow('wangcai-terminal-socket', async ({ home, page }) => {
  await createWorkspace(page);
  // A slept laptop or a dropped tunnel takes the pane's own socket with it, so the test holds the
  // sockets the pane opens and closes the one it is reading from.
  await page.evaluate(() => {
    const Native = window.WebSocketStream;
    window.__sockets = [];
    window.WebSocketStream = class extends Native {
      constructor(url) { super(url); window.__sockets.push(this); }
    };
  });
  await openView(page, '终端');
  await typeUntil(page, frontPane, 'touch ready', () => existsSync(join(home, 'ready')));
  // Fill scrollback so the new connection has to replay a large snapshot.
  await page.keyboard.type("printf '%060d\\n' {1..11000}; touch sleeping; sleep 30");
  await page.keyboard.press('Enter');
  await until(() => existsSync(join(home, 'sleeping')));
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
  await page.waitForFunction(() => !document.querySelector('.terminal-reconnecting'));
  await page.keyboard.press('Control+c');
  await page.keyboard.type('touch resumed');
  await page.keyboard.press('Enter');
  await until(() => existsSync(join(home, 'resumed')), { timeout: 5000 });
  assert.equal(await page.evaluate(() => window.__sockets.length), 2);
  assert.match(readFileSync(join(home, '.local/share/wangcai/logs/terminal.log'), 'utf8'), /终端连接已断开，正在重连…/, 'the drop is written to the plugin log');
}));

test('a key that shows the view puts the keys in its terminal', { timeout: 180000 }, (test) => withHome('wangcai-terminal-keys', async ({ home, open }) => {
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

test('Ctrl+Shift+Q leaves the terminal', { timeout: 180000 }, () => withHome('wangcai-terminal-leave', async ({ open }) => {
  const { page } = await open();
  await createWorkspace(page);
  await openView(page, '终端');
  await page.locator(`${shown} .xterm-helper-textarea`).click();
  await page.keyboard.press('Control+Shift+Q');
  // The keys stay where the press put them: the terminal does not take them back.
  await until(() => page.evaluate((selector) => document.querySelector(selector) === document.activeElement, panel));
}));
