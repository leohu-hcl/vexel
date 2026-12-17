use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs;
use std::path::Path;

use rayon::prelude::*;
use walkdir::WalkDir;

use crate::handler::ImageHandler;
use crate::models::{
    AssetKind, DirectoryReviewIssue, LinkedProjectConfig, NormalizedBBox, ReviewIssueCategory,
    ReviewIssueSeverity, ReviewStandardConfig, RevisionEntry, StorageState,
};
use crate::storage::blob_path;

#[derive(Debug, Clone)]
pub struct SlicePixelMetrics {
    pub width: u32,
    pub height: u32,
    pub tight_bbox: Option<(u32, u32, u32, u32)>, // (min_x, min_y, max_x, max_y) inclusive
    pub transparent_waste_pct: f32,
    pub touching_top: bool,
    pub touching_right: bool,
    pub touching_bottom: bool,
    pub touching_left: bool,
    pub opaque_ratio: f32,
    pub transparent_ratio: f32,
    pub semi_transparent_pixels: u64,
    pub min_nonzero_alpha: u8,
}

impl SlicePixelMetrics {
    pub fn touching_edges_label(&self) -> String {
        let mut sides = Vec::new();
        if self.touching_top {
            sides.push("上");
        }
        if self.touching_right {
            sides.push("右");
        }
        if self.touching_bottom {
            sides.push("下");
        }
        if self.touching_left {
            sides.push("左");
        }
        sides.join("/")
    }

    pub fn touched_edge_count(&self) -> usize {
        (self.touching_top as usize)
            + (self.touching_right as usize)
            + (self.touching_bottom as usize)
            + (self.touching_left as usize)
    }
}

#[derive(Debug, Clone, Default)]
pub struct ExternalContextIndex {
    /// Lowercase stem -> sample path in Unity host (`target_project_root`)
    pub host_assets: BTreeMap<String, String>,
    /// Compact module-relevant host asset lines
    pub host_summary_lines: Vec<String>,
    /// Compact code reference lines extracted from `linked_projects`
    pub linked_code_lines: Vec<String>,
}

#[derive(Debug, Clone, Default)]
pub struct PrecheckResult {
    pub issues: Vec<DirectoryReviewIssue>,
    pub metrics: HashMap<String, SlicePixelMetrics>,
    pub external_context: ExternalContextIndex,
}

impl PrecheckResult {
    /// Return a module-scoped view of this precheck containing only deterministic issues
    /// belonging to `module_targets` while retaining the shared host/linked-code index.
    pub fn scoped_to_targets(&self, module_targets: &[&RevisionEntry]) -> PrecheckResult {
        let allowed: HashSet<&str> = module_targets.iter().map(|e| e.rel_path.as_str()).collect();
        let issues = self
            .issues
            .iter()
            .filter(|iss| !iss.target_path.is_empty() && allowed.contains(iss.target_path.as_str()))
            .cloned()
            .collect();
        let metrics = self
            .metrics
            .iter()
            .filter(|(k, _)| allowed.contains(k.as_str()))
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        PrecheckResult {
            issues,
            metrics,
            external_context: self.external_context.clone(),
        }
    }
}

fn filename_of(rel_path: &str) -> &str {
    rel_path.rsplit('/').next().unwrap_or(rel_path)
}

fn dir_of(rel_path: &str) -> &str {
    rel_path.rsplit_once('/').map(|(d, _)| d).unwrap_or("")
}

fn stem_of(rel_path: &str) -> &str {
    let fname = filename_of(rel_path);
    fname.rsplit_once('.').map(|(s, _)| s).unwrap_or(fname)
}

fn tokenize_identifier(stem: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let chars: Vec<char> = stem.chars().collect();
    for (idx, &ch) in chars.iter().enumerate() {
        if ch.is_ascii_alphanumeric() {
            // Split camelCase boundaries like `btnSakula`
            if ch.is_ascii_uppercase()
                && idx > 0
                && chars[idx - 1].is_ascii_lowercase()
                && !cur.is_empty()
            {
                out.push(cur.to_ascii_lowercase());
                cur.clear();
            }
            cur.push(ch);
        } else if !cur.is_empty() {
            out.push(cur.to_ascii_lowercase());
            cur.clear();
        }
    }
    if !cur.is_empty() {
        out.push(cur.to_ascii_lowercase());
    }
    out
}

fn is_bg_or_mask_filename(fname_lower: &str) -> bool {
    let tokens = tokenize_identifier(fname_lower.rsplit_once('.').map(|(s, _)| s).unwrap_or(fname_lower));
    if tokens.iter().any(|t| {
        matches!(
            t.as_str(),
            "bg" | "background" | "scene" | "fullscreen" | "mask" | "tile" | "pattern" | "wall" | "backdrop"
        )
    }) {
        return true;
    }
    ["背景", "全屏", "底图", "场景", "遮罩", "平铺"]
        .iter()
        .any(|kw| fname_lower.contains(kw))
}

fn is_fullscreen_like(w: u32, h: u32) -> bool {
    let long = w.max(h);
    let short = w.min(h);
    long >= 1200 && short >= 700
}

fn is_sequence_frame_name(stem: &str) -> bool {
    let lower = stem.to_ascii_lowercase();
    if lower.contains("_frame") || lower.contains("_seq") || lower.contains("序列") {
        return true;
    }
    if let Some((_, suffix)) = lower.rsplit_once('_') {
        if suffix.len() >= 2 && suffix.len() <= 4 && suffix.chars().all(|c| c.is_ascii_digit()) {
            return true;
        }
    }
    false
}

fn known_typo_suggestion(token: &str) -> Option<&'static str> {
    match token {
        "sakula" => Some("sakura"),
        "framl" | "fream" | "fram" => Some("frame"),
        "buttom" | "botton" | "buttn" => Some("button"),
        "pannel" | "panle" => Some("panel"),
        "cancle" | "cencel" => Some("cancel"),
        "confrim" | "comfirm" | "confim" => Some("confirm"),
        "disbale" | "disabel" | "disble" => Some("disable"),
        "slect" | "selct" | "selet" => Some("select"),
        "progres" | "progess" => Some("progress"),
        "charater" | "charactor" | "chracter" => Some("character"),
        "backgroud" | "bakground" | "backround" => Some("background"),
        "loding" | "laoding" => Some("loading"),
        "titel" | "tilte" => Some("title"),
        "avater" | "avtar" => Some("avatar"),
        "rewad" | "reword" => Some("reward"),
        "scoll" | "scrol" => Some("scroll"),
        "silder" => Some("slider"),
        "dialg" | "dailog" => Some("dialog"),
        "popop" => Some("popup"),
        "colse" | "clsoe" => Some("close"),
        "defult" | "defaut" => Some("default"),
        "activ" | "actve" => Some("active"),
        "notic" => Some("notice"),
        "leval" | "levle" => Some("level"),
        "skil" => Some("skill"),
        "gach" => Some("gacha"),
        "equiped" => Some("equipped"),
        "unlcok" | "unlok" => Some("unlock"),
        "achivement" | "achievment" => Some("achievement"),
        "recieve" => Some("receive"),
        "seperate" => Some("separate"),
        "groth" | "growht" => Some("growth"),
        "voise" => Some("voice"),
        "emoj" => Some("emoji"),
        "innuse" => Some("inuse"),
        _ => None,
    }
}

