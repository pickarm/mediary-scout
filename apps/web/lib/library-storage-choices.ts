import type { SafeLibraryStorage } from "../components/library-scan-client";
import { getStorageBrand, isRegisteredStorageProvider } from "@media-track/workflow";
import { resolveDefaultLibraryDirectories } from "./library-default-directories";

export interface ConnectedStorageChoiceRow {
  id: string;
  provider: string;
  label: string | null;
  status: "active" | "frozen";
  moviesCid?: string | null;
  tvCid?: string | null;
}

export function libraryStorageChoices(
  rows: readonly ConnectedStorageChoiceRow[],
): SafeLibraryStorage[] {
  return rows
    .filter(
      (
        row,
      ): row is ConnectedStorageChoiceRow & {
        provider: ReturnType<typeof getStorageBrand>["provider"];
      } => isRegisteredStorageProvider(row.provider),
    )
    .map((row) => {
      const brand = getStorageBrand(row.provider);
      const customLabel = row.label?.trim();
      const defaults = resolveDefaultLibraryDirectories({
        provider: row.provider,
        moviesCid: row.moviesCid ?? null,
        tvCid: row.tvCid ?? null,
      });
      return {
        id: row.id,
        provider: row.provider,
        label: customLabel ? `${brand.label}（${customLabel}）` : brand.label,
        status: row.status,
        rootDirectoryId: brand.provisionRootId,
        defaultMovieDirectory: defaults.movie,
        defaultTvDirectory: defaults.tv,
      };
    });
}
