import type { KeybindingsManager, Theme } from '@earendil-works/pi-coding-agent';
import { Input, SelectList, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi, type Component, type Focusable, type TuiMouseEvent, type TuiMouseEventResult } from '@earendil-works/pi-tui';

export type DashboardRow = {
  id: string;
  type: 'resource' | 'package';
  name: string;
  source: string;
  kind: string;
  group?: string;
  groupOrder?: number;
  packageName?: string;
  enabled?: boolean;
  protected?: boolean;
  canToggle?: boolean;
  canUpdate?: boolean;
  canRemove?: boolean;
  status?: string;
  description?: string;
  details: string[];
};
export type DashboardModel = { scope: string; dirty: boolean; needsReload: boolean; rows: DashboardRow[] };
export type DashboardState = { view: 'extensions' | 'packages'; query: string; selectedId?: string };
export type DashboardAction = {
  type: 'open' | 'toggle' | 'save' | 'pending' | 'discard' | 'update' | 'remove' | 'exit';
  id?: string;
};

const kindLabels: Record<string, string> = { auto: '本地发现', settings: '本地配置', local: '本地', git: 'Git', npm: 'npm', builtin: '内置' };
// Same single-line boundary as core.clean; also consume unterminated terminal strings.
const clean = (text: string) => String(text ?? '')
  .replace(/\x1b[\]P^_][\s\S]*?(?:\x07|\x1b\\|$)/g, '')
  .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
  .replace(/[\x00-\x1f\x7f-\x9f]/g, ' ');

/** One interaction only: changes are intents; the parent owns confirmation and persistence. */
export class ManagerDashboard implements Component, Focusable {
  readonly capturesViewportInput = true;
  private readonly input = new Input({ prompt: '/ ', placeholder: '搜索名称、来源或详情' });
  private readonly rows: DashboardRow[];
  private searching = false;
  private searchBefore?: { query: string; selectedId?: string };
  private hasFocus = false;
  private finished = false;
  private detailId?: string;
  private detailOffset = 0;
  private detailPage = 1;
  private detailMax = 0;
  private lastTabRow = -1;
  private lastExtTabEnd = 0;
  private lastPkgTabStart = 0;
  private lastPkgTabEnd = 0;
  private lastBodyStartRow = 5;
  private lastBodyHeight = 0;
  private lastListHeight = 0;
  private lastDetailStartCol = -1;
  private lastDetailStartRow = -1;
  private lastListRowIds: (string | undefined)[] = [];

  constructor(
    readonly model: DashboardModel,
    readonly state: DashboardState,
    private readonly theme: Theme,
    private readonly keybindings: KeybindingsManager,
    private readonly requestRender: () => void,
    private readonly done: (action: DashboardAction) => void,
    public terminalRows: number | (() => number) = 24,
  ) {
    this.rows = model.rows.map((row) => ({ ...row, name: clean(row.name), source: clean(row.source), kind: clean(row.kind), group: row.group === undefined ? undefined : clean(row.group), packageName: row.packageName === undefined ? undefined : clean(row.packageName), status: row.status === undefined ? undefined : clean(row.status), description: row.description === undefined ? undefined : clean(row.description), details: row.details.map(clean) }));
    const groups = new Map<string, { order: number; index: number }>();
    for (const row of this.rows) {
      const key = (row.group ?? '').toLocaleLowerCase();
      if (!groups.has(key)) groups.set(key, { order: row.groupOrder ?? 1, index: groups.size });
      else groups.get(key)!.order = Math.min(groups.get(key)!.order, row.groupOrder ?? 1);
    }
    this.rows.sort((a, b) => {
      const left = groups.get((a.group ?? '').toLocaleLowerCase())!, right = groups.get((b.group ?? '').toLocaleLowerCase())!;
      return left.order - right.order || left.index - right.index;
    });
    state.query = clean(state.query);
    this.input.onSubmit = () => this.endSearch(false);
    this.input.onEscape = () => this.endSearch(true);
    this.visibleRows();
  }

  get focused() { return this.hasFocus; }
  set focused(value: boolean) {
    this.hasFocus = value;
    this.input.focused = value && this.searching;
  }

  invalidate() { this.input.invalidate(); }

  private changed() {
    this.invalidate();
    this.requestRender();
  }

  private emit(type: DashboardAction['type'], id?: string) {
    if (this.finished) return;
    this.finished = true;
    this.input.focused = false;
    this.done(id === undefined ? { type } : { type, id });
  }