fn edit_distance_le_1(a: &str, b: &str) -> bool {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    let la = ab.len();
    let lb = bb.len();
    if la.abs_diff(lb) > 1 {
        return false;
    }
    if la == lb {
        let mut diffs = 0;
        for i in 0..la {
            if ab[i] != bb[i] {
                diffs += 1;
                if diffs > 1 {
                    return false;
                }
            }
        }
        return diffs == 1;
    }
    let (short, long) = if la < lb { (ab, bb) } else { (bb, ab) };
    let mut i = 0;
    let mut j = 0;
    let mut diffs = 0;
    while i < short.len() && j < long.len() {
        if short[i] == long[j] {
            i += 1;
            j += 1;
        } else {
            diffs += 1;
            if diffs > 1 {
                return false;
            }
            j += 1;
        }
    }
    true
}

fn is_common_valid_ui_word(t: &str) -> bool {
    matches!(
        t,
        "icon" | "item" | "btn" | "bar" | "bg" | "box" | "tab" | "tag" | "tip" | "txt" | "text"
            | "title" | "frame" | "panel" | "board" | "card" | "slot" | "cell" | "list" | "line"
            | "link" | "lock" | "look" | "loop" | "logo" | "head" | "hand" | "body" | "hair"
            | "face" | "skin" | "skip" | "show" | "shop" | "stop" | "star" | "stat" | "rank"
            | "bank" | "gold" | "bold" | "coin" | "join" | "gift" | "lift" | "left" | "right"
            | "dark" | "light" | "blue" | "pink" | "gray" | "grey" | "green" | "white" | "black"
            | "purple" | "orange" | "yellow" | "silver" | "bronze" | "brown" | "main" | "mail"
            | "mask" | "mark" | "mode" | "node" | "more" | "move" | "name" | "game" | "next"
            | "none" | "note" | "open" | "over" | "page" | "pane" | "pack" | "back" | "pass"
            | "play" | "plan" | "plus" | "info" | "into" | "home" | "hero" | "help" | "hide"
            | "high" | "side" | "size" | "sign" | "save" | "safe" | "sell" | "self" | "send"
            | "sort" | "soft" | "soul" | "time" | "tile" | "tier" | "team" | "tree" | "free"
            | "fire" | "fine" | "find" | "flag" | "flat" | "flip" | "clip" | "flow" | "glow"
            | "view" | "wait" | "want" | "warn" | "warm" | "wear" | "wave" | "wind" | "wing"
            | "wish" | "with" | "wood" | "good" | "zone" | "done" | "base" | "case" | "boss"
            | "buff" | "chat" | "char" | "copy" | "crop" | "drop" | "edit" | "exit" | "fade"
            | "fill" | "full" | "pull" | "push" | "quit" | "read" | "ring" | "role" | "rule"
            | "room" | "seal" | "seat" | "seed" | "slow" | "snap" | "swap" | "spin" | "step"
            | "sync" | "take" | "make" | "menu" | "mini" | "mute" | "pick" | "pose" | "post"
            | "snow" | "moon" | "door" | "wall" | "hall" | "king" | "lord" | "maid" | "bell"
            | "band" | "sand" | "tail" | "tall" | "wrap" | "voice" | "sound" | "music" | "audio"
            | "badge" | "medal" | "level" | "stage" | "skill" | "gacha" | "popup" | "toast"
            | "guide" | "point" | "score" | "value" | "count" | "label" | "image" | "photo"
            | "border" | "shadow" | "arrow" | "check" | "close" | "clear" | "enter"
            | "leave" | "start" | "reset" | "retry" | "share" | "hover" | "press" | "focus"
            | "click" | "touch" | "swipe" | "scale" | "color" | "style" | "theme" | "small"
            | "large" | "short" | "round" | "rect" | "circle" | "shape" | "group" | "layer"
            | "empty" | "blank" | "front" | "under" | "above" | "inner" | "outer" | "upper"
            | "lower" | "first" | "final" | "bonus" | "extra" | "event" | "daily" | "quest"
            | "story" | "match" | "table" | "chair" | "lobby" | "store" | "price"
            | "claim" | "owned" | "using" | "inuse" | "equip" | "bound" | "limit" | "super"
            | "ultra" | "elite" | "royal" | "magic" | "power" | "heart" | "crown" | "flame"
            | "spark" | "petal" | "sakura" | "maple" | "cloud" | "water" | "stone" | "metal"
            | "cloth" | "paper" | "brush" | "stamp" | "crest" | "charm" | "lucky" | "happy"
            | "angry" | "sorry" | "laugh" | "smile" | "sweat" | "shock" | "sleep" | "think"
            | "growth" | "contract" | "contracted" | "bonded" | "affinity" | "favor" | "trust"
            | "grade" | "class" | "awake" | "awaken" | "break" | "evolve" | "upgrade" | "detail"
            | "profile" | "record" | "history" | "dialog" | "button" | "slider" | "scroll"
            | "switch" | "toggle" | "select" | "selected" | "normal" | "active" | "disable"
            | "disabled" | "locked" | "unlock" | "unlocked" | "default" | "common" | "general"
            | "shared" | "public" | "global" | "system" | "custom" | "avatar" | "portrait"
            | "banner" | "header" | "footer" | "bottom" | "center" | "middle" | "corner"
            | "effect" | "filter" | "ribbon" | "divider" | "progress" | "loading" | "confirm"
            | "cancel" | "reward" | "character" | "background" | "emoji" | "sticker" | "figure"
            | "stand" | "standby" | "preview" | "display" | "window" | "screen" | "canvas"
            | "overlay" | "outline" | "pattern" | "texture" | "sprite" | "atlas" | "spine"
            | "scene" | "world" | "house" | "night" | "day" | "dawn" | "dusk" | "spring"
            | "summer" | "autumn" | "winter" | "festival" | "kimono" | "lantern" | "torii"
            | "fan" | "umbrella" | "parasol" | "sword" | "blade" | "tassel"
            | "flower" | "blossom" | "leaf" | "leaves" | "branch" | "bamboo" | "pine" | "crane"
            | "fox" | "cat" | "dog" | "dragon" | "tiger" | "bird" | "fish" | "koi"
    )
}

/// Analyze RGBA pixel metrics for a single image blob.
pub fn analyze_image_pixels(rel_path: &str, blob_file: &Path) -> Option<SlicePixelMetrics> {
    let (dyn_img, _) = ImageHandler::decode_to_rgba(rel_path, blob_file).ok()?;
    let rgba = dyn_img.to_rgba8();
    let (w, h) = rgba.dimensions();
    if w == 0 || h == 0 {
        return None;
    }

    let mut min_x = w;
    let mut min_y = h;
    let mut max_x = 0u32;
    let mut max_y = 0u32;
    let mut any_visible = false;

    let mut touching_top = false;
    let mut touching_right = false;
    let mut touching_bottom = false;
    let mut touching_left = false;

    let mut opaque_count = 0u64;
    let mut transparent_count = 0u64;
    let mut semi_transparent_pixels = 0u64;
    let mut min_nonzero_alpha = 255u8;

    for (x, y, px) in rgba.enumerate_pixels() {
        let a = px[3];
        if a == 255 {
            opaque_count += 1;
        } else if a == 0 {
            transparent_count += 1;
        } else {
            semi_transparent_pixels += 1;
            if a < min_nonzero_alpha {
                min_nonzero_alpha = a;
            }
        }
        if a > 2 {
            any_visible = true;
            if x < min_x {
                min_x = x;
            }
            if y < min_y {
                min_y = y;
            }
            if x > max_x {
                max_x = x;
            }
            if y > max_y {
                max_y = y;
            }
        }
        if a > 16 {
            if y == 0 {
                touching_top = true;
            }
            if y + 1 == h {
                touching_bottom = true;
            }
            if x == 0 {
                touching_left = true;
            }
            if x + 1 == w {
                touching_right = true;
            }
        }
    }

    let total = (w as u64).saturating_mul(h as u64).max(1) as f32;
    let (tight_bbox, transparent_waste_pct) = if any_visible {
        let bw = (max_x - min_x + 1) as f32;
        let bh = (max_y - min_y + 1) as f32;
        let area_ratio = ((bw * bh) / total).clamp(0.0, 1.0);
        (Some((min_x, min_y, max_x, max_y)), (1.0 - area_ratio) * 100.0)
    } else {
        (None, 100.0)
    };

    Some(SlicePixelMetrics {
        width: w,
        height: h,
        tight_bbox,
        transparent_waste_pct,
        touching_top,
        touching_right,
        touching_bottom,
        touching_left,
        opaque_ratio: (opaque_count as f32) / total,
        transparent_ratio: (transparent_count as f32) / total,
        semi_transparent_pixels,
        min_nonzero_alpha,
    })
}

