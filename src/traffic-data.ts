import type { Instance, TrafficSnapshot } from "../shared/types";
import { key, target, useData } from "./lib";

export type TrafficData = TrafficSnapshot;

const instanceSource = (instance: Instance | undefined) =>
  instance?.publicNetwork === "eip"
    ? "eip:" + instance.eipAllocationId
    : instance?.publicNetwork || "pending";

// The list and detail view read the same range and subscribe to the same result.
// A changed public-network binding or calendar month must not reuse old totals.
export function useTraffic(
  subject: Instance | "all" | undefined,
  days: string,
  revision = 0,
  allInstances: Instance[] = [],
) {
  const today = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
  const period = days === "month" ? today.slice(0, 7) : today;
  const isAll = subject === "all";
  const single = isAll ? undefined : subject;
  const t = single ? target(single) : undefined;
  const path = isAll
    ? allInstances.length
      ? "/traffic?" + new URLSearchParams({ scope: "all", days })
      : null
    : t
      ? "/traffic?" + new URLSearchParams({ ...t, days })
      : null;
  const rev = isAll
    ? JSON.stringify([revision, ...allInstances.map((i) => [key(i), i.trafficAt])])
    : JSON.stringify([revision, single?.trafficAt]);
  const scope = isAll
    ? JSON.stringify([
        "all",
        allInstances.map((i) => [key(i), instanceSource(i)]),
        period,
      ])
    : JSON.stringify([instanceSource(single), period]);
  const initialData =
    !isAll && days === "month" ? single?.traffic : undefined;
  return useData<TrafficData>(path, rev, true, scope, initialData);
}