  private visibleRows() {
    const query = this.state.query.toLocaleLowerCase().trim();
    const rows = this.rows.filter((row) => {
      if (row.type !== (this.state.view === 'extensions' ? 'resource' : 'package')) return false;
      return !query || [row.name, row.source, row.kind, row.group ?? '', row.packageName ?? '', row.description ?? '', ...row.details].join(' ').toLocaleLowerCase().includes(query);
    });
    if (!rows.some((row) => row.id === this.state.selectedId)) this.state.selectedId = rows[0]?.id;
    return rows;
  }

  private endSearch(cancel: boolean) {
    if (cancel && this.searchBefore) Object.assign(this.state, this.searchBefore);
    else this.state.query = clean(this.input.getValue());
    this.searching = false;
    this.input.focused = false;
    this.searchBefore = undefined;
    this.visibleRows();
    this.changed();
  }

  handleInput(data: string) {
    if (this.finished || matchesKey(data, 'ctrl+c')) return;
    const cancel = matchesKey(data, 'escape');
    const confirm = matchesKey(data, 'enter') || data === '\n' || this.keybindings.matches(data, 'tui.select.confirm');
    if (this.searching) {
      if (cancel) this.endSearch(true);
      else if (confirm) this.endSearch(false);
      else {
        this.input.handleInput(data);
        const query = clean(this.input.getValue());
        if (query !== this.input.getValue()) this.input.setValue(query);
        this.state.query = query;
        this.visibleRows();
        this.changed();
      }
      return;
    }
    if (cancel) { this.emit('exit'); return; }
    const rows = this.visibleRows();
    const selected = rows.find((row) => row.id === this.state.selectedId);
    if (matchesKey(data, 'pageup') || matchesKey(data, 'pagedown')) {
      this.detailOffset = Math.max(0, Math.min(this.detailMax, this.detailOffset + (matchesKey(data, 'pageup') ? -1 : 1) * this.detailPage));
    } else if (this.keybindings.matches(data, 'tui.select.up') || this.keybindings.matches(data, 'tui.select.down')) {
      if (rows.length) {
        const up = this.keybindings.matches(data, 'tui.select.up');
        const index = rows.findIndex((row) => row.id === this.state.selectedId);
        this.state.selectedId = rows[(index + (up ? -1 : 1) + rows.length) % rows.length].id;
      }
    } else if (matchesKey(data, 'tab')) {
      this.state.view = this.state.view === 'extensions' ? 'packages' : 'extensions';
      this.visibleRows();
    } else if (matchesKey(data, '/')) {
      this.searchBefore = { query: this.state.query, selectedId: this.state.selectedId };
      this.input.setValue(this.state.query);
      this.input.handleInput('\x05'); // Pi Input: position the cursor at the end of the existing query.
      this.searching = true;
      this.input.focused = this.focused;

    } else if (confirm) {
      if (selected?.type === 'package') this.emit('open', selected.id);
      return;
    } else if (matchesKey(data, 'space')) {
      if (selected && !selected.protected && (selected.type === 'resource' || selected.canToggle)) this.emit('toggle', selected.id);
      return;
    } else if (matchesKey(data, 'u') || matchesKey(data, 'd')) {
      const action = matchesKey(data, 'u') ? 'update' : 'remove';
      if (this.packageActionAllowed(selected, action)) this.emit(action, selected!.id);
      return;
    } else {
      const shortcuts = { s: 'save', p: 'pending', x: 'discard' } as const;
      for (const key of Object.keys(shortcuts) as (keyof typeof shortcuts)[]) {
        if (matchesKey(data, key)) { this.emit(shortcuts[key]); return; }
      }
      return;
    }
    this.changed();
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (this.finished) return undefined;
    const inBody = event.y >= this.lastBodyStartRow && event.y < this.lastBodyStartRow + this.lastBodyHeight;
    const overDetail = inBody && (
      this.lastDetailStartCol >= 0
        ? event.x >= this.lastDetailStartCol
        : this.lastDetailStartRow >= 0 && event.y >= this.lastDetailStartRow
    );

    if (event.type === 'wheel' && event.wheelDelta) {
      if (overDetail) {
        const step = event.wheelDelta > 0 ? 2 : -2;
        const next = Math.max(0, Math.min(this.detailMax, this.detailOffset + step));
        const changed = next !== this.detailOffset;
        this.detailOffset = next;
        if (changed) this.changed();
        return { handled: true, render: changed };
      }
      const rows = this.visibleRows();
      if (!rows.length) return { handled: true, render: false };
      const currentIdx = Math.max(0, rows.findIndex((row) => row.id === this.state.selectedId));
      const delta = event.wheelDelta < 0 ? -1 : 1;
      const nextIdx = Math.max(0, Math.min(rows.length - 1, currentIdx + delta));
      const changed = nextIdx !== currentIdx;
      if (changed) {
        this.state.selectedId = rows[nextIdx]!.id;
        this.changed();
      }
      return { handled: true, render: changed };
    }

    if (event.type === 'click' && event.button === 'left') {
      if (this.searching && event.y !== this.lastTabRow + 1) {
        this.endSearch(false);
      }
      if (this.lastTabRow >= 0 && event.y === this.lastTabRow) {
        if (event.x >= 1 && event.x < this.lastExtTabEnd && this.state.view !== 'extensions') {
          this.state.view = 'extensions';
          this.visibleRows();
          this.changed();
          return { handled: true, render: true };
        }
        if (event.x >= this.lastPkgTabStart && event.x < this.lastPkgTabEnd && this.state.view !== 'packages') {
          this.state.view = 'packages';
          this.visibleRows();
          this.changed();
          return { handled: true, render: true };
        }
        return { handled: true, render: false };
      }
      if (inBody && !overDetail) {
        const rowOffset = event.y - this.lastBodyStartRow;
        if (rowOffset >= 0 && rowOffset < this.lastListHeight) {
          const rowId = this.lastListRowIds[rowOffset];
          if (rowId) {
            if (rowId !== this.state.selectedId) {
              this.state.selectedId = rowId;
              this.changed();
              return { handled: true, render: true };
            }
            if ((event.clickCount ?? 1) >= 2) {
              const selected = this.visibleRows().find((r) => r.id === rowId);
              if (selected?.type === 'package') this.emit('open', rowId);
            }
            return { handled: true, render: false };
          }
        }
      }
      return { handled: true, render: false };
    }
    return undefined;
  }

