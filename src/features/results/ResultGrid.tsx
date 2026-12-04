import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { defaultRangeExtractor, useVirtualizer, type Range } from "@tanstack/react-virtual";
import { ArrowDown, ArrowUp, ArrowUpRight, Eye } from "lucide-react";
import type { Cell, ResultColumn, Sort } from "@/bindings";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger
} from "@/components/ui/context-menu";
import { isJsonColumn } from "@/features/results/CellDetail";
import { formatCell, gridText, isNumeric } from "@/features/results/format";
import { jsonProblem } from "@/features/results/jsonCheck";
import { RowDialog } from "@/features/results/RowDialog";
import { cn } from "@/lib/utils";

export type SelectedCell = { row: number; column: number };

/** The rows an action applies to: the ones picked together, else the selected cell's. */
export function pickedRows(selected: SelectedCell | null, rows: number[]): number[] {
  return rows.length > 0 ? rows : selected ? [selected.row] : [];
}

/** Every row from one to the other, both included, in order. */
function rowRange(from: number, to: number): number[] {
  const first = Math.min(from, to);
  return Array.from({ length: Math.abs(to - from) + 1 }, (_, offset) => first + offset);
}

/** Inline editing hooks; without them the grid is read-only. */
export type GridEditing = {
  canEdit: (row: number, column: number) => boolean;
  /** value the inline input starts from; null is NULL, shown as a placeholder */
  textFor: (row: number, column: number) => string | null;
  /** null writes NULL */
  onCommit: (row: number, column: number, value: string | null) => void;
  /** values the column accepts (enum, boolean): edited with a list instead of free text */
  optionsFor?: (column: number) => string[];
  rowStatus: (row: number) => "new" | "deleted" | null;
  isEdited: (row: number, column: number) => boolean;
  /** just saved: the hatch develops away */
  isDeveloping?: (row: number, column: number) => boolean;
  /** the stored value an edited cell replaces; null when the cell is not an edit */
  originalFor?: (row: number, column: number) => Cell | null;
  /** Ctrl+Z on an edited cell: back to the stored value */
  revert?: (row: number, column: number) => void;
};

/** A cell that leads somewhere else (a foreign key): an icon in the cell and Alt+Enter. */
export type CellLink = {
  /** what following does, read aloud and on hover; null when the cell leads nowhere */
  label: (row: number, column: number) => string | null;
  follow: (row: number, column: number) => void;
};

/** `value` is null while the cell holds NULL; `initial` is what editing started from. */
type CellEditor = SelectedCell & { value: string | null; initial: string | null };

type ResultGridProps = {
  columns: ResultColumn[];
  rows: Cell[][];
  hasMore: boolean;
  isLoadingMore: boolean;
  onLoadMore?: () => void;
  sort?: Sort | null;
  onSortChange?: (column: string) => void;
  /** id of the text saying why sorting is locked right now (staged edits) */
  sortLockedBy?: string;
  selected: SelectedCell | null;
  /** null clears the selection (and closes the cell detail) */
  onSelect: (cell: SelectedCell | null) => void;
  editing?: GridEditing;
  /** said when Enter, F2 or a double click meets a cell that cannot be edited */
  readOnlyHint?: string;
  /** what the grid shows, e.g. the table name */
  label?: string;
  /** Space toggles the full-value panel; Escape closes it before clearing the selection */
  detailOpen?: boolean;
  onToggleDetail?: () => void;
  link?: CellLink;
  /** rows picked together (Ctrl/Shift+click, Shift+↑↓, Ctrl+A); empty when only the cell's row is */
  selectedRows?: number[];
  /** present: several rows can be picked at once */
  onSelectRows?: (rows: number[]) => void;
  /** the view's own items in the right-click menu, after "Visualizar linha" */
  rowMenu?: ReactNode;
};