/// Fast read-only scan of Unity host `target_project_root` and `linked_projects` to build
/// a lightweight pre-extracted index for the AI prompt (eliminates slow multi-round shell grep
/// after loading images).
pub fn scan_host_and_linked_context(
    target_project_root: &str,
    linked_projects: &[LinkedProjectConfig],
    dir_path: &str,
    target_entries: &[&RevisionEntry],
) -> ExternalContextIndex {
    let mut ctx = ExternalContextIndex::default();

    // Derive module focus tokens (e.g. "character", "growth", "skin", "voice", "show", "info", "gacha")
    let mut module_tokens: BTreeSet<String> = BTreeSet::new();
    for seg in dir_path.split('/') {
        for tok in tokenize_identifier(seg) {
            if tok.len() >= 3 && !matches!(tok.as_str(), "all" | "ui" | "art" | "assets") {
                module_tokens.insert(tok);
            }
        }
    }
    for e in target_entries {
        let d = dir_of(&e.rel_path);
        if let Some(leaf) = d.rsplit('/').next() {
            for tok in tokenize_identifier(leaf) {
                if tok.len() >= 3 && !matches!(tok.as_str(), "all" | "ui" | "art" | "assets") {
                    module_tokens.insert(tok);
                }
            }
        }
        if let Some(first_tok) = tokenize_identifier(stem_of(&e.rel_path)).first() {
            if first_tok.len() >= 3 {
                module_tokens.insert(first_tok.clone());
            }
        }
    }
    let focus_tokens: Vec<String> = module_tokens.into_iter().take(24).collect();

    // 1. Scan Unity host project (`Assets/` or root) for existing image assets
    let host_trimmed = target_project_root.trim();
    if !host_trimmed.is_empty() {
        let host_root = Path::new(host_trimmed);
        let scan_base = if host_root.join("Assets").is_dir() {
            host_root.join("Assets")
        } else {
            host_root.to_path_buf()
        };
        if scan_base.is_dir() {
            let mut visited = 0usize;
            let mut matched_lines: Vec<String> = Vec::new();
            let walker = WalkDir::new(&scan_base)
                .max_depth(9)
                .into_iter()
                .filter_entry(|de| {
                    if de.file_type().is_dir() {
                        let name = de.file_name().to_string_lossy();
                        return !matches!(
                            name.as_ref(),
                            ".git" | "Library" | "Temp" | "Logs" | "obj" | "Build" | "Builds" | "node_modules"
                        );
                    }
                    true
                });
            for entry in walker.flatten() {
                visited += 1;
                if visited > 12_000 {
                    break;
                }
                if !entry.file_type().is_file() {
                    continue;
                }
                let ext = entry
                    .path()
                    .extension()
                    .and_then(|s| s.to_str())
                    .map(|s| s.to_ascii_lowercase())
                    .unwrap_or_default();
                if !matches!(ext.as_str(), "png" | "jpg" | "jpeg" | "webp" | "tga" | "psd") {
                    continue;
                }
                let stem_lower = entry
                    .path()
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .map(|s| s.to_ascii_lowercase())
                    .unwrap_or_default();
                if stem_lower.is_empty() {
                    continue;
                }
                let rel = entry
                    .path()
                    .strip_prefix(host_root)
                    .unwrap_or(entry.path())
                    .to_string_lossy()
                    .replace('\\', "/");
                ctx.host_assets.entry(stem_lower.clone()).or_insert_with(|| rel.clone());

                let rel_lower = rel.to_ascii_lowercase();
                let is_relevant = rel_lower.contains("general")
                    || rel_lower.contains("common")
                    || focus_tokens.iter().any(|t| stem_lower.contains(t) || rel_lower.contains(t));
                if is_relevant && matched_lines.len() < 80 {
                    matched_lines.push(format!("- `{}`", rel));
                }
            }
            matched_lines.sort();
            matched_lines.dedup();
            ctx.host_summary_lines = matched_lines;
        }
    }

    // 2. Scan linked external projects (e.g. Daifugo-Client) for module-related code references
    let mut code_lines: Vec<String> = Vec::new();
    for lp in linked_projects {
        if !lp.ai_readonly || lp.path.trim().is_empty() {
            continue;
        }
        let root = Path::new(lp.path.trim());
        if !root.is_dir() {
            continue;
        }
        let label = if lp.name.trim().is_empty() {
            root.file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("linked")
                .to_string()
        } else {
            lp.name.trim().to_string()
        };
        let mut scanned_files = 0usize;
        let mut matched_files = 0usize;
        let mut referenced_assets: BTreeSet<String> = BTreeSet::new();

        let walker = WalkDir::new(root)
            .max_depth(8)
            .into_iter()
            .filter_entry(|de| {
                if de.file_type().is_dir() {
                    let name = de.file_name().to_string_lossy();
                    return !matches!(
                        name.as_ref(),
                        ".git" | "Library" | "Temp" | "Logs" | "obj" | "bin" | "node_modules" | "dist" | "target"
                    );
                }
                true
            });

        for entry in walker.flatten() {
            scanned_files += 1;
            if scanned_files > 6_000 || matched_files >= 24 {
                break;
            }
            if !entry.file_type().is_file() {
                continue;
            }
            let ext = entry
                .path()
                .extension()
                .and_then(|s| s.to_str())
                .map(|s| s.to_ascii_lowercase())
                .unwrap_or_default();
            if !matches!(ext.as_str(), "cs" | "ts" | "tsx" | "lua" | "json" | "uxml" | "prefab") {
                continue;
            }
            let meta_len = entry.metadata().map(|m| m.len()).unwrap_or(u64::MAX);
            if meta_len > 256 * 1024 {
                continue;
            }
            let rel = entry
                .path()
                .strip_prefix(root)
                .unwrap_or(entry.path())
                .to_string_lossy()
                .replace('\\', "/");
            let rel_lower = rel.to_ascii_lowercase();
            if !focus_tokens.iter().any(|t| rel_lower.contains(t)) {
                continue;
            }
            matched_files += 1;
            if code_lines.len() < 40 {
                code_lines.push(format!("- [{}] `{}`", label, rel));
            }
            if let Ok(content) = fs::read_to_string(entry.path()) {
                for raw_tok in content.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == '.')) {
                    if raw_tok.len() < 6 || raw_tok.len() > 80 {
                        continue;
                    }
                    let tl = raw_tok.to_ascii_lowercase();
                    if tl.ends_with(".png")
                        || tl.ends_with(".jpg")
                        || (raw_tok.contains('_')
                            && focus_tokens.iter().any(|ft| tl.starts_with(ft) || tl.starts_with("general_")))
                    {
                        referenced_assets.insert(raw_tok.to_string());
                        if referenced_assets.len() >= 45 {
                            break;
                        }
                    }
                }
            }
        }
        if !referenced_assets.is_empty() {
            let refs_preview: Vec<String> = referenced_assets.into_iter().take(40).collect();
            code_lines.push(format!(
                "- [{}] 代码中命中的相关资源标识（{} 项）：`{}`",
                label,
                refs_preview.len(),
                refs_preview.join("`, `")
            ));
        }
    }
    ctx.linked_code_lines = code_lines;
    ctx
}

