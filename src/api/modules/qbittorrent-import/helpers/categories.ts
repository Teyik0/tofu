import { resolve } from "node:path";

import type { Destination } from "../../destinations/model";
import { foldedPath } from "../../torrents/helpers/storage-paths";
import type { ImportPreviewCategory } from "../model";

const longestName = 80;

export interface CategorizedFolder {
  category: string | null;
  savePath: string;
}

export function importedCategories(
  torrents: CategorizedFolder[],
  destinations: Pick<Destination, "downloadPath" | "id" | "name">[],
) {
  const wanted = Map.groupBy(
    torrents.filter(({ category }) => category !== null),
    ({ category }) => category ?? "",
  );
  const known: ImportPreviewCategory[] = destinations.map(({ downloadPath, id, name }) => ({
    destinationId: id,
    folder: downloadPath,
    name,
    names: [],
  }));
  const categories = new Map<string, ImportPreviewCategory>();
  for (const [category, members] of wanted) {
    const [[folder] = [""]] = [...Map.groupBy(members, ({ savePath }) => savePath)].sort(
      ([, first], [, second]) => second.length - first.length,
    );
    const name = category.slice(0, longestName);
    const existing =
      known.find((other) => other.name.toLowerCase() === name.toLowerCase()) ??
      known.find((other) => foldedPath(resolve(other.folder)) === foldedPath(resolve(folder)));
    const target = existing ?? { destinationId: null, folder, name, names: [] };
    if (!existing) {
      known.push(target);
    }
    target.names.push(category);
    categories.set(category, target);
  }
  return categories;
}
