import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Terminal } from '@xterm/xterm';
import { ClipboardAddon } from '@xterm/addon-clipboard';
import { FitAddon } from '@xterm/addon-fit';
import { WebglAddon } from '@xterm/addon-webgl';
import type { Theme, WorkspaceActive } from '@lengmoxxl/sdk';
import type { PluginBridge } from '@lengmoxxl/sdk/bridge';
import type { UiContext } from '@lengmoxxl/sdk/channel';
import { bindKeys, pressIn } from '@lengmoxxl/sdk/keys';
import { registerFileLinks } from './file-links';
import { terminalOutput } from './output';
import type { Settings, TerminalView, UriClick } from './shared';
import '@xterm/xterm/css/xterm.css';
import './style.css';

export const title = '终端';
const noTerminal = '请先打开一个工作区终端';

declare global { interface Window { wangcai: PluginBridge } }

// Electron exposes WebSocketStream, which lets the terminal stop pulling packets between frames.
declare class WebSocketStream {
  constructor(url: string);
  opened: Promise<{ readable: ReadableStream<ArrayBuffer | string>; writable: WritableStream<string> }>;
  closed: Promise<unknown>;
  close(): void;
}

type TerminalEvent = { event: 'output' } | { event: 'snapshot'; rows: number; cols: number };

let profile: Settings;
let activeTerminal: WorkspaceActive | null = null;

// xterm names the selection by its own word, and takes the rest of the tokens as they are. Unfocused, its block cursor
// takes the editor's dim block instead of an outline: the cursor colour mixed with the background at 40%, with the
// character kept in the foreground colour rather than hidden behind the accent.
const inactiveCursor = (theme: Theme) => {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 1;
  const context = canvas.getContext('2d', { willReadFrequently: true })!;
  context.fillStyle = theme.background;
  context.fillRect(0, 0, 1, 1);
  context.globalAlpha = 0.4;
  context.fillStyle = theme.cursor;
  context.fillRect(0, 0, 1, 1);
  const [r, g, b] = context.getImageData(0, 0, 1, 1).data;
  return `rgb(${r}, ${g}, ${b})`;
};
const xtermTheme = (theme: Theme, focused: boolean) => ({
  ...theme,
  selectionBackground: theme.selection,
  ...(!focused && { cursor: inactiveCursor(theme), cursorAccent: theme.foreground }),
});

