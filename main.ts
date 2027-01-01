import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { workspaceAlias, type FileClick, type MachineConnection, type WorkspaceActive } from '@lengmoxxl/sdk';
import type { MainContext } from '@lengmoxxl/sdk/channel';
import type { ExecCommand, Machine, TerminalView } from './shared';

export const keys = { '<leader>t': { global: true, insert: true, desc: '打开终端视图', event: 'core:show-view', data: { plugin: 'terminal' } } };

// Which fields this plugin takes from init.ts, and the default each one falls back to.
export const config = {
  font: {
    family: { type: 'string', default: 'Menlo, monospace' },
    size: { type: 'number', default: 13 },
    lineHeight: { type: 'number', default: 1 },
  },
};

// The grid a shell is created with, which the pane then fits to the surface it draws on.
const initialSize = { rows: 24, cols: 80 };

// One shell of a tab: the session it reads now, what the bar calls it, and where a shell replacing a dead one is opened.
interface Shell { session: string; title: string; cwd: string }
// What the plugin keeps of a workspace between runs: the machine its terminals sit on, the name the node knows the
// workspace by, and every shell it holds.
interface TerminalTab { machine: Machine; name: string; shells: Shell[] }

export async function activate(context: MainContext) {
  // Each record is read once and replaced atomically.
  function record<T>(name: string, empty: T) {
    const file = join(context.host.dataDirectory, name);
    const value = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) as T : empty;
    const save = () => {
      writeFileSync(`${file}.tmp`, JSON.stringify(value, null, 2));
      renameSync(`${file}.tmp`, file);
    };
    return { value, save };
  }

  const terminals = record<Record<string, TerminalTab>>('sessions.json', {});
  // The last shell number handed out in each workspace: numbers only grow, so a closed shell's number is not reused.
  const numbers = record<Record<string, number>>('numbers.json', {});
  const lifetime = new AbortController();
  const connections = new Map<string, Promise<MachineConnection>>();
  const operations = new Map<string, Promise<unknown>>();
  const homes = new Map<string, Promise<string>>();
  const handlers: (() => void)[] = [];

  function connection(machine: Machine) {
    lifetime.signal.throwIfAborted();
    const id = `${machine.id}|${machine.host ?? ''}`;
    const existing = connections.get(id);
    if (existing) return existing;
    const pending = context.connect(machine, lifetime.signal).catch((error: unknown) => {
      connections.delete(id);
      throw error;
    });
    connections.set(id, pending);
    return pending;
  }

  function inWorkspace<T>(workspaceId: string, operation: () => T | Promise<T>) {
    const result = (operations.get(workspaceId) ?? Promise.resolve()).catch(() => {
      // The prior operation's caller already received its rejection; this queued one still runs.
    }).then(() => {
      lifetime.signal.throwIfAborted();
      return operation();
    });
    operations.set(workspaceId, result);
    const clear = () => { if (operations.get(workspaceId) === result) operations.delete(workspaceId); };
    void result.then(clear, clear);
    return result;
  }

  async function location(machine: Machine, node: MachineConnection, cwd: string) {
    const id = `${machine.id}|${machine.host ?? ''}`;
    let home = homes.get(id);
    if (!home) {
      home = node.subprocess.exec('/bin/sh', ['-c', 'printf %s "$HOME"'], { cwd: '/' })
        .then((result) => result.code === 0 ? Buffer.from(result.stdout).toString().trim() : '')
        .catch(() => {
          // Without the node's HOME the location falls back to the directory's basename.
          return '';
        });
      homes.set(id, home);
    }
    return cwd === await home ? '~' : basename(cwd) || '/';
  }

  async function startShell(node: MachineConnection, tab: TerminalTab, title: string, cwd: string) {
    lifetime.signal.throwIfAborted();
    const session = await node.pty.create(initialSize, { cwd, label: `${tab.name} - ${title}` });
    if (lifetime.signal.aborted) {
      await node.pty.close(session.id).catch(() => {
        // Closing an unclaimed shell is best-effort; the abort below still reports why creation failed.
      });
      lifetime.signal.throwIfAborted();
    }
    return session.id;
  }

  function tabOf(workspaceId: string) {
    const tab = terminals.value[workspaceId];
    if (!tab) throw new Error('这个终端已经找不到了');
    return tab;
  }

  // The tab as the window draws it: every shell of the workspace, named and placed.
  async function view(workspaceId: string): Promise<TerminalView> {
    const tab = tabOf(workspaceId);
    const node = await connection(tab.machine);
    lifetime.signal.throwIfAborted();
    const live = new Set((await node.pty.list()).filter((item) => item.exit_code === null).map((item) => item.id));
    // A shell that died while the app was closed is replaced by one opened where it was, under the name it has.
    for (const shell of tab.shells) {
      if (live.has(shell.session)) continue;
      shell.session = await startShell(node, tab, shell.title, shell.cwd);
      terminals.save();
    }
    return {
      machine: tab.machine,
      workspaceId,
      sessions: await Promise.all(tab.shells.map(async (shell) => ({
        sessionId: shell.session,
        title: shell.title,
        location: await location(tab.machine, node, await node.pty.cwd(shell.session)),
      }))),
    };
  }

  async function addShell(tab: TerminalTab, workspaceId: string, cwd: string) {
    const node = await connection(tab.machine);
    lifetime.signal.throwIfAborted();
    const number = (numbers.value[workspaceId] ?? 0) + 1;
    numbers.value[workspaceId] = number;
    numbers.save();
    const title = `t${number}`;
    const session = await startShell(node, tab, title, cwd);
    tab.shells.push({ session, title, cwd });
    terminals.value[workspaceId] = tab;
    terminals.save();
  }

  // The tab a workspace keeps, with at least one shell opened where the workspace's own terminal sits.
  async function ensureShell(workspaceId: string, machine: Machine, name: string, cwd?: string) {
    const tab = terminals.value[workspaceId] ?? { machine, name, shells: [] };
    if (!tab.shells.length) {
      const directory = cwd ?? await context.request<string>(workspaceAlias, 'cwd', { workspaceId });
      await addShell(tab, workspaceId, directory);
    }
    return tab;
  }

  // A shell opened where the workspace's own terminal sits, added to the tab that workspace keeps.
  async function add(active: WorkspaceActive) {
    const tab = terminals.value[active.workspaceId] ?? { machine: active.machine, name: active.name, shells: [] };
    const cwd = await context.request<string>(workspaceAlias, 'cwd', { workspaceId: active.workspaceId });
    await addShell(tab, active.workspaceId, cwd);
  }

  handlers.push(context.ui.handle('open', (active: WorkspaceActive) => inWorkspace(active.workspaceId, async () => {
    if (!terminals.value[active.workspaceId]?.shells.length) await add(active);
    return view(active.workspaceId);
  })));
  handlers.push(context.ui.handle('create', (active: WorkspaceActive) => inWorkspace(active.workspaceId, async () => {
    await add(active);
    return view(active.workspaceId);
  })));
  handlers.push(context.ui.handle('describe', (workspaceId: string) => inWorkspace(workspaceId, () => view(workspaceId))));
  handlers.push(context.ui.handle('address', async (workspaceId: string) => {
    lifetime.signal.throwIfAborted();
    const { machine } = tabOf(workspaceId);
    const node = await connections.get(`${machine.id}|${machine.host ?? ''}`);
    if (!node) throw new Error('机器未连接');
    return `ws://localhost:${node.port}`;
  }));
  handlers.push(context.ui.handle('click', async ({ workspaceId, uri }: { workspaceId: string; uri: string }) => {
    const url = URL.parse(uri);
    if (url?.protocol !== 'file:') return;
    let path: string;
    try { path = decodeURIComponent(url.pathname); }
    catch {
      // A malformed percent-encoded path cannot name a file to open.
      return;
    }
    if (path.includes('\0')) return;
    const { machine } = tabOf(workspaceId);
    const node = await connection(machine);
    const position = /:(\d+)(?::(\d+))?$/.exec(url.pathname);
    const line = Number(position?.[1]);
    const column = position?.[2] === undefined ? undefined : Number(position[2]);
    const hasPosition = position && Number.isSafeInteger(line) && line > 0 &&
      (column === undefined || (Number.isSafeInteger(column) && column > 0));
    let literalError: unknown;
    // Prefer an existing literal name, but probing a path with a suffix can fail if it exceeds the filesystem limit.
    let stat = await node.fs.stat(path).catch((error: unknown) => {
      if (!hasPosition) throw error;
      literalError = error;
      return null;
    });
    let coordinates: Pick<FileClick, 'line' | 'column'> = {};
    if (!stat && hasPosition) {
      path = path.slice(0, -position[0].length);
      stat = await node.fs.stat(path);
      coordinates = { line, column };
    }
    if (!stat) {
      if (literalError !== undefined) throw literalError;
      return;
    }
    await context.window.publish('onclick', {
      type: 'file', machine, path, ...coordinates,
    } satisfies FileClick);
  }));
  handlers.push(context.ui.handle('exec', (click: ExecCommand) => inWorkspace(click.workspaceId, async () => {
    const cwd = click.cwd || await context.request<string>(workspaceAlias, 'cwd', { workspaceId: click.workspaceId });
    const tab = await ensureShell(click.workspaceId, click.machine, click.name ?? (basename(cwd) || click.machine.name), cwd);
    const requestedIndex = click.sessionId ? tab.shells.findIndex((shell) => shell.session === click.sessionId) : -1;
    const node = await connection(tab.machine);
    const shown = await view(click.workspaceId);
    const target = shown.sessions.find((item) => item.sessionId === click.sessionId)
      ?? (requestedIndex >= 0 ? shown.sessions[requestedIndex] : undefined)
      ?? shown.sessions[0];
    if (!target) throw new Error('终端未就绪');
    // A link fills the prompt for the user to inspect; control characters must not turn it into submitted input.
    const command = click.command.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trimEnd();
    if (!command) throw new Error('命令为空');
    const pty = await node.pty.attach(target.sessionId);
    try {
      await pty.write(command);
    } finally {
      await pty.detach();
    }
    return { view: shown, sessionId: target.sessionId };
  })));
  handlers.push(context.ui.handle('rename', ({ workspaceId, sessionId, title }: { workspaceId: string; sessionId: string; title: string }) => inWorkspace(workspaceId, () => {
    const shell = tabOf(workspaceId).shells.find((item) => item.session === sessionId);
    if (!shell) throw new Error('这个终端已经找不到了');
    shell.title = title;
    terminals.save();
  })));
  // One shell goes and the tab stays for the others; the last one takes the tab's own entry with it.
  handlers.push(context.ui.handle('kill', ({ workspaceId, sessionId }: { workspaceId: string; sessionId: string }) => inWorkspace(workspaceId, async () => {
    const tab = tabOf(workspaceId);
    const index = tab.shells.findIndex((shell) => shell.session === sessionId);
    if (index < 0) return;
    tab.shells.splice(index, 1);
    if (!tab.shells.length) delete terminals.value[workspaceId];
    terminals.save();
    try { await (await connection(tab.machine)).pty.close(sessionId); } catch { /* the connection is gone too */ }
  })));
  handlers.push(context.ui.handle('close', (workspaceId: string) => inWorkspace(workspaceId, async () => {
    const tab = terminals.value[workspaceId];
    if (!tab) return;
    delete terminals.value[workspaceId];
    terminals.save();
    const node = await connection(tab.machine);
    await Promise.all(tab.shells.map((shell) => node.pty.close(shell.session).catch(() => {
      // The shell or its connection may already be gone; the workspace itself still closes.
    })));
  })));

  return async () => {
    for (const remove of handlers) remove();
    lifetime.abort();
    // A create already sent to the machine needs the connection to close its unclaimed shell. Shutdown is best-effort:
    // operation failures already reached their callers, and disconnecting a dead connection needs no report.
    await Promise.allSettled(operations.values());
    await Promise.allSettled([...connections.values()].map(async pending => (await pending).disconnect()));
    connections.clear();
  };
}
