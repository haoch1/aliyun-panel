import {
  Children,
  isValidElement,
  useSyncExternalStore,
  type ComponentProps,
  type ReactElement,
  type ReactNode,
  type MouseEventHandler,
} from "react";
import {
  Card,
  CardHeader,
  CardTitle,
  CardDescription,
  CardAction,
  CardContent,
  CardFooter,
} from "./ShadcnCard";
import { InventorySkeleton, LoadingRegion } from "./Skeleton";

const query = "(max-width: 900px)";
const subscribe = (notify: () => void) => {
  const media = matchMedia(query);
  media.addEventListener("change", notify);
  return () => media.removeEventListener("change", notify);
};

type Cell = ReactElement<{
  children?: ReactNode;
  "data-column"?: string;
  "data-label"?: string;
}>;
type Row = ReactElement<{
  children?: ReactNode;
  className?: string;
  "data-selected"?: boolean;
  onContextMenu?: MouseEventHandler<HTMLTableRowElement>;
}>;

const specialColumns = new Set([
  "select",
  "instance",
  "status",
  "traffic",
  "actions",
  "实例",
  "状态",
  "本月流量",
  "操作",
]);

// Network identifiers get their own line; compact metadata follows in two columns.
const fieldOrder: Record<string, number> = {
  ip: 0,
  "公网 IP": 0,
  network: 1,
  网络: 1,
  plan: 2,
  "规格 / 价格": 2,
  account: 3,
  "账户 / 区域": 3,
  keepalive: 4,
  保活: 4,
  billing: 5,
  本月费用: 5,
  "traffic-protection": 6,
  流量保护: 6,
  schedule: 7,
  定时关机: 7,
};

function fieldRank(cell: Cell): number {
  const col = cell.props["data-column"];
  if (col && col in fieldOrder) return fieldOrder[col];
  const label = cell.props["data-label"];
  if (label && label in fieldOrder) return fieldOrder[label];
  return 99;
}

/** Keep one set of data, selections and actions for the desktop table and mobile Card view. */
export function InventoryTable({
  children,
  ...props
}: ComponentProps<"table">) {
  const mobile = useSyncExternalStore(
    subscribe,
    () => matchMedia(query).matches,
    () => false,
  );
  if (!mobile) return <table {...props}>{children}</table>;
  const body = Children.toArray(children).find(
    (node) => isValidElement(node) && node.type === "tbody",
  ) as ReactElement<{ children?: ReactNode }> | undefined;
  const rows = Children.toArray(body?.props.children);
  return (
    <div
      className="inventory-cards"
      role="list"
      aria-label={props["aria-label"]}
    >
      {rows.map((node, index) => {
        if (!isValidElement(node) || node.type !== "tr")
          return (
            <Card key={index} size="sm">
              <CardContent>
                <LoadingRegion label="正在加载实例">
                  <InventorySkeleton />
                </LoadingRegion>
              </CardContent>
            </Card>
          );
        const row = node as Row;
        const byColumn = new Map<string, Cell>();
        const fields: Cell[] = [];
        let firstCell: Cell | undefined;
        for (const child of Children.toArray(row.props.children)) {
          if (!isValidElement(child) || child.type !== "td") continue;
          const cell = child as Cell;
          if (!firstCell) firstCell = cell;
          const col = cell.props["data-column"];
          const label = cell.props["data-label"];
          if (col) byColumn.set(col, cell);
          if (label) byColumn.set(label, cell);
          const id = col || label;
          if (label && id && !specialColumns.has(id)) {
            fields.push(cell);
          }
        }
        const selectCell = byColumn.get("select") ?? firstCell;
        const instanceCell = byColumn.get("instance") ?? byColumn.get("实例");
        const statusCell = byColumn.get("status") ?? byColumn.get("状态");
        const trafficCell = byColumn.get("traffic") ?? byColumn.get("本月流量");
        const actionsCell = byColumn.get("actions") ?? byColumn.get("操作");
        const title = Children.toArray(instanceCell?.props.children);
        const selected =
          row.props["data-selected"] ||
          row.props.className?.split(" ").includes("selected");
        fields.sort((a, b) => fieldRank(a) - fieldRank(b));
        return (
          <Card
            key={row.key || index}
            size="sm"
            role="listitem"
            data-selected={selected || undefined}
            onContextMenu={
              row.props
                .onContextMenu as unknown as MouseEventHandler<HTMLDivElement>
            }
          >
            <CardHeader>
              <CardTitle>{title[0]}</CardTitle>
              {title.length > 1 && (
                <CardDescription>{title.slice(1)}</CardDescription>
              )}
              <CardAction>
                <div className="inventory-card-actions">
                  {statusCell?.props.children}
                  {selectCell?.props.children}
                </div>
              </CardAction>
            </CardHeader>
            <CardContent>
              <div className="inventory-card-traffic">
                {trafficCell?.props.children}
              </div>
              <dl className="inventory-card-fields">
                {fields.map((item) => (
                  <div
                    key={item.props["data-column"] || item.props["data-label"]}
                    data-column={item.props["data-column"]}
                    data-field={item.props["data-label"]}
                  >
                    <dt>{item.props["data-label"]}</dt>
                    <dd>{item.props.children}</dd>
                  </div>
                ))}
              </dl>
            </CardContent>
            <CardFooter className="justify-end">
              {actionsCell?.props.children}
            </CardFooter>
          </Card>
        );
      })}
    </div>
  );
}