  private packageActionAllowed(row: DashboardRow | undefined, action: 'update' | 'remove') {
    return row?.type === 'package' && !row.protected && (action === 'update'
      ? row.canUpdate !== false && row.kind !== 'local'
      : row.canRemove !== false);
  }

  private status(row: DashboardRow) {
    return row.status ?? (row.protected ? '只读' : row.type === 'package' ? '已配置' : row.enabled ? '启用' : '禁用');
  }

  private listLines(rows: DashboardRow[], width: number, height: number) {
    if (!rows.length) {
      this.lastListRowIds = [];
      return [this.theme.fg('warning', '没有匹配项'), this.theme.fg('dim', '/ 修改搜索')].slice(0, height);
    }
    const grouped = rows.some((row) => row.group);
    const ungroupedVisible = Math.max(1, height - (rows.length > height ? 1 : 0));
    const list = new SelectList(rows.map((row) => ({
      value: row.id,
      label: `[${this.status(row)}] ${row.name} · ${row.type === 'resource' && row.packageName ? row.packageName : kindLabels[row.kind] ?? row.kind}`,
    })), grouped ? rows.length : ungroupedVisible, {
      selectedPrefix: (text) => this.theme.fg('accent', text),
      selectedText: (text) => this.theme.fg('accent', this.theme.bold(truncateToWidth(text, width, '…', true))),
      description: (text) => this.theme.fg('muted', text),
      scrollInfo: (text) => this.theme.fg('dim', text),
      noMatch: (text) => this.theme.fg('warning', text),
    }, { truncatePrimary: ({ text, maxWidth }) => truncateToWidth(text, maxWidth, '…') });
    const selected = rows.findIndex((row) => row.id === this.state.selectedId);
    list.setSelectedIndex(selected);
    const rendered = list.render(width);
    if (!grouped) {
      const startIndex = Math.max(0, Math.min(selected - Math.floor(ungroupedVisible / 2), rows.length - ungroupedVisible));
      const count = Math.min(ungroupedVisible, rows.length);
      this.lastListRowIds = Array.from({ length: count }, (_, i) => rows[startIndex + i]?.id);
      return rendered.slice(0, height);
    }
    if (height <= 1) {
      this.lastListRowIds = [rows[selected]?.id];
      return [rendered[selected]];
    }
    const key = (row: DashboardRow) => (row.group ?? '其他来源').toLocaleLowerCase();
    const counts = new Map<string, number>();
    for (const row of rows) counts.set(key(row), (counts.get(key(row)) ?? 0) + 1);
    const heading = (row: DashboardRow) => this.theme.fg('accent', this.theme.bold(truncateToWidth(`── ${row.group ?? '其他来源'} · ${counts.get(key(row))} 项 ──`, width, '…')));
    const entries: { text: string; row: DashboardRow; heading: boolean }[] = [];
    rows.forEach((row, index) => {
      if (!index || key(row) !== key(rows[index - 1])) entries.push({ text: heading(row), row, heading: true });
      entries.push({ text: rendered[index], row, heading: false });
    });
    const selectedPosition = entries.findIndex((entry) => !entry.heading && entry.row.id === this.state.selectedId);
    let start = Math.max(0, Math.min(selectedPosition - Math.floor(height / 2), entries.length - height));
    const viewport = () => {
      const sticky = entries[start].heading ? [] : [{ text: heading(entries[start].row), row: entries[start].row, heading: true }];
      return [...sticky, ...entries.slice(start, start + height - sticky.length)];
    };
    let visible = viewport();
    while (!visible.some((entry) => !entry.heading && entry.row.id === this.state.selectedId)) { start++; visible = viewport(); }
    this.lastListRowIds = visible.map((entry) => entry.heading ? undefined : entry.row.id);
    return visible.map((entry) => entry.text);
  }