/// Run fast deterministic pre-checks (pixel analysis + naming/placeholder checks + host/linked index)
/// before starting any AI agent workers.
pub fn run_directory_precheck(
    vault_root: &Path,
    dir_path: &str,
    target_entries: &[&RevisionEntry],
    all_revision_entries: &[RevisionEntry],
    standard: &ReviewStandardConfig,
    target_project_root: &str,
    linked_projects: &[LinkedProjectConfig],
) -> PrecheckResult {
    let external_context = scan_host_and_linked_context(
        target_project_root,
        linked_projects,
        dir_path,
        target_entries,
    );

    // 1. Parallel pixel analysis across all stored target images
    let pixel_pairs: Vec<(String, SlicePixelMetrics)> = target_entries
        .par_iter()
        .filter_map(|entry| {
            if entry.asset_kind != AssetKind::Image || entry.storage_state == StorageState::MetadataOnly {
                return None;
            }
            let bp = blob_path(vault_root, &entry.sha256);
            if !bp.exists() {
                return None;
            }
            let m = analyze_image_pixels(&entry.rel_path, &bp)?;
            Some((entry.rel_path.clone(), m))
        })
        .collect();

    let metrics: HashMap<String, SlicePixelMetrics> = pixel_pairs.into_iter().collect();

    // Identify aligned sibling groups (same dir + same first prefix token + identical WxH, >= 3 files)
    // so anchored icon/tab/state sets are exempted from transparent-waste warnings.
    let mut group_counts: HashMap<(String, String, u32, u32), usize> = HashMap::new();
    for entry in target_entries {
        if let Some(m) = metrics.get(&entry.rel_path) {
            let prefix = tokenize_identifier(stem_of(&entry.rel_path))
                .into_iter()
                .next()
                .unwrap_or_default();
            if !prefix.is_empty() {
                *group_counts
                    .entry((dir_of(&entry.rel_path).to_string(), prefix, m.width, m.height))
                    .or_insert(0) += 1;
            }
        }
    }

    // Build global token frequency map from snapshot + Unity host for edit-distance-1 typo check
    let mut token_freq: HashMap<String, usize> = HashMap::new();
    for entry in all_revision_entries {
        let mut per_file = HashSet::new();
        for tok in tokenize_identifier(stem_of(&entry.rel_path)) {
            if tok.len() >= 4 && tok.chars().all(|c| c.is_ascii_alphabetic()) {
                per_file.insert(tok);
            }
        }
        for tok in per_file {
            *token_freq.entry(tok).or_insert(0) += 1;
        }
    }
    for host_stem in external_context.host_assets.keys() {
        let mut per_file = HashSet::new();
        for tok in tokenize_identifier(host_stem) {
            if tok.len() >= 4 && tok.chars().all(|c| c.is_ascii_alphabetic()) {
                per_file.insert(tok);
            }
        }
        for tok in per_file {
            *token_freq.entry(tok).or_insert(0) += 1;
        }
    }
    let frequent_tokens: Vec<String> = token_freq
        .iter()
        .filter(|(t, cnt)| **cnt >= 2 && t.len() >= 4)
        .map(|(t, _)| t.clone())
        .collect();

    let mut issues: Vec<DirectoryReviewIssue> = Vec::new();
    let waste_threshold = standard.transparent_waste_threshold_pct.clamp(15.0, 95.0);

    for entry in target_entries {
        let fname = filename_of(&entry.rel_path);
        let fname_lower = fname.to_ascii_lowercase();
        let stem = stem_of(&entry.rel_path);
        let module_path = dir_of(&entry.rel_path).to_string();

        // Note: `temporary` / `temp` filenames delivered by art are treated as official usable
        // assets for engineering integration and are intentionally NOT flagged here.

        // Check 1 (P1): Naming typos & single-occurrence edit-distance-1 conflicts
        if standard.check_naming_typos {
            let tokens = tokenize_identifier(stem);
            let mut reported_for_file = false;
            for tok in &tokens {
                if let Some(expected) = known_typo_suggestion(tok) {
                    issues.push(DirectoryReviewIssue {
                        id: format!("det-typo:{}:{}", entry.rel_path, tok),
                        severity: ReviewIssueSeverity::P1,
                        category: ReviewIssueCategory::NamingTypo,
                        module_path: module_path.clone(),
                        target_path: entry.rel_path.clone(),
                        reference_path: String::new(),
                        title: format!("命名拼写疑似笔误：{} → {}", tok, expected),
                        detail: format!(
                            "`{}` 中的 `{}` 疑似拼写笔误，标准拼写应为 `{}`。",
                            entry.rel_path, tok, expected
                        ),
                        fix_action: format!("建议将文件名中的 `{}` 更正为 `{}`，保持与项目命名一致。", tok, expected),
                        source: "deterministic".to_string(),
                        target_boxes: Vec::new(),
                        reference_boxes: Vec::new(),
                        pixel_overlay: "none".to_string(),
                        annotated_slice_rel: None,
                        annotated_ref_rel: None,
                        included: true,
                    });
                    reported_for_file = true;
                    break;
                }
            }
            if !reported_for_file {
                for tok in &tokens {
                    if tok.len() < 4 || !tok.chars().all(|c| c.is_ascii_alphabetic()) {
                        continue;
                    }
                    if is_common_valid_ui_word(tok) {
                        continue;
                    }
                    let self_freq = token_freq.get(tok).copied().unwrap_or(0);
                    if self_freq > 1 {
                        continue;
                    }
                    if let Some(neighbor) = frequent_tokens
                        .iter()
                        .find(|cand| cand.as_str() != tok.as_str() && edit_distance_le_1(tok, cand))
                    {
                        issues.push(DirectoryReviewIssue {
                            id: format!("det-typo-conflict:{}:{}", entry.rel_path, tok),
                            severity: ReviewIssueSeverity::P1,
                            category: ReviewIssueCategory::NamingTypo,
                            module_path: module_path.clone(),
                            target_path: entry.rel_path.clone(),
                            reference_path: String::new(),
                            title: format!("命名疑似与已有词冲突：{} / {}", tok, neighbor),
                            detail: format!(
                                "`{}` 中的词段 `{}` 在当前仓库/宿主工程仅出现 1 次，疑似为常用词 `{}` 的拼写笔误。",
                                entry.rel_path, tok, neighbor
                            ),
                            fix_action: format!("请确认 `{}` 是否应统一为 `{}`。", tok, neighbor),
                            source: "deterministic".to_string(),
                            target_boxes: Vec::new(),
                            reference_boxes: Vec::new(),
                            pixel_overlay: "none".to_string(),
                            annotated_slice_rel: None,
                            annotated_ref_rel: None,
                            included: true,
                        });
                        break;
                    }
                }
            }
        }

        // Pixel-based checks
        if let Some(m) = metrics.get(&entry.rel_path) {
            let is_bg = is_bg_or_mask_filename(&fname_lower) || is_fullscreen_like(m.width, m.height);

            // Check 3 (P0): Empty / completely transparent PNG
            if standard.check_wrong_or_broken_slices && m.tight_bbox.is_none() {
                issues.push(DirectoryReviewIssue {
                    id: format!("det-empty:{}", entry.rel_path),
                    severity: ReviewIssueSeverity::P0,
                    category: ReviewIssueCategory::WrongSlice,
                    module_path: module_path.clone(),
                    target_path: entry.rel_path.clone(),
                    reference_path: String::new(),
                    title: format!("空透明图（无任何可见像素）：{}", fname),
                    detail: format!(
                        "`{}` ({}×{}) 所有像素均为透明，疑似导出空图层。",
                        entry.rel_path, m.width, m.height
                    ),
                    fix_action: "请检查 PSD/导出图层可见性后重新导出。".to_string(),
                    source: "deterministic".to_string(),
                    target_boxes: Vec::new(),
                    reference_boxes: Vec::new(),
                    pixel_overlay: "none".to_string(),
                    annotated_slice_rel: None,
                    annotated_ref_rel: None,
                    included: true,
                });
                continue;
            }

            // Note: Semi-transparent pixels on backgrounds/fullscreen images are treated as
            // intentional artistic effects and are intentionally NOT flagged here.

            // Check 3 (P1, off by default): 0px edge clipping on non-bg, non-solid-fill slices
            if standard.check_edge_clipping_0px
                && !is_bg
                && m.width >= 16
                && m.height >= 16
                && m.touched_edge_count() > 0
                && !(m.touched_edge_count() == 4 && m.opaque_ratio >= 0.90)
            {
                let sides = m.touching_edges_label();
                issues.push(DirectoryReviewIssue {
                    id: format!("det-edge-0px:{}", entry.rel_path),
                    severity: ReviewIssueSeverity::P1,
                    category: ReviewIssueCategory::EdgeClipping0px,
                    module_path: module_path.clone(),
                    target_path: entry.rel_path.clone(),
                    reference_path: String::new(),
                    title: format!("切图 0px 贴边（{}侧）：{}", sides, fname),
                    detail: format!(
                        "`{}` ({}×{}) 有效像素直接顶到【{}】画布 0px 边缘，Unity 双线性采样或缩小时容易出现切边/溢色。",
                        entry.rel_path, m.width, m.height, sides
                    ),
                    fix_action: "建议四周预留至少 2px 透明安全边距后重新导出。".to_string(),
                    source: "deterministic".to_string(),
                    target_boxes: Vec::new(),
                    reference_boxes: Vec::new(),
                    pixel_overlay: "edge_0px".to_string(),
                    annotated_slice_rel: None,
                    annotated_ref_rel: None,
                    included: true,
                });
            }

            // Check 6 (P1): Excessive transparent margin waste (exempt sequence frames & aligned sibling sets)
            if standard.check_excessive_transparency
                && !is_bg
                && m.width > 32
                && m.height > 32
                && m.transparent_waste_pct >= waste_threshold
                && !is_sequence_frame_name(stem)
            {
                let prefix = tokenize_identifier(stem).into_iter().next().unwrap_or_default();
                let aligned_group_size = if prefix.is_empty() {
                    1
                } else {
                    group_counts
                        .get(&(module_path.clone(), prefix, m.width, m.height))
                        .copied()
                        .unwrap_or(1)
                };
                if aligned_group_size < 3 {
                    let (bw, bh, norm_box) = if let Some((x0, y0, x1, y1)) = m.tight_bbox {
                        let bw = x1 - x0 + 1;
                        let bh = y1 - y0 + 1;
                        let nb = NormalizedBBox {
                            x: (x0 as f32) / (m.width as f32),
                            y: (y0 as f32) / (m.height as f32),
                            w: (bw as f32) / (m.width as f32),
                            h: (bh as f32) / (m.height as f32),
                            label: format!("有效内容 {}×{}", bw, bh),
                        };
                        (bw, bh, Some(nb))
                    } else {
                        (0, 0, None)
                    };
                    issues.push(DirectoryReviewIssue {
                        id: format!("det-transparent:{}", entry.rel_path),
                        severity: ReviewIssueSeverity::P1,
                        category: ReviewIssueCategory::TransparentWaste,
                        module_path: module_path.clone(),
                        target_path: entry.rel_path.clone(),
                        reference_path: String::new(),
                        title: format!("透明留白过大（{:.0}%）：{}", m.transparent_waste_pct, fname),
                        detail: format!(
                            "`{}` 画布 {}×{}，但有效内容仅 {}×{}，透明空白浪费约 {:.1}%（阈值 ≥ {:.0}%）。",
                            entry.rel_path,
                            m.width,
                            m.height,
                            bw,
                            bh,
                            m.transparent_waste_pct,
                            waste_threshold
                        ),
                        fix_action: "若无需固定对齐锚点，建议裁去多余透明边（保留 2~4px 安全边即可）。".to_string(),
                        source: "deterministic".to_string(),
                        target_boxes: norm_box.into_iter().collect(),
                        reference_boxes: Vec::new(),
                        pixel_overlay: "transparent_waste".to_string(),
                        annotated_slice_rel: None,
                        annotated_ref_rel: None,
                        included: true,
                    });
                }
            }
        }
    }

    // Sort P0 first, then by target_path
    issues.sort_by(|a, b| {
        let sa = if a.severity == ReviewIssueSeverity::P0 { 0 } else { 1 };
        let sb = if b.severity == ReviewIssueSeverity::P0 { 0 } else { 1 };
        sa.cmp(&sb)
            .then_with(|| a.target_path.cmp(&b.target_path))
            .then_with(|| a.id.cmp(&b.id))
    });

    PrecheckResult {
        issues,
        metrics,
        external_context,
    }
}

