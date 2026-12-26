import { beforeEach, expect, it, vi } from "vitest";
import { clearPhotos, prunePhotos, readPhoto, removePhotos, savePhoto } from "@/utils/photoDb";

const HOUR = 60 * 60 * 1000;
const photo = (s: string) => new Blob([s], { type: "image/png" });
const stored = async (...ids: string[]) =>
  (await Promise.all(ids.map(async (id) => ((await readPhoto(id)) ? id : "")))).join("");

beforeEach(() => clearPhotos());

it("stores a photo with its type and removes it", async () => {
  await savePhoto("a", photo("data"));
  const back = await readPhoto("a");
  expect(back!.type).toBe("image/png");
  expect(await back!.text()).toBe("data");
  await removePhotos(["a", "unknown"]);
  expect(await readPhoto("a")).toBeNull();
});

it("reports a photo that could not be stored", async () => {
  const put = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(() => {
    throw new DOMException("full", "QuotaExceededError");
  });
  await expect(savePhoto("a", photo("x"))).rejects.toMatchObject({ code: "image_storage_failed" });
  put.mockRestore();
  expect(await readPhoto("a")).toBeNull();
});

it("removes old photos no op needs", async () => {
  const now = Date.now();
  await savePhoto("a", photo("queued"), now - 48 * HOUR);
  await savePhoto("b", photo("unused"), now - 48 * HOUR);
  await savePhoto("c", photo("just stored by another tab"), now - HOUR);
  await prunePhotos(new Set(["a"]), now);
  expect(await stored("a", "b", "c")).toBe("ac");
});
