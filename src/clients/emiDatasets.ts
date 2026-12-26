import { getElementsByTagName, getText } from "domutils";
import { parseDocument } from "htmlparser2";

const emiDatasetsUrl =
  "https://emidatasets.blob.core.windows.net/publicdata?restype=container&comp=list";

// where each blob's file is downloaded from, by its name
export const EMI_DATASETS_FILES_URL = "https://emidatasets.blob.core.windows.net/publicdata/";

export type EmiBlob = {
  name: string;
  url: string;
  lastModified: number; // epoch ms
  size: number; // bytes
};

/**
 * Lists every blob in EMI's public datasets under the given prefix. Azure returns at most 5000 blobs per
 * request, so this follows NextMarker until the listing is complete
 */
export async function listEmiDatasetBlobs(prefix: string): Promise<EmiBlob[]> {
  const blobs: EmiBlob[] = [];
  let marker = "";

  do {
    const url =
      `${emiDatasetsUrl}&prefix=${encodeURIComponent(prefix)}` +
      (marker ? `&marker=${encodeURIComponent(marker)}` : "");
    const response = await fetch(url);
    if (!response.ok) {
      throw new Error(`Failed to list EMI datasets under ${prefix}: ${response.status}`);
    }

    const xmlDoc = parseDocument(await response.text(), { xmlMode: true, decodeEntities: true });

    for (const blob of getElementsByTagName("Blob", xmlDoc)) {
      const textOf = (tag: string) => {
        const element = getElementsByTagName(tag, blob)[0];
        if (!element) {
          throw new Error(`An EMI dataset under ${prefix} has no ${tag}`);
        }
        return getText(element);
      };
      blobs.push({
        name: textOf("Name"),
        url: textOf("Url"),
        lastModified: Date.parse(textOf("Last-Modified")),
        size: +textOf("Content-Length"),
      });
    }

    const nextMarker = getElementsByTagName("NextMarker", xmlDoc)[0];
    marker = nextMarker ? getText(nextMarker) : "";
  } while (marker);

  return blobs;
}
