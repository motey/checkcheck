// The stored board is shared by all tabs (utils/snapshotDb, real idb over fake-indexeddb):
// a tab that is behind must not replace what a newer one has stored.
import { beforeEach, describe, expect, it } from "vitest";
import { dropSnapshot, readSnapshots, writeCursor, writeSnapshots } from "@/utils/snapshotDb";

const board = (...ids: string[]) => ({ checkList: { ids } });

describe("stored board and cursor", () => {
  beforeEach(async () => {
    await dropSnapshot();
    await writeCursor(100, board("a", "b"));
  });
  const stored = async () => {
    const { snapshots, cursor } = await readSnapshots(["checkList"]);
    return [cursor, (snapshots.checkList as any)?.ids];
  };

  it("ignores a tab that is behind, with and without a cursor", async () => {
    await writeCursor(99, board("a"));
    await writeSnapshots(board("a"), 99);
    expect(await stored()).toEqual([100, ["a", "b"]]);
  });

  it("takes writes of a tab that is as far or further", async () => {
    await writeSnapshots(board("b"), 100);
    expect(await stored()).toEqual([100, ["b"]]);
    await writeCursor(101, board("c"));
    expect(await stored()).toEqual([101, ["c"]]);
  });

  it("always writes what is not part of the board", async () => {
    await writeSnapshots({ user: { me: "x" } });
    expect((await readSnapshots(["user"])).snapshots.user).toEqual({ me: "x" });
  });

  it("starts again after a drop, also with a lower cursor", async () => {
    await dropSnapshot();
    expect(await stored()).toEqual([0, undefined]);
    await writeCursor(5, board("z"));
    expect(await stored()).toEqual([5, ["z"]]);
  });
});
