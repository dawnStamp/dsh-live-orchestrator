import type { ModelCatalog, ModelEntry, ModelGroup, ReasoningEffortOption } from "./types.ts";

export function effortOptionsOf(entry: ModelEntry | undefined): ReasoningEffortOption[];
export function badgeTextOf(badge: ModelEntry["badge"], localeOverride?: string): string | undefined;
export function findModel(
  groupId: string | null,
  modelId: string | null,
  catalog: ModelCatalog | null,
): ModelEntry | undefined;
export function effortLabel(entry: ModelEntry | undefined, effortId: string | null): string | null;
export function filterModelGroups(groups: ModelGroup[], query: string): ModelGroup[];