/// Render the strict P0 / P1 / Ignore rubric markdown injected into both Workspace and Chunked prompts.
pub fn build_review_standard_prompt_section(
    standard: &ReviewStandardConfig,
    precheck: Option<&PrecheckResult>,
) -> String {
    let mut out = String::new();
    out.push_str("\n### 【★ 强制执行的项目验收标准（严审清单 vs 明确不关心清单）】\n");
    out.push_str("你的审核定位是【程序 UI 接入视角的交付物完整性与一致性验收】：核心只检查 **「效果图/标注图需要的切图有没有给齐、切图与基准图之间是否存在差异、以及文件名英文拼写或命名冲突问题」**。\n");
    out.push_str("**美术效果图是怎么设计的，我们就怎么用**——只核对图片资源本身是否齐全准确，不关注交互逻辑，也绝不越界替美术/策划评判画面好不好看、效果对不对、内容有没有错别字、造型为什么不对称或文件是不是临时命名。\n\n");

    out.push_str("#### 1. P0 阻断项（仅限以下情况才标 `p0`）\n");
    if standard.check_missing_slices {
        out.push_str("- **没切图 / 漏切 (`missing_slice`)**：效果图或标注图上明确存在、需要程序拼 UI 用的独立视觉元件，但在当前目录、公共目录（如 `General/`）和宿主工程已有资产中均找不到对应切图。\n");
        out.push_str("  - **重点查差异**：请同时对照【效果图】与【标注图】——若两者对同一模块展示或指定的资源存在差异（例如效果图有某个独立元素但未切图、或标注图明确指定了切图名但目录缺失），必须明确指出来！\n");
        out.push_str("  - **基准图内部口径冲突需客观表述**：若【效果图】与【标注图文字说明】本身互相矛盾（例如效果图画了新背景，但标注图明确写「与 XX 界面基本一致 / 复用已有素材」），请勿武断断言「肯定漏切」，应在标题与建议中如实点出「效果图与标注图存在差异」，请美术确认是需补切独立素材还是按标注复用已有切图。\n");
    }
    if standard.check_wrong_or_broken_slices {
        out.push_str("- **切图与基准图不符 / 导错 / 破损 (`wrong_slice`)**：仅限以下客观交付硬伤——切图内容与效果图/标注图明显不是同一个东西、主体被意外裁断残缺、本应拆分拼装的多个元件被误合为整张画板、空透明图或文件损坏。\n");
        out.push_str("  - **严禁误报**：只要切图忠实还原了效果图本身的设计，哪怕效果图自带半透明渐变、自带错别字/中文、或文件名带 `temporary`，**一律不算 `wrong_slice`**。\n");
    }

    out.push_str("\n#### 2. P1 建议整改项（仅限以下已开启项才标 `p1`）\n");
    if standard.check_naming_typos {
        out.push_str("- **文件名拼写笔误 / 命名冲突 (`naming_typo`)**：仅限文件名存在明显英文拼写错误（如 `sakula`→`sakura`、`innuse`→`inuse`、`framl`→`frame`），或与宿主工程/同模块已有文件名不一致导致无法正常覆盖。**禁止对 `open`/`close`、`on`/`off` 等方向或状态命名做主观语义纠错。**\n");
    }
    if standard.check_font_spec_baked_text_conflict {
        out.push_str("- **程序字规格与文字切图差异 (`text_spec_conflict`)**：**仅当**标注图既标出了程序字规格（字体/字号/色值），同时又导出了对应的文字切图（或标注图与效果图在文字切图口径上存在明显差异）时，才报 P1 请核对口径。\n");
    }
    if standard.check_edge_clipping_0px {
        out.push_str("- **0px 贴边 (`edge_clipping_0px`)**：非全屏/非纯色满铺切图有效像素顶到 0px 画布边缘。\n");
    }
    if standard.check_excessive_transparency {
        out.push_str(&format!(
            "- **透明留白过大 (`transparent_waste`)**：无对齐锚点需求却透明空白占比 ≥ {:.0}%。\n",
            standard.transparent_waste_threshold_pct
        ));
    }
    if standard.check_nine_slice_friendly {
        out.push_str("- **九宫格不友好 (`nine_slice`)**：仅针对明显无法按标注九宫格拉伸的硬伤（属于 P1，不质疑美术有意为之的不对称造型）。\n");
    }

    out.push_str("\n#### 3. 明确不关心 / 禁止挑刺清单（命中以下情况一律忽略，禁止写入 `issues` / `missing_assets` / `art_feedback`）\n");
    out.push_str("- ❌ **美术视觉效果与半透明像素**：全屏背景图或装饰层的半透明 Alpha、渐变、光效、羽化均属于美术效果，**禁止报“底图存在半透明像素”或要求去掉透明通道**。\n");
    out.push_str("- ❌ **`temporary` / 临时占位命名**：美术放在交付目录里的 `temporary` / `temp` 文件对程序来说就是当前正式要用的资源，**禁止以“混入临时图/占位图”为由报错或要求删除**。\n");
    out.push_str("- ❌ **效果图固有的内容、文字错别字与美术审美**：美术效果图怎么设计的我们就怎么用——只要切图和效果图一致，**禁止审查内容本身对不对、好不好看、图片内艺术字有没有错别字（如效果图和切图同为「好感渡」）、或文案是中文还是日文**。\n");
    if !standard.check_edge_clipping_0px {
        out.push_str("- ❌ **0px 贴边**：本项目已关闭 0px 贴边检查，**禁止输出任何切图贴边/缺少安全边距告警**。\n");
    }
    if !standard.check_nine_slice_friendly {
        out.push_str("- ❌ **九宫格与形状对称性**：本项目已关闭九宫格对称性检查，**禁止质疑进度条/底板/按钮的左右或上下圆角不对称（可能是美术刻意设计）**。\n");
    }
    if !standard.check_excessive_transparency {
        out.push_str("- ❌ **透明留白过大**：本项目已关闭透明留白检查，**禁止输出画布透明边距占比过大告警**。\n");
    }
    if standard.ignore_ui_logic_and_button_states {
        out.push_str("- ❌ **界面交互逻辑、按钮显隐/亮暗态及状态/动作命名语义**：效果图里哪个 Tab 亮、哪个按钮该藏还是该显均由程序控制，**绝对不要报错**；特别是展开/收起箭头或开关图标（如 `arrow_open` / `arrow_close`、`on` / `off`），只要效果图所需的正反两张图都已齐全且画面正确、文件名无英文拼写错误，**严禁判定“命名与朝向语义相反”**——美术按“点击动作方向”命名（如向下展开的列表用朝下箭头叫 `open`、朝上箭头叫 `close`）完全合理，切图验收只看图给得对不对，不关注交互绑定逻辑。\n");
    }
    if standard.ignore_reference_sheet_defects {
        out.push_str("- ❌ **参考图本身的排版瑕疵**：不挑剔标注箭头字体/画板尺寸/导出忘关标注层等参考图自身排版瑕疵（**但若效果图与标注图之间存在实质资源差异或漏切，仍须报出**）。\n");
    }
    if standard.ignore_i18n_baked_text {
        out.push_str("- ❌ **单纯多语言烤字**：不需要主动排查多语言烤字（除非触发上面「既给了程序字规格又出了文字切图」的差异项）。\n");
    }
    if standard.ignore_design_spec_copy_diffs {
        out.push_str("- ❌ **策划案文案 / 字段 / 数值口径差异**：不要把示例文案或数值差异混入给美术的整改单。\n");
    }
    if standard.ignore_code_solvable_effects {
        out.push_str("- ❌ **程序可直接解决的效果**：纯色分割线/半透明黑底遮罩、按钮点击缩放与置灰变暗、字号微调、不同屏幕比例自适应布局。\n");
    }
    out.push_str("- ❌ **已存在的公共复用件**：在下方公共资源目录（如 `General/`）或宿主工程已有资产清单里已经存在的元件，不得误报漏切。\n");

    if !standard.custom_ignore_notes.trim().is_empty() {
        out.push_str("\n#### 4. 本项目补充特例与说明\n");
        out.push_str(standard.custom_ignore_notes.trim());
        out.push('\n');
    }

    if let Some(pre) = precheck {
        if !pre.issues.is_empty() {
            out.push_str(&format!(
                "\n### 【程序确定性前置体检结果（已 100% 像素/文件名实测，共 {} 项）】\n",
                pre.issues.len()
            ));
            out.push_str("以下事实已由 ArtVault 程序精确计算并会自动合并进最终报告，你**无需重复检测**这些纯数值/文件名项，请把精力集中在**看图核对漏切（P0）、效果图/标注图与切图之间的差异（P0）以及程序字与文字切图差异（P1）**上。\n");
            for (idx, iss) in pre.issues.iter().take(40).enumerate() {
                out.push_str(&format!(
                    "{}. [{}][{}] `{}` — {}\n",
                    idx + 1,
                    iss.severity.as_str().to_uppercase(),
                    iss.category.label_zh(),
                    iss.target_path,
                    iss.title
                ));
            }
        }
        if !pre.external_context.host_summary_lines.is_empty() {
            out.push_str(&format!(
                "\n### 【宿主工程已有相关切图索引（已预提取 {} 项，避免误报漏切）】\n",
                pre.external_context.host_summary_lines.len()
            ));
            out.push_str("以下图片已存在于 Unity 宿主工程中，若标注图引用到它们且外观复用，请勿报漏切：\n");
            out.push_str(&pre.external_context.host_summary_lines.join("\n"));
            out.push('\n');
        }
        if !pre.external_context.linked_code_lines.is_empty() {
            out.push_str(&format!(
                "\n### 【关联代码工程预提取参考（已由工具极速预扫描，无需遍历翻查代码仓库）】\n"
            ));
            out.push_str("优先参考下方已提取的文件与资源标识即可，除非极个别关键命名拿不准，否则不要运行多轮 shell 翻查整个代码工程，以免拖慢审核：\n");
            out.push_str(&pre.external_context.linked_code_lines.join("\n"));
            out.push('\n');
        }
    }

    out
}