const ROW_HEIGHT = 28;
/** column widths snap to the construction grid's 14px cell */
const GRID_CELL = 14;
const MIN_COLUMN_WIDTH = 4 * GRID_CELL;
/** fitting stops here so one long JSON cannot push the rest out of view... */
const MAX_FITTED_WIDTH = 26 * GRID_CELL;
/** ...but a column you widen yourself may go further */
const MAX_COLUMN_WIDTH = 100 * GRID_CELL;
/** Spline Sans Mono advances 0.6em: 7.2px at the grid's 12px */
const CHAR_WIDTH = 7.2;
/** px-2 on both sides, the 1px rule, and the header's sort arrow with its gap */
const CELL_CHROME = 16 + 1 + 18;
/** enough rows to see the shape of a column without measuring a whole page */
const FIT_SAMPLE_ROWS = 50;
/** start fetching the next batch when this close to the end */
const LOAD_MORE_THRESHOLD = 50;

/**
 * The visible range plus the selected and edited cells' row or column: the
 * active descendant must exist, and an open inline input must not unmount.
 */
function keepMounted(range: Range, extras: (number | undefined)[]): number[] {
  const indexes = defaultRangeExtractor(range);
  const missing = extras.filter(
    (index): index is number =>
      index !== undefined && index < range.count && !indexes.includes(index)
  );
  return missing.length === 0
    ? indexes
    : [...new Set([...indexes, ...missing])].sort((a, b) => a - b);
}

function clampWidth(width: number, max = MAX_COLUMN_WIDTH): number {
  const snapped = Math.ceil(width / GRID_CELL) * GRID_CELL;
  return Math.min(max, Math.max(MIN_COLUMN_WIDTH, snapped));
}

/**
 * Each column as wide as its header or its longest value among the first rows,
 * snapped to the 14px grid and capped: a short id stays narrow, a long JSON shows
 * what fits and the detail panel holds the rest.
 */
export function fitColumnWidths(columns: ResultColumn[], rows: Cell[][]): number[] {
  const sample = rows.slice(0, FIT_SAMPLE_ROWS);
  return columns.map((column, index) => {
    const header = column.name.length + 1 + column.typeName.length;
    const longest = sample.reduce(
      (max, row) => Math.max(max, row[index] ? formatCell(row[index]).length : 0),
      header
    );
    return clampWidth(longest * CHAR_WIDTH + CELL_CHROME, MAX_FITTED_WIDTH);
  });
}