function TerminalPane({ context, workspaceId, sessionId, active }: { context: UiContext; workspaceId: string; sessionId: string; active: boolean }) {
  const element = useRef<HTMLDivElement>(null);
  // The card in the corner leaves after seconds; the pane keeps its own small cue for as long as it is reconnecting.
  const [reconnecting, setReconnecting] = useState(false);

  useEffect(() => {
    const term = new Terminal({
      fontSize: profile.font.size, lineHeight: profile.font.lineHeight,
      fontFamily: profile.font.family,
      scrollback: 10_000,
      cursorInactiveStyle: 'block',
      theme: xtermTheme(profile.theme, false),
    });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    // The addon keeps back the column a scrollbar would take, which leaves the grid a column short of the pane: the
    // columns are counted from the pane's width instead.
    const fit = () => {
      const pane = element.current;
      const proposed = fitAddon.proposeDimensions();
      if (!pane?.offsetWidth || !pane.offsetHeight || !proposed) return false;
      const screen = term.element?.querySelector('.xterm-screen');
      const cell = screen && term.cols ? screen.getBoundingClientRect().width / term.cols : 0;
      const cols = cell ? Math.floor(pane.clientWidth / cell) : proposed.cols;
      if (cols !== term.cols || proposed.rows !== term.rows) term.resize(cols, proposed.rows);
      return true;
    };
    // What a program in the terminal copies goes to the system clipboard: OSC 52.
    term.loadAddon(new ClipboardAddon());
    // A program asks for its cursor with DECSCUSR, and its reset, `CSI 0 SP q`, means the terminal's own default, which
    // xterm 5.5 reads as a blinking block instead. Every other parameter already matches, so only the reset is answered.
    term.parser.registerCsiHandler({ intermediates: ' ', final: 'q' }, (params) => {
      if (Number(params[0]) !== 0) return false;
      term.options.cursorStyle = 'block';
      term.options.cursorBlink = false;
      return true;
    });
    term.open(element.current!);
    // The grid is sized over the column the viewport's bar would take.
    element.current!.querySelector('.xterm-viewport')?.setAttribute('data-wc-scrollbar-hidden', '');
    let focused = false;
    let currentTheme = profile.theme;
    const applyTheme = () => { term.options.theme = xtermTheme(currentTheme, focused); };
    const textarea = term.textarea!;
    const onFocus = () => { focused = true; applyTheme(); };
    const onBlur = () => { focused = false; applyTheme(); };
    textarea.addEventListener('focus', onFocus);
    textarea.addEventListener('blur', onBlur);
    registerFileLinks(term, (uri) => {
      void context.ui.request('click', { workspaceId, uri }).catch((error: Error) => context.notify.error(error.message));
    });
    // The rows are drawn on a canvas: the DOM renderer rebuilds the elements of every row a frame changes.
    try {
      const webglAddon = new WebglAddon();
      // A GPU that takes its context away hands the rows back to the DOM renderer.
      webglAddon.onContextLoss(() => webglAddon.dispose());
      term.loadAddon(webglAddon);
    } catch { /* a GPU that cannot draw here leaves the rows as elements */ }
    let alive = true;
    let replaying = false;
    let ready = false;
    let socket: WebSocketStream | undefined;
    let writer: WritableStreamDefaultWriter<string>;
    let attempt = 0;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const output = terminalOutput(term);
    const send = (op: string, params: Record<string, unknown> = {}) => {
      // A failed write also ends the read loop, which owns reconnection.
      void writer.write(JSON.stringify({ op, session_id: sessionId, ...params })).catch(() => {});
    };
    const sendSize = () => {
      if (!ready || replaying) return;
      send('resize', { rows: term.rows, cols: term.cols });
    };
    const reconnect = (reason: string) => {
      if (!alive) return;
      ready = false;
      // The card is shown once, on the way down: a retry every few seconds would repeat it, and identical cards are
      // deduped anyway. The pane's own cue stays until a snapshot says the shell is back.
      if (attempt === 0) {
        setReconnecting(true);
        context.notify.error(`${reason}，正在重连…`);
      }
      retry = setTimeout(() => void connect(), Math.min(1000 * 2 ** attempt++, 5000));
    };
    // The app hands out another port when it reconnects, so every attempt asks for the address again.
    const connect = async () => {
      let reason = '终端连接已断开';
      try {
        const url = await context.ui.request<string>('address', workspaceId);
        if (!alive) return;
        socket = new WebSocketStream(url);
        // The read loop below also sees the socket close, including failed handshakes.
        void socket.closed.catch(() => {});
        const { readable, writable } = await socket.opened;
        if (!alive) return;
        writer = writable.getWriter();
        send('attach');
        const reader = readable.getReader();
        const decoder = new TextDecoder();
        while (alive) {
          const { value: data, done } = await reader.read();
          if (done || !alive) break;
          if (typeof data === 'string') {
            const reply = JSON.parse(data);
            if (reply.error) context.notify.error(reply.error);
            continue;
          }
          const bytes = new Uint8Array(data);
          const length = new DataView(data).getUint32(0);
          const event = JSON.parse(decoder.decode(bytes.subarray(4, 4 + length))) as TerminalEvent;
          const payload = bytes.subarray(4 + length);
          if (event.event === 'output') {
            const pending = output.feed(payload);
            if (pending) await pending;
            continue;
          }
          // The snapshot confirms attachment. Accept input while xterm catches up.
          ready = true;
          attempt = 0;
          setReconnecting(false);
          replaying = true;
          await output.replay(payload, event.cols, event.rows);
          if (!alive) return;
          const shown = fit();
          replaying = false;
          if (shown) sendSize();
        }
      } catch (error) {
        if (error instanceof Error && error.name !== 'WebSocketError') reason = error.message;
      } finally {
        output.clear();
        replaying = false;
        socket?.close();
      }
      reconnect(reason);
    };
    void connect();
    const input = term.onData((data) => {
      if (ready) send('input', { data });
    });
    const resize = term.onResize(sendSize);
    const observer = new ResizeObserver(() => { if (!replaying) fit(); });
    observer.observe(element.current!);
    // A switch of theme reaches the grid that is already on screen: xterm keeps its colours in its own options, so
    // nothing here follows the --wc-* tokens the rest of the window reads.
    const offTheme = context.global.subscribe<Theme>('theme', (theme) => { currentTheme = theme; applyTheme(); });
    return () => {
      alive = false;
      clearTimeout(retry);
      output.clear();
      textarea.removeEventListener('focus', onFocus);
      textarea.removeEventListener('blur', onBlur);
      input.dispose(); resize.dispose(); observer.disconnect(); offTheme();
      socket?.close(); term.dispose();
    };
  }, [context, workspaceId, sessionId]);

  return <div className="terminal-pane" hidden={!active}>
    <div className="terminal-surface" ref={element} />
    {reconnecting && <div className="terminal-reconnecting" role="status">正在重连…</div>}
  </div>;
}