/// Merge deterministic precheck issues + AI structured issues cleanly with deduplication,
/// enforcing the configured ReviewStandardConfig filter and stable deterministic IDs.
pub fn merge_and_normalize_issues(
    deterministic: Vec<DirectoryReviewIssue>,
    ai_issues: Vec<DirectoryReviewIssue>,
    standard: &ReviewStandardConfig,
) -> Vec<DirectoryReviewIssue> {
    let mut out: Vec<DirectoryReviewIssue> = Vec::new();
    let mut seen_keys: HashSet<String> = HashSet::new();

    let allow_category = |cat: ReviewIssueCategory| -> bool {
        match cat {
            ReviewIssueCategory::MissingSlice => standard.check_missing_slices,
            ReviewIssueCategory::WrongSlice => standard.check_wrong_or_broken_slices,
            ReviewIssueCategory::EdgeClipping0px => standard.check_edge_clipping_0px,
            ReviewIssueCategory::NamingTypo => standard.check_naming_typos,
            ReviewIssueCategory::TransparentWaste => standard.check_excessive_transparency,
            ReviewIssueCategory::NineSlice => standard.check_nine_slice_friendly,
            ReviewIssueCategory::TextSpecConflict => standard.check_font_spec_baked_text_conflict,
            ReviewIssueCategory::Other => true,
        }
    };

    // Enforce calibrated severity policy from user standard:
    // - MissingSlice & WrongSlice => P0
    // - EdgeClipping0px, NamingTypo, TransparentWaste, NineSlice, TextSpecConflict => P1
    let normalize_severity = |cat: ReviewIssueCategory, raw: ReviewIssueSeverity| -> ReviewIssueSeverity {
        match cat {
            ReviewIssueCategory::MissingSlice | ReviewIssueCategory::WrongSlice => ReviewIssueSeverity::P0,
            ReviewIssueCategory::EdgeClipping0px
            | ReviewIssueCategory::NamingTypo
            | ReviewIssueCategory::TransparentWaste
            | ReviewIssueCategory::NineSlice
            | ReviewIssueCategory::TextSpecConflict => ReviewIssueSeverity::P1,
            ReviewIssueCategory::Other => raw,
        }
    };

    // 1. Add AI issues first (they may carry rich visual boxes & reference_path), then merge deterministic overlays
    for mut iss in ai_issues {
        if !allow_category(iss.category) {
            continue;
        }
        iss.severity = normalize_severity(iss.category, iss.severity);
        iss.target_path = iss.target_path.trim().replace('\\', "/");
        iss.reference_path = iss.reference_path.trim().replace('\\', "/");
        if iss.module_path.trim().is_empty() {
            iss.module_path = if !iss.target_path.is_empty() {
                dir_of(&iss.target_path).to_string()
            } else {
                dir_of(&iss.reference_path).to_string()
            };
        }
        if iss.category == ReviewIssueCategory::NamingTypo {
            // Pure filename spelling/conflict issues don't have defective slice regions or ref callout boxes.
            iss.target_boxes.clear();
            iss.reference_boxes.clear();
        }
        if iss.title.trim().is_empty() {
            iss.title = iss.category.label_zh().to_string();
        }
        let dedup_key = format!(
            "{}|{}|{}",
            iss.category.as_str(),
            iss.target_path.to_ascii_lowercase(),
            if iss.target_path.is_empty() {
                iss.title.to_ascii_lowercase()
            } else {
                String::new()
            }
        );
        if seen_keys.insert(dedup_key) {
            if iss.id.trim().is_empty() {
                iss.id = format!("ai-{:03}", out.len() + 1);
            }
            if iss.source.trim().is_empty() {
                iss.source = "ai".to_string();
            }
            out.push(iss);
        }
    }

    // 2. Add deterministic issues; if AI already emitted the same (category, target_path),
    //    attach deterministic `pixel_overlay` to the AI issue instead of duplicating!
    for mut det in deterministic {
        if !allow_category(det.category) {
            continue;
        }
        det.severity = normalize_severity(det.category, det.severity);
        let dedup_key = format!(
            "{}|{}|",
            det.category.as_str(),
            det.target_path.to_ascii_lowercase()
        );
        if seen_keys.contains(&dedup_key) {
            if let Some(existing) = out.iter_mut().find(|e| {
                e.category == det.category
                    && e.target_path.eq_ignore_ascii_case(&det.target_path)
            }) {
                if existing.pixel_overlay == "none" && det.pixel_overlay != "none" {
                    existing.pixel_overlay = det.pixel_overlay;
                }
                if existing.target_boxes.is_empty() && !det.target_boxes.is_empty() {
                    existing.target_boxes = det.target_boxes;
                }
                existing.source = "hybrid".to_string();
            }
            continue;
        }
        seen_keys.insert(dedup_key);
        out.push(det);
    }

    // Sort P0 first, then by module_path, category, target_path
    out.sort_by(|a, b| {
        let sa = if a.severity == ReviewIssueSeverity::P0 { 0 } else { 1 };
        let sb = if b.severity == ReviewIssueSeverity::P0 { 0 } else { 1 };
        sa.cmp(&sb)
            .then_with(|| a.module_path.cmp(&b.module_path))
            .then_with(|| a.category.as_str().cmp(b.category.as_str()))
            .then_with(|| a.target_path.cmp(&b.target_path))
            .then_with(|| a.title.cmp(&b.title))
    });

    // Assign clean sequential human-readable IDs (`P0-01`, `P0-02`, `P1-01`, ...) while keeping stability
    let mut p0_idx = 0usize;
    let mut p1_idx = 0usize;
    for iss in &mut out {
        match iss.severity {
            ReviewIssueSeverity::P0 => {
                p0_idx += 1;
                iss.id = format!("P0-{:02}", p0_idx);
            }
            ReviewIssueSeverity::P1 => {
                p1_idx += 1;
                iss.id = format!("P1-{:02}", p1_idx);
            }
        }
    }

    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{AssetMeta, ImageMeta};

    fn make_entry(rel: &str, w: u32, h: u32, sha: &str) -> RevisionEntry {
        RevisionEntry {
            revision_id: "rev1".into(),
            rel_path: rel.into(),
            sha256: sha.into(),
            size: 1024,
            source_mtime_ms: 0,
            storage_state: StorageState::Stored,
            asset_kind: AssetKind::Image,
            mime_type: "image/png".into(),
            meta: AssetMeta {
                image: Some(ImageMeta {
                    width: w,
                    height: h,
                    has_alpha: true,
                    color_type: "rgba8".into(),
                    format: "png".into(),
                    transparent_margin_pct: None,
                    has_preview: false,
                    dhash: None,
                    dominant_colors: Vec::new(),
                }),
                psd: None,
                audio: None,
                spine: None,
            },
            lint_warnings: Vec::new(),
            thumb_key: None,
            preview_key: None,
            review_status: None,
            human_note: String::new(),
            consumer_note: String::new(),
            last_consumer_note: None,
            agent_review: None,
            tags: Vec::new(),
            ignored_by_rule: false,
        }
    }

    #[test]
    fn deterministic_precheck_defaults_focus_on_empty_and_typo_while_opt_in_rules_still_work() {
        let dir = tempfile::tempdir().unwrap();
        let vault_root = dir.path();

        let save_blob = |sha: &str, img: image::RgbaImage| {
            let bp = blob_path(vault_root, sha);
            fs::create_dir_all(bp.parent().unwrap()).unwrap();
            img.save_with_format(&bp, image::ImageFormat::Png).unwrap();
        };

        // 1. Fullscreen BG with semi-transparent pixels -> artistic effect, must NOT be flagged
        let mut bg = image::RgbaImage::from_pixel(1080, 1920, image::Rgba([30, 40, 50, 255]));
        for x in 0..10 {
            bg.put_pixel(x, 0, image::Rgba([30, 40, 50, 250]));
        }
        save_blob("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", bg);

        // 2. Icon with 0px edge clipping -> off by default, opt-in when enabled
        let mut icon = image::RgbaImage::from_pixel(64, 64, image::Rgba([0, 0, 0, 0]));
        for y in 0..56 {
            for x in 0..56 {
                icon.put_pixel(x, y, image::Rgba([255, 100, 100, 255]));
            }
        }
        save_blob("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", icon);

        // 3. Slice with >75% transparent margin waste -> off by default, opt-in when enabled
        let mut sparse = image::RgbaImage::from_pixel(200, 200, image::Rgba([0, 0, 0, 0]));
        for y in 80..120 {
            for x in 80..120 {
                sparse.put_pixel(x, y, image::Rgba([100, 200, 255, 255]));
            }
        }
        save_blob("cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc", sparse);

        // 4. Temporary filename (treated as official usable asset) + typo filename + empty transparent PNG
        let empty = image::RgbaImage::from_pixel(40, 40, image::Rgba([0, 0, 0, 0]));
        let mut clean2 = empty.clone();
        for y in 4..36 {
            for x in 4..36 {
                clean2.put_pixel(x, y, image::Rgba([200, 200, 200, 255]));
            }
        }
        save_blob("dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd", clean2.clone());
        save_blob("eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee", clean2);
        save_blob("ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff", empty);

        let e_bg = make_entry("UI/growth/growth_bg_main.png", 1080, 1920, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
        let e_icon = make_entry("UI/growth/growth_icon_star.png", 64, 64, "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
        let e_sparse = make_entry("UI/growth/growth_badge_small.png", 200, 200, "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc");
        let e_temp = make_entry("UI/growth/growth_temporary_01.png", 40, 40, "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd");
        let e_typo = make_entry("UI/growth/show_btn_sakula.png", 40, 40, "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee");
        let e_empty = make_entry("UI/growth/growth_empty_layer.png", 40, 40, "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff");

        let all = vec![e_bg, e_icon, e_sparse, e_temp, e_typo, e_empty];
        let refs: Vec<&RevisionEntry> = all.iter().collect();

        // Default config: detects empty PNG (P0) & typo (P1); ignores alpha_leak, temporary, 0px, transparent waste
        let default_std = ReviewStandardConfig::default();
        let pre_default = run_directory_precheck(vault_root, "UI/growth", &refs, &all, &default_std, "", &[]);
        assert!(!pre_default.issues.iter().any(|i| i.pixel_overlay == "alpha_leak"));
        assert!(!pre_default.issues.iter().any(|i| i.target_path.contains("temporary")));
        assert!(!pre_default.issues.iter().any(|i| i.category == ReviewIssueCategory::EdgeClipping0px));
        assert!(!pre_default.issues.iter().any(|i| i.category == ReviewIssueCategory::TransparentWaste));
        assert!(pre_default.issues.iter().any(|i| i.severity == ReviewIssueSeverity::P0 && i.target_path.contains("empty_layer")));
        assert!(pre_default.issues.iter().any(|i| i.severity == ReviewIssueSeverity::P1 && i.category == ReviewIssueCategory::NamingTypo && i.title.contains("sakura")));

        // Opt-in checks still work when explicitly enabled
        let mut opt_in_std = default_std;
        opt_in_std.check_edge_clipping_0px = true;
        opt_in_std.check_excessive_transparency = true;
        let pre_opt = run_directory_precheck(vault_root, "UI/growth", &refs, &all, &opt_in_std, "", &[]);
        assert!(pre_opt.issues.iter().any(|i| i.severity == ReviewIssueSeverity::P1 && i.category == ReviewIssueCategory::EdgeClipping0px));
        assert!(pre_opt.issues.iter().any(|i| i.severity == ReviewIssueSeverity::P1 && i.category == ReviewIssueCategory::TransparentWaste));
    }

    #[test]
    fn merge_issues_enforces_nine_slice_as_p1_and_deduplicates_with_overlay() {
        let mut std = ReviewStandardConfig::default();
        std.check_edge_clipping_0px = true;
        std.check_nine_slice_friendly = true;
        let det = vec![DirectoryReviewIssue {
            severity: ReviewIssueSeverity::P1,
            category: ReviewIssueCategory::EdgeClipping0px,
            target_path: "UI/a.png".into(),
            title: "0px贴边".into(),
            pixel_overlay: "edge_0px".into(),
            source: "deterministic".into(),
            ..Default::default()
        }];
        let ai = vec![
            DirectoryReviewIssue {
                severity: ReviewIssueSeverity::P0, // AI tried to mark nine_slice as P0 -> must be normalized to P1!
                category: ReviewIssueCategory::NineSlice,
                target_path: "UI/panel.png".into(),
                title: "边框不对称".into(),
                ..Default::default()
            },
            DirectoryReviewIssue {
                severity: ReviewIssueSeverity::P1,
                category: ReviewIssueCategory::EdgeClipping0px,
                target_path: "UI/a.png".into(),
                title: "贴边".into(),
                ..Default::default()
            },
        ];
        let merged = merge_and_normalize_issues(det, ai, &std);
        assert_eq!(merged.len(), 2);
        let ns = merged.iter().find(|i| i.category == ReviewIssueCategory::NineSlice).unwrap();
        assert_eq!(ns.severity, ReviewIssueSeverity::P1);
        let ec = merged.iter().find(|i| i.category == ReviewIssueCategory::EdgeClipping0px).unwrap();
        assert_eq!(ec.pixel_overlay, "edge_0px");
        assert_eq!(ec.source, "hybrid");

        // Under new default config, disabled categories (edge_clipping_0px & nine_slice) are filtered out cleanly
        let filtered = merge_and_normalize_issues(Vec::new(), merged, &ReviewStandardConfig::default());
        assert!(filtered.is_empty());

        // NamingTypo boxes are stripped so whole-slice amber frames / drifted ref boxes don't pollute reports
        let typo_with_boxes = vec![DirectoryReviewIssue {
            severity: ReviewIssueSeverity::P1,
            category: ReviewIssueCategory::NamingTypo,
            target_path: "UI/show_btn_sakula.png".into(),
            reference_path: "UI/效果图.png".into(),
            title: "sakula 拼写错误".into(),
            target_boxes: vec![NormalizedBBox {
                x: 0.0,
                y: 0.0,
                w: 1.0,
                h: 1.0,
                label: "sakula".into(),
            }],
            reference_boxes: vec![NormalizedBBox {
                x: 0.1,
                y: 0.2,
                w: 0.1,
                h: 0.1,
                label: "按钮".into(),
            }],
            ..Default::default()
        }];
        let cleaned = merge_and_normalize_issues(Vec::new(), typo_with_boxes, &ReviewStandardConfig::default());
        assert_eq!(cleaned.len(), 1);
        assert!(cleaned[0].target_boxes.is_empty());
        assert!(cleaned[0].reference_boxes.is_empty());

        // Prompt rubric must forbid arrow_open/arrow_close semantic policing and cover ref contradictions
        let rubric = build_review_standard_prompt_section(&ReviewStandardConfig::default(), None);
        assert!(rubric.contains("严禁判定“命名与朝向语义相反”"));
        assert!(rubric.contains("基准图内部口径冲突需客观表述"));
        assert!(!rubric.contains("命名语义反置"));
    }
}