  private detailLines(row: DashboardRow | undefined, width: number, height: number) {
    if (!row) return [this.theme.fg('muted', '暂无详情 · / 搜索')];
    const status = `${row.enabled === undefined ? '' : row.enabled ? '已启用 · ' : '已禁用 · '}${this.status(row)} · ${kindLabels[row.kind] ?? row.kind}`;
    if (this.detailId !== row.id) { this.detailId = row.id; this.detailOffset = 0; }
    const lines = [
      ...(height > 2 ? [
        this.theme.fg('accent', this.theme.bold(truncateToWidth(row.name, width))),
        this.theme.fg(row.protected ? 'warning' : row.enabled === false ? 'muted' : 'success', truncateToWidth(status, width)),
      ] : []),
      ...(row.description ? [
        ...(height > 2 ? [this.theme.fg('accent', '功能简介')] : []),
        ...wrapTextWithAnsi(row.description, width).map((line) => this.theme.fg('text', line)),
        '',
      ] : []),
      ...[row.source, ...row.details].filter(Boolean).flatMap((text) => wrapTextWithAnsi(text, width).map((line) => this.theme.fg('muted', line))),
    ];
    const overflow = lines.length > height;
    this.detailPage = Math.max(1, height - (overflow && height > 1 ? 1 : 0));
    this.detailMax = Math.max(0, lines.length - this.detailPage);
    this.detailOffset = Math.min(this.detailOffset, this.detailMax);
    const visible = lines.slice(this.detailOffset, this.detailOffset + this.detailPage);
    if (overflow && height > 1) visible.push(this.theme.fg('dim', `${this.detailOffset + 1}–${this.detailOffset + visible.length}/${lines.length} · PgUp/PgDn 滚动详情`));
    return visible;
  }