/** Where a navigation key moves the selection; null = the key is not a grid move. */
/** Ctrl+Shift+N: the cell becomes NULL, from the grid or inside the inline input. */
function isSetNull(event: KeyboardEvent<HTMLElement>): boolean {
  return (event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === "n";
}

function moveSelection(
  key: string,
  ctrlKey: boolean,
  from: SelectedCell,
  rowCount: number,
  columnCount: number,
  pageRows: number
): SelectedCell | null {
  const lastRow = rowCount - 1;
  const lastColumn = columnCount - 1;
  const clampRow = (row: number) => Math.min(lastRow, Math.max(0, row));
  switch (key) {
    case "ArrowUp":
      return { ...from, row: clampRow(from.row - 1) };
    case "ArrowDown":
      return { ...from, row: clampRow(from.row + 1) };
    case "ArrowLeft":
      return { ...from, column: Math.max(0, from.column - 1) };
    case "ArrowRight":
      return { ...from, column: Math.min(lastColumn, from.column + 1) };
    case "PageUp":
      return { ...from, row: clampRow(from.row - pageRows) };
    case "PageDown":
      return { ...from, row: clampRow(from.row + pageRows) };
    case "Home":
      return ctrlKey ? { row: 0, column: 0 } : { ...from, column: 0 };
    case "End":
      return ctrlKey ? { row: lastRow, column: lastColumn } : { ...from, column: lastColumn };
    default:
      return null;
  }
}

export function ResultGrid({
  columns,
  rows,
  hasMore,
  isLoadingMore,
  onLoadMore,
  sort,
  onSortChange,
  sortLockedBy,
  selected,
  onSelect,
  editing,
  readOnlyHint = "Esta célula não pode ser editada",
  label = "Resultado",
  detailOpen = false,
  onToggleDetail,
  link,
  selectedRows = [],
  onSelectRows,
  rowMenu
}: ResultGridProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const picked = pickedRows(selected, selectedRows);
  const pickedSet = new Set(selectedRows);
  /** where Shift+click and Shift+↑↓ extend from: the last row clicked or moved to alone */
  const anchor = useRef<number | null>(null);
  /** the row shown whole in the dialog ("Visualizar linha") */
  const [viewing, setViewing] = useState<number | null>(null);

  /** Selects a cell: alone, adding or removing its row (Ctrl), or every row up to it (Shift). */
  function pick(cell: SelectedCell, mode: "only" | "toggle" | "range" = "only") {
    onSelect(cell);
    if (!onSelectRows) {
      return;
    }
    if (mode === "range") {
      anchor.current ??= selected?.row ?? cell.row;
      onSelectRows(rowRange(anchor.current, cell.row));
      return;
    }
    anchor.current = cell.row;
    if (mode === "toggle") {
      onSelectRows(
        picked.includes(cell.row)
          ? picked.filter(row => row !== cell.row)
          : [...picked, cell.row].sort((a, b) => a - b)
      );
    } else if (selectedRows.length > 0) {
      onSelectRows([]);
    }
  }
  // fitted once per column set: paging or loading more rows keeps the widths you dragged
  const signature = columns.map(column => `${column.name}:${column.typeName}`).join("\u0000");
  const [fitted, setFitted] = useState(() => ({
    signature,
    widths: fitColumnWidths(columns, rows)
  }));
  let widths = fitted.widths;
  if (fitted.signature !== signature) {
    widths = fitColumnWidths(columns, rows);
    setFitted({ signature, widths });
  }
  const resizeFrom = useRef<{ column: number; x: number; width: number } | null>(null);

  function setWidth(column: number, width: number) {
    setFitted(prev => ({
      ...prev,
      widths: prev.widths.map((current, index) => (index === column ? clampWidth(width) : current))
    }));
  }
  const headerRef = useRef<HTMLDivElement>(null);
  const [editor, setEditor] = useState<CellEditor | null>(null);
  /** Escape closes the inline input without the blur that follows committing it */
  const cancelEdit = useRef(false);
  const cellIdPrefix = useId();
  const cellId = (cell: SelectedCell) => `${cellIdPrefix}-${cell.row}-${cell.column}`;

  const [refusal, setRefusal] = useState("");
  /** said aloud only: the value panel opening or closing from the keyboard */
  const [announcement, setAnnouncement] = useState("");
  // the refusal speaks of the cell it was asked of: moving on clears it
  useEffect(() => {
    setRefusal("");
    setAnnouncement("");
  }, [selected?.row, selected?.column]);
  // what the keys do here, read with the grid's name: otherwise only the Legenda says it
  const keysId = `${cellIdPrefix}-keys`;
  const keys = [
    editing ? "Enter ou F2 edita a célula, Ctrl+Shift+N define NULL" : null,
    editing?.revert ? "Ctrl+Z desfaz a alteração da célula" : null,
    onToggleDetail ? "Espaço mostra o valor inteiro" : null,
    link ? "Alt+Enter abre a linha apontada pela chave estrangeira" : null,
    onSortChange || sortLockedBy ? "Alt+O ordena pela coluna da célula" : null,
    "Alt+← → ajusta a largura da coluna"
  ].filter(Boolean);

  function followLink(row: number, column: number) {
    if (link?.label(row, column)) {
      link.follow(row, column);
    } else {
      const reason = "Nada a seguir: a célula não é chave estrangeira, está NULL ou não foi salva";
      setRefusal(prev => (prev === reason ? `${reason} ` : reason));
    }
  }

  function toggleDetail() {
    onToggleDetail?.();
    setAnnouncement(
      detailOpen ? "Painel do valor fechado" : "Painel do valor aberto ao lado da grade"
    );
  }

  function startEditing(row: number, column: number) {
    if (editing?.canEdit(row, column)) {
      setRefusal("");
      const initial = editing.textFor(row, column);
      setEditor({ row, column, value: initial, initial });
    } else {
      // an edit attempt that does nothing must still say why, every time: a repeat
      // changes the text by a space so the live region speaks again
      setRefusal(prev => (prev === readOnlyHint ? `${readOnlyHint}\u00a0` : readOnlyHint));
    }
  }

  /** NULL straight from the keyboard, without opening the value panel. */
  function setNull(row: number, column: number) {
    if (editing?.canEdit(row, column)) {
      editing.onCommit(row, column, null);
    } else {
      startEditing(row, column);
    }
  }

  function commit() {
    if (cancelEdit.current) {
      cancelEdit.current = false;
    } else if (editor && editing && editor.value !== editor.initial) {
      // a json column never stages what the database would refuse: the text stays in the
      // cell, and the refusal says where it stops being JSON
      const problem =
        editor.value !== null && isJsonColumn(columns[editor.column])
          ? jsonProblem(editor.value)
          : null;
      if (problem) {
        setRefusal(
          `JSON inválido na linha ${problem.line}, coluna ${problem.column}: ${problem.message}. Nada foi alterado; Esc desfaz.`
        );
        return;
      }
      // Enter on an untouched cell stages nothing: opening a NULL must not write ''
      editing.onCommit(editor.row, editor.column, editor.value);
    }
    setEditor(null);
  }

  /** Scrolls just enough to show the cell below the sticky header. */
  function reveal({ row, column }: SelectedCell) {
    const element = scrollRef.current;
    if (!element) {
      return;
    }
    const header = headerRef.current?.offsetHeight ?? 0;
    const top = row * ROW_HEIGHT;
    const visibleRows = element.clientHeight - header;
    if (top < element.scrollTop) {
      element.scrollTop = top;
    } else if (top + ROW_HEIGHT > element.scrollTop + visibleRows) {
      element.scrollTop = top + ROW_HEIGHT - visibleRows;
    }
    const left = widths.slice(0, column).reduce((sum, width) => sum + width, 0);
    const columnWidth = widths[column] ?? 0;
    if (left < element.scrollLeft) {
      element.scrollLeft = left;
    } else if (left + columnWidth > element.scrollLeft + element.clientWidth) {
      element.scrollLeft = left + columnWidth - element.clientWidth;
    }
    // zoomed in, the panel around the grid scrolls too (its 10rem floor): bring the cell into
    // the window as well, once it is drawn
    requestAnimationFrame(() =>
      document
        .getElementById(cellId({ row, column }))
        ?.scrollIntoView?.({ block: "nearest", inline: "nearest" })
    );
  }

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    // keys typed into the inline input belong to the input
    if (event.target !== event.currentTarget || rows.length === 0 || columns.length === 0) {
      return;
    }
    if (selected && link && event.altKey && !event.shiftKey && event.key === "Enter") {
      event.preventDefault();
      followLink(selected.row, selected.column);
      return;
    }
    // the headers are the mouse's way to sort, out of the Tab order (one stop for the grid, not
    // one per column): from the keyboard, Alt+O sorts by the selected cell's column
    if (selected && event.altKey && !event.shiftKey && event.key.toLowerCase() === "o") {
      event.preventDefault();
      if (onSortChange) {
        onSortChange(columns[selected.column].name);
      } else if (sortLockedBy) {
        const reason =
          document.getElementById(sortLockedBy)?.textContent ?? "A ordenação está travada";
        setRefusal(prev => (prev === reason ? `${reason} ` : reason));
      }
      return;
    }
    // Alt+Enter belongs to links (and Alt+Shift+Enter to the view around the grid), never to editing
    if (selected && !event.altKey && (event.key === "Enter" || event.key === "F2")) {
      event.preventDefault();
      startEditing(selected.row, selected.column);
      return;
    }
    if (selected && isSetNull(event)) {
      event.preventDefault();
      setNull(selected.row, selected.column);
      return;
    }
    if (selected && editing?.revert && (event.ctrlKey || event.metaKey) && event.key === "z") {
      event.preventDefault();
      editing.revert(selected.row, selected.column);
      return;
    }
    if (selected && event.key === " " && onToggleDetail) {
      event.preventDefault();
      toggleDetail();
      return;
    }
    if (selected && event.key === "Escape") {
      event.preventDefault();
      if (detailOpen && onToggleDetail) {
        toggleDetail();
      } else {
        onSelect(null);
        onSelectRows?.([]);
      }
      return;
    }
    if (onSelectRows && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "a") {
      event.preventDefault();
      onSelectRows(rowRange(0, rows.length - 1));
      if (!selected) {
        onSelect({ row: 0, column: 0 });
      }
      return;
    }
    // Alt+← → narrows or widens the selected column by one grid cell
    if (selected && event.altKey && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
      event.preventDefault();
      const step = event.key === "ArrowLeft" ? -GRID_CELL : GRID_CELL;
      setWidth(selected.column, (widths[selected.column] ?? MIN_COLUMN_WIDTH) + step);
      return;
    }
    // Alt+PageDown/PageUp switch a script's results: the grid leaves them to its parent
    if (event.altKey && (event.key === "PageDown" || event.key === "PageUp")) {
      return;
    }
    const pageRows = Math.max(
      1,
      Math.floor((scrollRef.current?.clientHeight ?? 0) / ROW_HEIGHT) - 1
    );
    const next = selected
      ? moveSelection(
          event.key,
          event.ctrlKey || event.metaKey,
          selected,
          rows.length,
          columns.length,
          pageRows
        )
      : event.key.startsWith("Arrow")
        ? { row: 0, column: 0 }
        : null;
    if (next) {
      event.preventDefault();
      // Shift+↑↓ picks every row from where it started; any other move selects one cell again
      const extend = event.shiftKey && (event.key === "ArrowUp" || event.key === "ArrowDown");
      pick(next, extend ? "range" : "only");
      reveal(next);
    }
  }
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 20,
    rangeExtractor: range => keepMounted(range, [selected?.row, editor?.row]),
    // jsdom (tests) has no layout; real windows measure the element
    initialRect: { width: 1024, height: 600 }
  });
  // wide tables (100+ columns) render only the columns in view, like the rows
  const columnVirtualizer = useVirtualizer({
    horizontal: true,
    count: columns.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: index => widths[index] ?? MIN_COLUMN_WIDTH,
    overscan: 3,
    rangeExtractor: range => keepMounted(range, [selected?.column, editor?.column]),
    initialRect: { width: 1024, height: 600 }
  });
  // the virtualizer caches sizes: a fitted or dragged width must be measured again
  useEffect(() => columnVirtualizer.measure(), [columnVirtualizer, widths]);
  const items = virtualizer.getVirtualItems();
  const visibleColumns = columnVirtualizer.getVirtualItems();
  const firstColumn = visibleColumns[0]?.index ?? 0;
  const lastVisible = items.at(-1)?.index ?? -1;

  useEffect(() => {
    if (
      onLoadMore &&
      hasMore &&
      !isLoadingMore &&
      lastVisible >= rows.length - LOAD_MORE_THRESHOLD
    ) {
      onLoadMore();
    }
  }, [onLoadMore, hasMore, isLoadingMore, lastVisible, rows.length]);

  const width = widths.reduce((sum, columnWidth) => sum + columnWidth, 0);

  return (
    <div className="relative h-full">
      {/* a polite live region, not a status landmark: the results bar owns that role. Shown
          too, over the grid's corner in the "retido" dotted outline, until the selection moves */}
      <p
        aria-live="polite"
        className={
          refusal
            ? "pointer-events-none absolute bottom-2 left-2 z-20 max-w-[calc(100%-1rem)] border border-dotted border-foreground bg-background px-2 py-1 text-xs"
            : "sr-only"
        }
      >
        {refusal}
      </p>
      <p aria-live="polite" className="sr-only">
        {announcement}
      </p>
      <p id={keysId} hidden>
        {keys.join("; ")}.
      </p>
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <div
            ref={scrollRef}
            role="grid"
            aria-label={label}
            aria-describedby={keysId}
            aria-keyshortcuts={[
              editing ? "Enter F2" : null,
              onToggleDetail ? "Space" : null,
              link ? "Alt+Enter" : null,
              "Alt+ArrowLeft Alt+ArrowRight"
            ]
              .filter(Boolean)
              .join(" ")}
            // -1: the total is unknown while more rows can still load
            aria-rowcount={hasMore ? -1 : rows.length + 1}
            aria-colcount={columns.length}
            aria-activedescendant={selected && !editor ? cellId(selected) : undefined}
            tabIndex={0}
            onKeyDown={handleKeyDown}
            className={cn(
              "relative h-full overflow-auto font-mono text-xs outline-none select-none",
              // with a cell selected, its blue outline is where focus is: one mark, not two
              !selected && "focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
            )}
          >
            <div
              ref={headerRef}
              role="row"
              aria-rowindex={1}
              className="sticky top-0 z-10 h-7 border-b border-foreground bg-muted"
              style={{ width }}
            >
              {visibleColumns.map(({ index, start, size }) => {
                const column = columns[index];
                const sortedHere = sort?.column === column.name ? sort.direction : null;
                const label = (
                  <>
                    <span className="truncate font-semibold">{column.name}</span>
                    <span className="truncate text-muted-foreground">{column.typeName}</span>
                    {sortedHere === "asc" && (
                      <ArrowUp className="size-3 shrink-0 text-filter" aria-label="crescente" />
                    )}
                    {sortedHere === "desc" && (
                      <ArrowDown className="size-3 shrink-0 text-filter" aria-label="decrescente" />
                    )}
                  </>
                );
                return (
                  // columns are fixed for a result and names may repeat (SELECT 1, 1)
                  <div
                    key={`${index}:${column.name}`}
                    role="columnheader"
                    aria-colindex={index + 1}
                    aria-sort={
                      sortedHere === "asc"
                        ? "ascending"
                        : sortedHere === "desc"
                          ? "descending"
                          : onSortChange
                            ? "none"
                            : undefined
                    }
                    style={{ width: size, left: start }}
                    // sorting is filtration: magenta rule under the sorted column
                    className={cn(
                      "absolute top-0 h-full border-r",
                      sortedHere && "shadow-[inset_0_-2px_0_var(--filter)]"
                    )}
                  >
                    {onSortChange ? (
                      <button
                        type="button"
                        tabIndex={-1}
                        aria-keyshortcuts="Alt+O"
                        className="flex h-full w-full items-center gap-1.5 px-2 text-left outline-none hover:bg-background focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                        // the cycle is otherwise invisible until tried
                        title="Ordenar: crescente → decrescente → sem ordenação"
                        onClick={() => onSortChange(column.name)}
                      >
                        {label}
                      </button>
                    ) : sortLockedBy ? (
                      // still reachable, so the reason is read where the sort was tried
                      <button
                        type="button"
                        tabIndex={-1}
                        aria-disabled
                        aria-describedby={sortLockedBy}
                        className="flex h-full w-full cursor-not-allowed items-center gap-1.5 px-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                      >
                        {label}
                      </button>
                    ) : (
                      <div className="flex h-full items-center gap-1.5 px-2">{label}</div>
                    )}
                    {/* drag the rule to resize, double click to fit again; the keyboard has Alt+← → */}
                    <span
                      aria-hidden
                      title="Arraste para ajustar a largura; duplo clique reajusta ao conteúdo"
                      // a 5px rule to see, a 24px area to hit (WCAG 2.5.8); double click fits the
                      // column without a drag, Alt+←/→ steps it from the keyboard
                      className="absolute inset-y-0 -right-[3px] z-10 w-[5px] cursor-col-resize touch-none after:absolute after:inset-y-0 after:-inset-x-[10px] hover:bg-foreground active:bg-foreground"
                      onDoubleClick={() =>
                        setWidth(
                          index,
                          fitColumnWidths(
                            [column],
                            rows.map(row => [row[index]])
                          )[0]
                        )
                      }
                      onPointerDown={event => {
                        event.preventDefault();
                        event.currentTarget.setPointerCapture(event.pointerId);
                        resizeFrom.current = { column: index, x: event.clientX, width: size };
                      }}
                      onPointerMove={event => {
                        const from = resizeFrom.current;
                        if (from) {
                          setWidth(from.column, from.width + event.clientX - from.x);
                        }
                      }}
                      // a drag ends however the pointer goes: released, cancelled or captured away
                      onPointerUp={() => {
                        resizeFrom.current = null;
                      }}
                      onPointerCancel={() => {
                        resizeFrom.current = null;
                      }}
                      onLostPointerCapture={() => {
                        resizeFrom.current = null;
                      }}
                    />
                  </div>
                );
              })}
            </div>

            {rows.length === 0 ? (
              <p className="p-3 font-sans text-sm text-muted-foreground">Nenhuma linha.</p>
            ) : (
              <div className="relative" style={{ height: virtualizer.getTotalSize(), width }}>
                {items.map(item => {
                  const status = editing?.rowStatus(item.index) ?? null;
                  return (
                    // result rows are append-only and immutable: their position is their identity
                    <div
                      key={item.key}
                      role="row"
                      aria-rowindex={item.index + 2}
                      data-status={status ?? undefined}
                      aria-selected={onSelectRows ? pickedSet.has(item.index) : undefined}
                      className={cn(
                        "absolute top-0 left-0 border-b",
                        pickedSet.has(item.index) && "bg-select/10",
                        // the hatch alone is under 3:1: a solid rule carries the "new" state
                        status === "new" &&
                          "hatch-band bg-success/10 shadow-[inset_0_-2px_0_var(--success)]",
                        status === "deleted" &&
                          "cross-hatch-band text-muted-foreground line-through decoration-foreground/70 decoration-[1.5px]"
                      )}
                      style={{
                        height: ROW_HEIGHT,
                        width,
                        transform: `translateY(${item.start}px)`
                      }}
                    >
                      {visibleColumns.map(({ index: columnIndex, start, size }) => {
                        const cell = rows[item.index][columnIndex];
                        const isSelected =
                          selected?.row === item.index && selected.column === columnIndex;
                        const isEditing =
                          editor?.row === item.index && editor.column === columnIndex;
                        const isEdited = editing?.isEdited(item.index, columnIndex) ?? false;
                        const original = isEdited
                          ? (editing?.originalFor?.(item.index, columnIndex) ?? null)
                          : null;
                        const isDeveloping =
                          editing?.isDeveloping?.(item.index, columnIndex) ?? false;
                        const linkLabel = link?.label(item.index, columnIndex) ?? null;
                        return (
                          <div
                            key={`${columnIndex}:${columns[columnIndex]?.name}`}
                            id={cellId({ row: item.index, column: columnIndex })}
                            role="gridcell"
                            aria-colindex={columnIndex + 1}
                            aria-selected={isSelected}
                            data-edited={isEdited || undefined}
                            title={original ? `Antes: ${gridText(original)}` : undefined}
                            onClick={event =>
                              pick(
                                { row: item.index, column: columnIndex },
                                event.shiftKey
                                  ? "range"
                                  : event.ctrlKey || event.metaKey
                                    ? "toggle"
                                    : "only"
                              )
                            }
                            // a right click acts on the rows already picked, or on this one alone
                            onContextMenu={() => {
                              const cell = { row: item.index, column: columnIndex };
                              if (picked.includes(item.index)) {
                                onSelect(cell);
                              } else {
                                pick(cell);
                              }
                            }}
                            onDoubleClick={() => startEditing(item.index, columnIndex)}
                            style={{ width: size, left: start }}
                            className={cn(
                              "absolute top-0 h-full cursor-default truncate border-r px-2 leading-7",
                              linkLabel && "pr-7",
                              isNumeric(cell) && "text-right",
                              cell.t === "null" && "text-muted-foreground italic",
                              cell.t === "unknown" && "text-muted-foreground",
                              isEdited && "hatch-band shadow-[inset_0_-2px_0_var(--foreground)]",
                              isDeveloping && "developed",
                              isSelected &&
                                "bg-select/10 outline-2 -outline-offset-2 outline-select"
                            )}
                          >
                            {isEditing ? (
                              <CellInput
                                options={editing?.optionsFor?.(columnIndex) ?? []}
                                aria-label={`Editar ${columns[columnIndex]?.name}`}
                                value={editor.value}
                                onChange={value => setEditor({ ...editor, value })}
                                onBlur={commit}
                                onKeyDown={event => {
                                  // handing focus back to the grid blurs the input, which commits
                                  if (event.key === "Enter") {
                                    event.preventDefault();
                                    scrollRef.current?.focus();
                                  } else if (isSetNull(event)) {
                                    event.preventDefault();
                                    setEditor({ ...editor, value: null });
                                  } else if (event.key === "Escape") {
                                    event.preventDefault();
                                    cancelEdit.current = true;
                                    scrollRef.current?.focus();
                                  }
                                }}
                              />
                            ) : (
                              <>
                                {gridText(cell)}
                                {linkLabel && (
                                  // the grid keeps focus (active descendant): the mouse's copy of Alt+Enter
                                  <button
                                    type="button"
                                    tabIndex={-1}
                                    aria-label={linkLabel}
                                    title={`${linkLabel} (Alt+Enter)`}
                                    className="absolute inset-y-0 right-0 flex w-6 items-center justify-center bg-background/80 text-muted-foreground hover:text-select"
                                    onClick={event => {
                                      event.stopPropagation();
                                      onSelect({ row: item.index, column: columnIndex });
                                      link?.follow(item.index, columnIndex);
                                    }}
                                  >
                                    <ArrowUpRight aria-hidden className="size-3.5" />
                                  </button>
                                )}
                                {/* the row's state is read once, on its first cell in view */}
                                {columnIndex === firstColumn && status === "new" && (
                                  <span className="sr-only"> (linha nova, não salva)</span>
                                )}
                                {columnIndex === firstColumn && status === "deleted" && (
                                  <span className="sr-only"> (linha marcada para exclusão)</span>
                                )}
                                {isEdited && (
                                  <span className="sr-only">
                                    {original
                                      ? ` (alteração pendente, era ${gridText(original)})`
                                      : " (alteração pendente)"}
                                  </span>
                                )}
                              </>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  );
                })}
              </div>
            )}

            {isLoadingMore && (
              <p className="p-2 font-sans text-muted-foreground">Carregando mais linhas…</p>
            )}
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent>
          <ContextMenuItem
            disabled={!selected || !rows[selected.row]}
            onSelect={() => selected && setViewing(selected.row)}
          >
            <Eye aria-hidden /> Visualizar linha
          </ContextMenuItem>
          {rowMenu}
        </ContextMenuContent>
      </ContextMenu>
      <RowDialog
        columns={columns}
        row={viewing !== null && rows[viewing] ? { index: viewing, cells: rows[viewing] } : null}
        onClose={() => setViewing(null)}
        onCloseAutoFocus={event => {
          event.preventDefault();
          scrollRef.current?.focus();
        }}
      />
    </div>
  );
}

type CellInputProps = {
  options: string[];
  "aria-label": string;
  value: string | null;
  onChange: (value: string) => void;
  onBlur: () => void;
  onKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
};

/** Free text, or the column's values to pick from when it has a fixed set. */
function CellInput({ options, value, onChange, ...rest }: CellInputProps) {
  const className = "h-full w-full bg-background font-mono outline-none";
  if (options.length > 0) {
    return (
      <select
        autoFocus
        className={cn(className, value === null && "text-muted-foreground italic")}
        value={value ?? ""}
        onChange={event => onChange(event.target.value)}
        {...rest}
      >
        {/* NULL is shown, not offered: Ctrl+Shift+N sets it */}
        {value === null && (
          <option value="" disabled>
            NULL
          </option>
        )}
        {options.map(option => (
          <option key={option} value={option}>
            {option}
          </option>
        ))}
      </select>
    );
  }
  return (
    <input
      autoFocus
      className={cn(className, "placeholder:text-muted-foreground placeholder:italic")}
      value={value ?? ""}
      placeholder={value === null ? "NULL" : undefined}
      onChange={event => onChange(event.target.value)}
      {...rest}
    />
  );
}
