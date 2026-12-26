import { crc32, deflateSync } from "node:zlib";
import { expect, type Page } from "@playwright/test";

/** A one-coloured PNG, so no picture files are needed. */
export function png(width = 80, height = 60, [r, g, b] = [200, 80, 80]): Buffer {
  const chunk = (name: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(name, "latin1"), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8); // 8 bit RGB
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, Buffer.from([r!, g!, b!]))]);
  const pixels = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from("\x89PNG\r\n\x1a\n", "latin1"),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(pixels)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Put `count` images on a card over the API. Their widths are 80, 81, ... */
export async function addImages(page: Page, cardId: string, count: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < count; i++) {
    const res = await page.request.post(`/api/checklist/${cardId}/image`, {
      data: png(80 + i, 60),
      headers: { "Content-Type": "image/png" },
    });
    expect(res.ok(), await res.text()).toBeTruthy();
    ids.push((await res.json()).id);
  }
  return ids;
}

/** The images of a card on the server, in order. */
export async function serverImages(page: Page, cardId: string): Promise<Array<{ id: string; width: number }>> {
  return (await (await page.request.get(`/api/checklist/${cardId}`)).json()).images;
}

/** How many `<img>` inside have a picture, not only an address. */
export const loadedImages = (page: Page, selector: string) =>
  page
    .locator(`${selector} img`)
    .evaluateAll((imgs) => imgs.filter((img) => (img as HTMLImageElement).naturalWidth > 0).length);