// The shell a workspace's tab last had in front, so a tab drawn again comes back to the same one.
const fronts = new Map<string, string>();
const viewListeners = new Map<string, (view: TerminalView, sessionId?: string) => void>();

function TerminalSessions({ context, view }: { context: UiContext; view: TerminalView }) {
  const [{ sessions, front }, setBar] = useState(() => {
    const remembered = fronts.get(view.workspaceId);
    const front = view.sessions.find(item => item.sessionId === remembered) ?? view.sessions[0];
    return { sessions: view.sessions, front: front.sessionId };
  });
  const [renaming, setRenaming] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const element = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (front) fronts.set(view.workspaceId, front);
    else fronts.delete(view.workspaceId);
  }, [view.workspaceId, front]);
  useEffect(() => {
    const listener = (next: TerminalView, sessionId?: string) => {
      setBar((current) => {
        const keep = current.sessions.some((item) => item.sessionId === current.front)
          && next.sessions.some((item) => item.sessionId === current.front);
        const front = sessionId && next.sessions.some((item) => item.sessionId === sessionId) ? sessionId
          : keep ? current.front
          : next.sessions[0]?.sessionId ?? '';
        return { sessions: next.sessions, front };
      });
    };
    viewListeners.set(view.workspaceId, listener);
    return () => { if (viewListeners.get(view.workspaceId) === listener) viewListeners.delete(view.workspaceId); };
  }, [view.workspaceId]);

  const pick = (sessionId: string) => setBar(current => ({ ...current, front: sessionId }));
  const step = (direction: number) => {
    const at = sessions.findIndex((item) => item.sessionId === front);
    pick(sessions[(at + direction + sessions.length) % sessions.length].sessionId);
  };
  const create = async () => {
    if (activeTerminal?.workspaceId !== view.workspaceId) { context.notify.warn(noTerminal); return; }
    try {
      const next = await context.ui.request<TerminalView>('create', activeTerminal);
      setBar({ sessions: next.sessions, front: next.sessions.at(-1)!.sessionId });
    } catch (failure) { context.notify.error((failure as Error).message); }
  };
  const kill = async (sessionId: string) => {
    try { await context.ui.request('kill', { workspaceId: view.workspaceId, sessionId }); }
    catch (failure) { context.notify.error((failure as Error).message); return; }
    // Only hold focus for the pane being removed. The user may already be typing in another one.
    if (fronts.get(view.workspaceId) === sessionId && element.current?.contains(document.activeElement)) {
      element.current.closest<HTMLElement>('[data-plugin]')?.focus();
    }
    // Other closes or selections may have completed while the shell was stopping.
    setBar(current => {
      const at = current.sessions.findIndex(item => item.sessionId === sessionId);
      if (at < 0) return current;
      const rest = current.sessions.filter(item => item.sessionId !== sessionId);
      const next = current.front === sessionId ? rest[Math.max(at - 1, 0)]?.sessionId ?? '' : current.front;
      return { sessions: rest, front: next };
    });
  };

  // What the page draws is a terminal, and the keys of the page belong to the shell the bar has in front.
  const focusFront = () => element.current?.querySelector<HTMLElement>('.terminal-pane:not([hidden]) .xterm-helper-textarea')?.focus();
  const stopRename = () => { setRenaming(null); focusFront(); };
  const rename = async (sessionId: string, title: string) => {
    stopRename();
    const name = title.trim();
    if (!name || name === sessions.find((item) => item.sessionId === sessionId)?.title) return;
    try {
      await context.ui.request('rename', { workspaceId: view.workspaceId, sessionId, title: name });
      setBar(current => ({ ...current, sessions: current.sessions.map(item => item.sessionId === sessionId ? { ...item, title: name } : item) }));
    } catch (failure) { context.notify.error((failure as Error).message); }
  };

  // A key that shows this view leaves the keys on the page, so the shell in front takes them; Ctrl+Shift+Q leaves them
  // on the page instead, where the bar's own keys still answer.
  useEffect(() => {
    const page = element.current?.closest<HTMLElement>('[data-plugin]');
    if (!page) return;
    page.addEventListener('wangcai:shown', focusFront);
    // A page a key opened is focused before the terminal in it exists, so the keys are taken here as well.
    if (page.contains(document.activeElement)) focusFront();
    return () => page.removeEventListener('wangcai:shown', focusFront);
  }, [front]);

  // Ctrl+Shift+H and L walk the bar, N opens a shell, W closes the one in front and R names it. They are bound over the
  // whole page, the terminal's own field included, and are taken before the terminal reads them; the name field keeps
  // the keys of its own while it is open.
  useEffect(() => {
    const page = element.current?.closest<HTMLElement>('[data-plugin]');
    if (!page) return;
    const bindings = [{ keys: '<C-S-n>', run: () => { void create(); } }];
    if (front) bindings.push(
      { keys: '<C-S-h>', run: () => step(-1) },
      { keys: '<C-S-l>', run: () => step(1) },
      { keys: '<C-S-w>', run: () => void kill(front) },
      { keys: '<C-S-r>', run: () => { setDraft(sessions.find((item) => item.sessionId === front)?.title ?? ''); setRenaming(front); } },
    );
    return bindKeys(page, bindings, { fields: 'all', ignore: (event) => pressIn(event, '.terminal-rename') });
  }, [sessions, front]);

  return <div className="terminal-view" ref={element}>
    <div className="terminal-bar" role="tablist" aria-label="终端会话" data-wc-scrollbar-hidden="">
      {sessions.map((item) => <div className="terminal-session" key={item.sessionId}>
        {/* Enter takes the name; leaving the field any other way leaves the name as it was. */}
        {renaming === item.sessionId
          ? <input className="terminal-rename" autoFocus value={draft} aria-label={`重命名 ${item.title}`}
            onChange={(event) => setDraft(event.target.value)}
            onBlur={() => setRenaming(null)}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' && event.key !== 'Escape') return;
              // Closing the field puts the terminal under the press while it is still down, and a press left alive
              // reaches it as a keypress of its own: a Return would run the line the shell is waiting on.
              event.preventDefault();
              if (event.key === 'Enter') void rename(item.sessionId, draft);
              else stopRename();
            }} />
          : <button role="tab" aria-selected={item.sessionId === front} title={`${view.machine.name}: ${item.location}`}
            onClick={() => pick(item.sessionId)}>{item.title}</button>}
        <button className="terminal-session-close" aria-label={`关闭 ${item.title}`} onClick={() => void kill(item.sessionId)}>×</button>
      </div>)}
      <button className="terminal-new" aria-label="新建终端" onClick={() => void create()}>+</button>
    </div>
    {sessions.map((item) => <TerminalPane key={item.sessionId} context={context} workspaceId={view.workspaceId}
      sessionId={item.sessionId} active={item.sessionId === front} />)}
  </div>;
}

