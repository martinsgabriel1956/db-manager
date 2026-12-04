import type { Cell, ResultColumn } from "@/bindings";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { detailText } from "@/features/results/format";
import { cn } from "@/lib/utils";

type RowDialogProps = {
  columns: ResultColumn[];
  /** null keeps the dialog closed */
  row: { index: number; cells: Cell[] } | null;
  onClose: () => void;
  /** where focus goes back to: the menu item that opened it is gone */
  onCloseAutoFocus?: (event: Event) => void;
};

/** One row read as a record: every column, its type and its whole value, JSON indented. */
export function RowDialog({ columns, row, onClose, onCloseAutoFocus }: RowDialogProps) {
  return (
    <Dialog open={row !== null} onOpenChange={next => !next && onClose()}>
      <DialogContent
        className="flex max-h-[85vh] flex-col sm:max-w-2xl"
        onCloseAutoFocus={onCloseAutoFocus}
      >
        <DialogTitle>Linha {row ? row.index + 1 : ""}</DialogTitle>
        <DialogDescription>
          {columns.length === 1 ? "1 coluna" : `${columns.length} colunas`}, valores como estão na
          grade.
        </DialogDescription>
        {/* focusable so a long record scrolls from the keyboard */}
        <dl
          tabIndex={0}
          className="-mx-1 min-h-0 flex-1 overflow-y-auto px-1 outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {row &&
            columns.map((column, index) => {
              const cell = row.cells[index];
              return (
                <div
                  // names may repeat (SELECT 1, 1): the position is the identity
                  key={index}
                  className="grid grid-cols-[minmax(0,12rem)_minmax(0,1fr)] gap-3 border-b py-1.5 last:border-b-0"
                >
                  <dt className="min-w-0">
                    <span className="block truncate text-sm font-semibold">{column.name}</span>
                    <span className="block truncate font-mono text-xs text-muted-foreground">
                      {column.typeName}
                    </span>
                  </dt>
                  <dd
                    className={cn(
                      "max-h-64 overflow-auto font-mono text-xs break-all whitespace-pre-wrap",
                      cell?.t === "null" && "text-muted-foreground italic"
                    )}
                  >
                    {cell ? detailText(cell) : ""}
                  </dd>
                </div>
              );
            })}
        </dl>
      </DialogContent>
    </Dialog>
  );
}
