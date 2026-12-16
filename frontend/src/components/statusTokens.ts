import type { ChangeType, ReviewStatus } from "../types";

export interface StatusStyleToken {
  label: string;
  shortLabel: string;
  badgeClass: string;
  dotClass: string;
  activeBtnClass: string;
  inactiveBtnHoverClass: string;
  iconColorClass: string;
  barClass: string;
}

/**
 * Single source of truth for review status semantics across all views
 * (Diff, Asset Browser, Inspector, Sidebar, Context Menus, Reports):
 * - pending:  neutral slate/zinc
 * - approved: sky blue (ready for downstream Unity Agent)
 * - synced:   emerald green (delivered & synced to Unity)
 * - ignored:  muted zinc
 */
export const REVIEW_STATUS_TOKENS: Record<ReviewStatus, StatusStyleToken> = {
  pending: {
    label: "待审核",
    shortLabel: "待审",
    badgeClass: "bg-zinc-500/15 text-zinc-300 border-zinc-500/35",
    dotClass: "bg-zinc-400",
    activeBtnClass: "bg-zinc-600 border-zinc-500 text-white",
    inactiveBtnHoverClass: "hover:text-zinc-100",
    iconColorClass: "text-zinc-400",
    barClass: "bg-zinc-500",
  },
  approved: {
    label: "已放行",
    shortLabel: "已放行",
    badgeClass: "bg-sky-500/15 text-sky-300 border-sky-500/35",
    dotClass: "bg-sky-400",
    activeBtnClass: "bg-sky-600 border-sky-500 text-white shadow-sm shadow-sky-600/30",
    inactiveBtnHoverClass: "hover:text-sky-300",
    iconColorClass: "text-sky-400",
    barClass: "bg-sky-500",
  },
  rejected: {
    label: "已打回返修",
    shortLabel: "打回",
    badgeClass: "bg-rose-500/18 text-rose-300 border-rose-500/40",
    dotClass: "bg-rose-400",
    activeBtnClass: "bg-rose-600 border-rose-500 text-white shadow-sm shadow-rose-600/30",
    inactiveBtnHoverClass: "hover:text-rose-300",
    iconColorClass: "text-rose-400",
    barClass: "bg-rose-500",
  },
  synced: {
    label: "已同步",
    shortLabel: "已同步",
    badgeClass: "bg-emerald-500/15 text-emerald-300 border-emerald-500/35",
    dotClass: "bg-emerald-400",
    activeBtnClass: "bg-emerald-600 border-emerald-500 text-white shadow-sm shadow-emerald-600/30",
    inactiveBtnHoverClass: "hover:text-emerald-300",
    iconColorClass: "text-emerald-400",
    barClass: "bg-emerald-500",
  },
  ignored: {
    label: "已忽略",
    shortLabel: "忽略",
    badgeClass: "bg-zinc-700/30 text-zinc-400 border-zinc-600/35",
    dotClass: "bg-zinc-500",
    activeBtnClass: "bg-zinc-700 border-zinc-600 text-zinc-100",
    inactiveBtnHoverClass: "hover:text-zinc-200",
    iconColorClass: "text-zinc-400",
    barClass: "bg-zinc-600",
  },
};

export const CHANGE_TYPE_TOKENS: Record<ChangeType, { label: string; badgeClass: string }> = {
  added: {
    label: "新增",
    badgeClass: "bg-emerald-500/15 text-emerald-400 border-emerald-500/30",
  },
  modified: {
    label: "修改",
    badgeClass: "bg-amber-500/15 text-amber-400 border-amber-500/30",
  },
  renamed: {
    label: "移动",
    badgeClass: "bg-indigo-500/15 text-indigo-300 border-indigo-500/30",
  },
  deleted: {
    label: "删除",
    badgeClass: "bg-rose-500/15 text-rose-400 border-rose-500/30",
  },
};