export function open(context: UiContext) {
  const initial = activeTerminal;
  if (!initial) {
    context.notify.warn(noTerminal);
    return;
  }
  const { workspaceId } = initial;
  context.host.tabs({
    id: 'terminal', title, workspaceId, tooltip: initial.machine.name,
    mount(container: HTMLElement) {
      container.classList.add('wangcai-terminal');
      container.style.fontFamily = profile.font.family;
      const root = createRoot(container);
      let started = false;
      let disposed = false;
      return {
        // Core registers every tab up front. Open or restore the workspace's shells only when this one is first shown.
        async onSelect() {
          if (started) return;
          started = true;
          const workspace = activeTerminal?.workspaceId === workspaceId ? activeTerminal : initial;
          try {
            const view = await context.ui.request<TerminalView>('open', workspace);
            if (!disposed) root.render(<TerminalSessions context={context} view={view} />);
          } catch (error) {
            started = false;
            if (!disposed) context.notify.error((error as Error).message);
          }
        },
        dispose() { disposed = true; root.unmount(); },
      };
    },
  });
}

export async function mount(_container: HTMLElement, context: UiContext) {
  profile = context.host.config;
  const offActive = context.global.subscribe<WorkspaceActive | null>('workspace:active', (value) => { activeTerminal = value; });
  // Core removes a workspace's saved tab choice only when the workspace closes. Moving
  // it to another window also triggers onClose, and unmounted tabs get no callback.
  let workspaces: string[] | undefined;
  const offSelected = context.global.subscribe<Record<string, string>>('selected-tabs', (selected) => {
    if (workspaces !== undefined) {
      for (const id of workspaces) {
        if (Object.hasOwn(selected, id)) continue;
        fronts.delete(id);
        void context.ui.request('close', id).catch((error: Error) => context.notify.error(error.message));
      }
    }
    workspaces = Object.keys(selected);
  });
  const offTheme = context.global.subscribe<Theme>('theme', (theme) => { profile = { ...profile, theme }; });
  const selected = await window.wangcai.call('selected-tabs') as Record<string, string>;
  if (workspaces === undefined) workspaces = Object.keys(selected);
  void context.global.publish('workspace:query', null)
    .catch((error: Error) => context.notify.error(error.message));
  // A content link with an `exec://` command opens this view and fills the shell prompt. Links of other schemes
  // belong to other plugins.
  const offClick = context.window.subscribe<UriClick | { type?: string }>('onclick', (click) => {
    if (click.type !== 'exec') return;
    const link = click as UriClick;
    let command: string;
    try {
      command = decodeURIComponent(link.uri.slice('exec://'.length));
    } catch {
      context.notify.error('命令编码无效');
      return;
    }
    if (!command.trim()) {
      context.notify.error('命令为空');
      return;
    }
    const workspaceId = link.workspaceId || activeTerminal?.workspaceId;
    if (!workspaceId) return;
    const name = activeTerminal?.workspaceId === workspaceId ? activeTerminal.name : undefined;
    void context.ui.request<{ view: TerminalView; sessionId: string }>('exec', {
      workspaceId, name, machine: link.machine, cwd: link.cwd ?? '', command, sessionId: fronts.get(workspaceId),
    }).then((result) => {
      viewListeners.get(workspaceId)?.(result.view, result.sessionId);
      return context.window.publish('core:show-view', { plugin: 'terminal' });
    }).catch((error: Error) => context.notify.error(error.message));
  });
  return () => { offActive(); offSelected(); offTheme(); offClick(); };
}
