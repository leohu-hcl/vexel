import type { ChangeType, DiffItem, ReviewStatus } from "../types";

export interface DiffFilterCriteria {
  searchQuery: string;
  filterChangeType: "all" | ChangeType;
  filterReviewStatus: "all" | ReviewStatus;
  onlyDimChanged: boolean;
  onlyLint: boolean;
  onlyMetadataOnly: boolean;
}

/**
 * Shared pure filter function used by both ChangeListPane rendering
 * and global keyboard navigation (J/K/Arrows + auto-advance) so keyboard
 * stepping always matches visible items.
 */
export function filterDiffItems(items: DiffItem[], criteria: DiffFilterCriteria): DiffItem[] {
  const q = criteria.searchQuery.trim().toLowerCase();
  return items.filter((item) => {
    if (criteria.filterChangeType !== "all" && item.change_type !== criteria.filterChangeType) {
      return false;
    }
    if (
      criteria.filterReviewStatus !== "all" &&
      item.review_status !== criteria.filterReviewStatus
    ) {
      return false;
    }
    if (criteria.onlyDimChanged && !item.dimension_changed) return false;
    if (criteria.onlyLint && item.lint_warnings.length === 0) return false;
    if (criteria.onlyMetadataOnly && item.new_storage_state !== "metadata_only") return false;
    if (q) {
      const hay = `${item.rel_path} ${item.old_path ?? ""} ${item.human_note} ${item.consumer_note}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}
