import type { IBufferCell, IBufferCellPosition, ILink, ILinkProvider, Terminal } from '@xterm/xterm';

type Target = { uri: string };
type LinkCell = IBufferCell & { hasExtendedAttrs(): boolean; extended: { urlId: Target | 0 } };

export function registerFileLinks(term: Terminal, open: (uri: string) => void) {
  const { _core: core } = term as unknown as {
    _core: {
      _inputHandler: { _createHyperlink(params: string, uri: string): boolean; _finishHyperlink(): boolean };
      _linkProviderService: { linkProviders: ILinkProvider[] };
      _oscLinkService: { registerLink(data: Target): Target; addLineToLink(): void };
      screenElement: HTMLElement;
      _mouseService: unknown;
      linkifier: {
        currentLink: { link: ILink } | undefined;
        _isMouseOut: boolean;
        _activeLine: number;
        _lastBufferCell: IBufferCellPosition | undefined;
        _lastMouseEvent: MouseEvent | undefined;
        _positionFromMouseEvent(event: MouseEvent, element: HTMLElement, mouseService: unknown): IBufferCellPosition | undefined;
        _clearCurrentLink(): void;
        _askForLink(position: IBufferCellPosition, useLineCache: boolean): void;
      };
    };
  };
  // xterm marks the row before wrapping. Store the target in the cell's urlId slot so it follows the cell through reflow and trimming.
  core._oscLinkService.registerLink = (target) => target;
  core._oscLinkService.addLineToLink = () => {};

  // xterm 5.5's OSC parser splits URIs at semicolons. Keep the entire file URI and its native cell attributes.
  term.parser.registerOscHandler(8, (data) => {
    const separator = data.indexOf(';');
    if (separator === -1) return true;
    const uri = data.slice(separator + 1);
    return /^file:\/\//i.test(uri)
      ? core._inputHandler._createHyperlink(data.slice(0, separator), uri)
      : core._inputHandler._finishHyperlink();
  });

  // The stock OSC provider misses a link that starts in the last occupied cell of a row.
  core._linkProviderService.linkProviders.length = 0;
  term.registerLinkProvider({
    provideLinks(y, callback) {
      const buffer = term.buffer.active;
      const line = buffer.getLine(y - 1);
      if (!line) return callback(undefined);
      const cell = buffer.getNullCell() as LinkCell;
      const links: ILink[] = [];
      let start = 0;
      let target: Target | 0 = 0;
      for (let x = 0; x <= line.length; x++) {
        const next = line.getCell(x, cell) && cell.hasExtendedAttrs() && (cell.getChars() || cell.getWidth() === 0)
          ? cell.extended.urlId : 0;
        if (next === target) continue;
        if (target) {
          const { uri } = target;
          links.push({
            text: uri,
            range: { start: { x: start + 1, y }, end: { x, y } },
            activate(event) { if (event.button === 0 && !term.hasSelection()) open(uri); },
          });
        }
        start = x;
        target = next;
      }
      callback(links);
    },
  });

  const { linkifier, screenElement } = core;
  // Re-entering the same cell must read the row again even if the buffer has not changed.
  screenElement.addEventListener('mouseleave', () => {
    linkifier._lastBufferCell = undefined;
    linkifier._activeLine = -1;
  });
  // xterm watches the previously linked row. Look up the hovered cell when repainting a row it is not watching.
  term.onRender(({ start, end }) => {
    if (linkifier._isMouseOut || !linkifier._lastMouseEvent) return;
    const position = linkifier._positionFromMouseEvent(linkifier._lastMouseEvent, screenElement, core._mouseService);
    if (!position) return;
    const row = position.y - term.buffer.active.viewportY - 1;
    if (row < start || row > end || linkifier.currentLink?.link.range.start.y === position.y) return;
    linkifier._clearCurrentLink();
    linkifier._askForLink(position, false);
    linkifier._lastBufferCell = position;
  });
}