  render(width: number): string[] {
    width = Math.max(0, Math.floor(width));
    if (!width) return [''];
    const terminalRows = typeof this.terminalRows === 'function' ? this.terminalRows() : this.terminalRows;
    const height = Math.max(1, Math.floor(terminalRows));
    const inner = Math.max(1, width - 2);
    const th = this.theme;
    const fit = (text: string, columns = inner) => truncateToWidth(text, columns, '…', true);
    const border = (left: string, right: string, title = '') => {
      const label = truncateToWidth(title, inner, '');
      return th.fg('border', left) + th.fg('accent', label) + th.fg('border', '─'.repeat(Math.max(0, inner - visibleWidth(label))) + right);
    };
    const frame = (text: string) => th.fg('border', '│') + fit(text) + th.fg('border', '│');
    const resources = this.rows.filter((row) => row.type === 'resource');
    const packages = this.rows.length - resources.length;
    const rows = this.visibleRows();
    const selected = rows.find((row) => row.id === this.state.selectedId);
    const narrow = inner < 46;
    const actions: string[] = [];
    if (selected && !selected.protected && (selected.type === 'resource' || selected.canToggle)) actions.push(selected.type === 'package'
      ? narrow ? '空格整包开关' : '空格 整包开关'
      : narrow ? '空格启停' : '空格 启停');
    if (this.model.dirty) actions.push(narrow ? 's存 p差异 x弃' : 's 保存 · p 差异 · x 放弃');
    if (this.packageActionAllowed(selected, 'update')) actions.push(narrow ? 'u更新' : 'u 更新包');
    if (this.packageActionAllowed(selected, 'remove')) actions.push(narrow ? 'd卸载' : 'd 卸载包');
    const footer = (this.searching
      ? narrow ? ['Enter完成 Esc取消'] : ['搜索中 · Enter 完成 · Esc 取消搜索']
      : narrow ? [selected?.type === 'package' ? '↑↓ ↵菜单 Tab / Esc' : '↑↓ Tab / Esc退', actions.join(' ')] : [
        ['↑↓ 选择', selected?.type === 'package' ? 'Enter 包菜单' : '', 'Tab 切页', '/ 搜索', 'Esc 退出'].filter(Boolean).join(' · '),
        actions.join(' · '),
      ]).filter(Boolean).flatMap((line) => wrapTextWithAnsi(line, inner));
    const scope = clean(this.model.scope);
    const changes = th.fg(this.model.dirty ? 'warning' : 'success', this.model.dirty ? '● 未保存' : '✓ 已保存');
    const meta = inner < 26
      ? `${th.fg('accent', scope)} ${th.fg(this.model.dirty ? 'warning' : 'success', this.model.dirty ? '●未存' : '✓已存')}${this.model.needsReload ? th.fg('warning', ' ↻重载') : ''}`
      : `${th.fg('accent', scope)} · ${changes}${this.model.needsReload ? th.fg('warning', ' · 待重载') : ''}`;
    const extensionTab = `扩展 ${resources.length}`;
    const packageTab = `包 ${packages}`;
    const extTabText = this.state.view === 'extensions' ? th.fg('accent', th.bold(`[${extensionTab}]`)) : th.fg('muted', extensionTab);
    const pkgTabText = this.state.view === 'packages' ? th.fg('accent', th.bold(`[${packageTab}]`)) : th.fg('muted', packageTab);
    const tabs = `${extTabText}  ${pkgTabText}${inner >= 46 ? th.fg('dim', ` · 启用 ${resources.filter((row) => row.enabled).length}/${resources.length}`) : ''}`;
    const position = `${rows.length ? rows.findIndex((row) => row.id === this.state.selectedId) + 1 : 0}/${rows.length}`;
    const search = this.searching ? this.input.render(inner)[0] : th.fg('dim', selected?.group && narrow
      ? `${selected.group} · ${position}`
      : `${position} · ${this.state.query ? `/ ${this.state.query}` : '/ 搜索'}`);
    const header = [meta, tabs, search];
    const bodyHeight = Math.max(1, height - header.length - footer.length - 4);
    const body: string[] = [];
    let listHeightUsed = bodyHeight;
    let detailStartCol = -1;
    let detailStartRowInBody = -1;
    if (inner >= 70) {
      const left = Math.floor((inner - 3) * 0.48);
      const right = inner - left - 3;
      detailStartCol = 1 + left + 2;
      const list = this.listLines(rows, left, bodyHeight);
      const details = this.detailLines(selected, right, bodyHeight);
      for (let i = 0; i < bodyHeight; i++) body.push(fit(list[i] ?? '', left) + th.fg('border', ' │ ') + fit(details[i] ?? '', right));
    } else {
      const detailHeight = bodyHeight >= 6 ? Math.min(5, Math.floor(bodyHeight / 3)) : bodyHeight >= 3 && !rows.some((row) => row.group) ? 1 : 0;
      const listHeight = bodyHeight - detailHeight - (detailHeight ? 1 : 0);
      listHeightUsed = listHeight;
      if (detailHeight) detailStartRowInBody = listHeight + 1;
      const list = this.listLines(rows, inner, listHeight);
      for (let i = 0; i < listHeight; i++) body.push(list[i] ?? '');
      if (detailHeight) body.push(th.fg('border', '─'.repeat(inner)), ...this.detailLines(selected, inner, detailHeight));
      while (body.length < bodyHeight) body.push('');
    }
    const lines = [border('╭', '╮', ' 扩展管理 '), ...header.map(frame), border('├', '┤'), ...body.map(frame), border('├', '┤'), ...footer.map((line) => frame(th.fg('dim', line))), border('╰', '╯')];
    const compact = lines.length > height;
    this.lastTabRow = compact ? -1 : 2;
    this.lastExtTabEnd = 1 + visibleWidth(extTabText);
    this.lastPkgTabStart = this.lastExtTabEnd + 2;
    this.lastPkgTabEnd = this.lastPkgTabStart + visibleWidth(pkgTabText);
    this.lastBodyStartRow = compact ? 1 : 1 + header.length + 1;
    this.lastBodyHeight = bodyHeight;
    this.lastListHeight = listHeightUsed;
    this.lastDetailStartCol = detailStartCol;
    this.lastDetailStartRow = detailStartRowInBody >= 0 ? this.lastBodyStartRow + detailStartRowInBody : -1;
    // Tiny terminals still retain the current selection and the exit hint.
    const result = compact ? [lines[0], ...body.map(frame), ...footer.map((line) => frame(line)), lines.at(-1)!].slice(-height) : lines;
    return result.map((line) => truncateToWidth(line, width, ''));
  }
}
