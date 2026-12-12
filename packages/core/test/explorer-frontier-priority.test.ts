import { describe, expect, it } from "vitest";
import type { RemoteKey } from "@tvdoctor/protocol";
import {
  enqueueFrontier, frontierHasIdentity, takeFrontier, takePreferredFrontier,
  type QueueEntry,
} from "../src/explorer-frontier.js";

const rank = new Map<RemoteKey, number>([["UP", 0], ["RIGHT", 1], ["DOWN", 2], ["LEFT", 3]]);
type Key = "UP" | "RIGHT" | "DOWN" | "LEFT";

function entry(id: number, priority: number, path: Key[], insertionOrder = id): QueueEntry {
  return {
    state: { identity: `state-${id}`, frontierPriority: priority },
    sequence: path,
    checkpoints: [],
    insertionOrder,
  } as unknown as QueueEntry;
}

function referenceCompare(left: QueueEntry, right: QueueEntry): number {
  const priority = left.state.frontierPriority - right.state.frontierPriority;
  if (priority !== 0) return priority;
  const depth = left.sequence.length - right.sequence.length;
  if (depth !== 0) return depth;
  for (let i = 0; i < left.sequence.length; i += 1) {
    const difference = (rank.get(left.sequence[i] as Key) ?? Number.MAX_SAFE_INTEGER)
      - (rank.get(right.sequence[i] as Key) ?? Number.MAX_SAFE_INTEGER);
    if (difference !== 0) return difference;
  }
  return left.insertionOrder - right.insertionOrder;
}

describe("priority frontier selection", () => {
  it("respects priority, depth, full key order and insertion order", () => {
    const frontier = [
      entry(1, 1, ["UP"]),
      entry(2, 0, ["UP", "UP"]),
      entry(3, 0, ["UP"]),
      entry(4, 0, ["RIGHT"]),
      entry(5, 0, ["UP"], 0),
      entry(6, 0, ["UP", "RIGHT"]),
    ];
    const expected = [...frontier].sort(referenceCompare).map((item) => item.state.identity);
    const observed = [];
    while (frontier.length > 0) observed.push(takeFrontier(frontier, "priority", rank)?.state.identity);
    expect(observed).toEqual(expected);
  });

  it("keeps deterministic ordering over wide and deep mixed frontiers", () => {
    const frontier = Array.from({ length: 1024 }, (_, index) => entry(
      index,
      index % 5,
      Array.from({ length: index % 13 }, (_, step) => (["UP", "RIGHT", "DOWN", "LEFT"] as Key[])[(index + step) % 4] as Key),
    ));
    const expected = [...frontier].sort(referenceCompare).map((item) => item.state.identity);
    const observed = [];
    while (frontier.length > 0) observed.push(takeFrontier(frontier, "priority", rank)?.state.identity);
    expect(observed).toEqual(expected);
  });

  it("still allows preferred exact states and unchanged FIFO mode", () => {
    const frontier = [entry(1, 1, ["DOWN"]), entry(2, 0, ["UP"]), entry(3, 0, ["LEFT"])];
    expect(takePreferredFrontier(frontier, "priority", rank, "state-3")?.state.identity).toBe("state-3");
    expect(takeFrontier(frontier, "breadth-first", rank)?.state.identity).toBe("state-1");
    expect(takeFrontier(frontier, "breadth-first", rank)?.state.identity).toBe("state-2");
  });

  it("maintains the exact same order when insertion is performed by binary search", () => {
    const entries = Array.from({ length: 1300 }, (_, index) => entry(
      index, index % 7,
      Array.from({ length: (index * 13) % 37 }, (_, step) => (["UP", "RIGHT", "DOWN", "LEFT"] as Key[])[(index + step * 3) % 4] as Key),
    ));
    const expected = [...entries].sort(referenceCompare).map((item) => item.state.identity);
    const frontier: QueueEntry[] = [];
    for (const item of entries) enqueueFrontier(frontier, item, rank);
    // Preferred live branches may remove an entry from the middle of the list.
    const chosen = takePreferredFrontier(frontier, "priority", rank, "state-600", true);
    expect(chosen?.state.identity).toBe("state-600");
    expect(frontier.map((item) => item.state.identity)).toEqual(expected.filter((id) => id !== "state-600"));
    const observed = [];
    while (frontier.length > 0) {
      observed.push(takePreferredFrontier(frontier, "priority", rank, null, true)?.state.identity);
    }
    expect(observed).toEqual(expected.filter((id) => id !== "state-600"));
  });

  it("keeps the live-state membership index correct across duplicate entries and queue mutations", () => {
    const first = entry(1, 0, ["UP"]);
    const duplicate = { ...entry(2, 1, ["RIGHT"]), state: { ...entry(2, 1, ["RIGHT"]).state, identity: "state-1" } };
    const frontier = [first, duplicate];
    expect(frontierHasIdentity(frontier, "state-1")).toBe(true);
    expect(takePreferredFrontier(frontier, "priority", rank, "state-1")?.insertionOrder).toBe(1);
    expect(frontierHasIdentity(frontier, "state-1")).toBe(true);
    expect(takeFrontier(frontier, "priority", rank)?.insertionOrder).toBe(2);
    expect(frontierHasIdentity(frontier, "state-1")).toBe(false);
    enqueueFrontier(frontier, entry(3, 0, ["DOWN"]), rank);
    expect(frontierHasIdentity(frontier, "state-3")).toBe(true);
    expect(takePreferredFrontier(frontier, "priority", rank, "state-3", true)?.state.identity).toBe("state-3");
    expect(frontierHasIdentity(frontier, "state-3")).toBe(false);
  });

  it("updates the membership index for breadth-first FIFO pushes and removals", () => {
    const frontier = [entry(1, 0, ["UP"])];
    expect(frontierHasIdentity(frontier, "state-1")).toBe(true);
    enqueueFrontier(frontier, entry(2, 0, ["RIGHT"]));
    expect(frontierHasIdentity(frontier, "state-2")).toBe(true);
    expect(takeFrontier(frontier, "breadth-first", rank)?.state.identity).toBe("state-1");
    expect(frontierHasIdentity(frontier, "state-1")).toBe(false);
    expect(frontierHasIdentity(frontier, "state-2")).toBe(true);
    expect(takeFrontier(frontier, "breadth-first", rank)?.state.identity).toBe("state-2");
    expect(frontierHasIdentity(frontier, "state-2")).toBe(false);
  });
});
