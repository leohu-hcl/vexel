use std::collections::HashMap;
use std::fs;
use std::path::Path;

use base64::Engine;
use chrono::Local;

use crate::error::Result;
use crate::models::{AssetAnnotation, ChangeType, DiffResult, ReviewStatus, StorageState};
use crate::storage::thumb_path;

fn format_bytes(b: u64) -> String {
    if b < 1024 {
        format!("{} B", b)
    } else if b < 1024 * 1024 {
        format!("{:.1} KB", b as f64 / 1024.0)
    } else {
        format!("{:.2} MB", b as f64 / (1024.0 * 1024.0))
    }
}

fn change_label(ct: ChangeType) -> &'static str {
    match ct {
        ChangeType::Added => "新增",
        ChangeType::Modified => "修改",
        ChangeType::Deleted => "删除",
        ChangeType::Renamed => "重命名/移动",
    }
}

fn status_label(st: ReviewStatus) -> &'static str {
    match st {
        ReviewStatus::Pending => "待审核",
        ReviewStatus::Approved => "已放行",
        ReviewStatus::Rejected => "已打回返修",
        ReviewStatus::Synced => "已同步",
        ReviewStatus::Ignored => "已忽略",
    }
}

fn html_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

fn load_thumb_data_uri(vault_root: &Path, key: Option<&str>) -> Option<String> {
    let k = key?;
    let p = thumb_path(vault_root, k);
    let bytes = fs::read(p).ok()?;
    let b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
    Some(format!("data:image/png;base64,{}", b64))
}

pub fn generate_markdown_report(diff: &DiffResult) -> String {
    let empty = HashMap::new();
    generate_markdown_report_with_options(diff, &empty, false)
}

pub fn generate_markdown_report_with_options(
    diff: &DiffResult,
    annotations_map: &HashMap<(String, String), Vec<AssetAnnotation>>,
    only_rejected: bool,
) -> String {
    let now = Local::now().format("%Y-%m-%d %H:%M:%S");
    let from_label = diff
        .from_revision
        .as_ref()
        .map(|r| format!("r{:03}", r.seq_no))
        .unwrap_or_else(|| "初始空库".into());
    let to_label = format!("r{:03}", diff.to_revision.seq_no);

    let title = if only_rejected {
        format!("# ArtVault 美术返修工单 — {}\n\n", diff.project_name)
    } else {
        format!("# ArtVault 美术资源变更报告 — {}\n\n", diff.project_name)
    };
    let mut md = String::new();
    md.push_str(&title);
    md.push_str(&format!("- **对比区间**: `{}` → `{}`\n", from_label, to_label));
    if !diff.to_revision.note.is_empty() {
        md.push_str(&format!("- **目标版本备注**: {}\n", diff.to_revision.note));
    }
    md.push_str(&format!("- **生成时间**: {}\n", now));
    md.push_str(&format!(
        "- **变更统计**: 共 **{}** 项（新增 {} / 修改 {} / 重命名 {} / 删除 {}），其中尺寸变动 **{}** 项，规范告警 **{}** 项\n",
        diff.stats.total,
        diff.stats.added,
        diff.stats.modified,
        diff.stats.renamed,
        diff.stats.deleted,
        diff.stats.dimension_changed,
        diff.stats.with_lint_warnings
    ));
    md.push_str(&format!(
        "- **审核进度**: 待审 {} / 已打回 {} / 已放行 {} / 已同步 {} / 已忽略 {}\n\n",
        diff.stats.review_progress.pending,
        diff.stats.review_progress.rejected,
        diff.stats.review_progress.approved,
        diff.stats.review_progress.synced,
        diff.stats.review_progress.ignored
    ));

    let dim_items: Vec<_> = diff.items.iter().filter(|i| i.dimension_changed).collect();
    if !dim_items.is_empty() {
        md.push_str("## ⚠ 尺寸变动清单（重点关注 UI 布局）\n\n");
        md.push_str("| 文件路径 | 旧尺寸 | 新尺寸 | 状态 |\n|---|---|---|---|\n");
        for item in dim_items {
            let old_dim = item
                .old_meta
                .as_ref()
                .and_then(|m| m.image.as_ref())
                .map(|i| format!("{}×{}", i.width, i.height))
                .unwrap_or_else(|| "-".into());
            let new_dim = item
                .new_meta
                .as_ref()
                .and_then(|m| m.image.as_ref())
                .map(|i| format!("{}×{}", i.width, i.height))
                .unwrap_or_else(|| "-".into());
            md.push_str(&format!(
                "| `{}` | {} | **{}** | {} |\n",
                item.rel_path,
                old_dim,
                new_dim,
                status_label(item.review_status)
            ));
        }
        md.push('\n');
    }

    md.push_str("## 完整变更明细\n\n");
    md.push_str("| 类型 | 相对路径 | 尺寸变化 | 体积 | 规范告警 | 状态 | 备注 |\n|---|---|---|---|---|---|---|\n");
    for item in &diff.items {
        let path_cell = match &item.old_path {
            Some(op) => format!("`{}` → `{}`", op, item.rel_path),
            None => format!("`{}`", item.rel_path),
        };
        let old_dim = item
            .old_meta
            .as_ref()
            .and_then(|m| m.image.as_ref())
            .map(|i| format!("{}×{}", i.width, i.height));
        let new_dim = item
            .new_meta
            .as_ref()
            .and_then(|m| m.image.as_ref())
            .map(|i| format!("{}×{}", i.width, i.height));
        let dim_cell = match (old_dim, new_dim) {
            (Some(o), Some(n)) if o != n => format!("**{} → {}** ⚠", o, n),
            (Some(_), Some(n)) => n,
            (None, Some(n)) => n,
            (Some(o), None) => format!("~~{}~~", o),
            _ => "-".into(),
        };
        let size_cell = match (item.old_size, item.new_size) {
            (Some(o), Some(n)) if o != n => format!("{} → {}", format_bytes(o), format_bytes(n)),
            (_, Some(n)) => format_bytes(n),
            (Some(o), None) => format_bytes(o),
            _ => "-".into(),
        };
        let lint_cell = if item.lint_warnings.is_empty() {
            "通过".into()
        } else {
            item.lint_warnings
                .iter()
                .map(|w| w.message.clone())
                .collect::<Vec<_>>()
                .join("; ")
        };
        let mut notes = Vec::new();
        if !item.human_note.is_empty() {
            notes.push(format!("审: {}", item.human_note));
        }
        if !item.consumer_note.is_empty() {
            notes.push(format!("同步: {}", item.consumer_note));
        }
        if item.new_storage_state == Some(StorageState::MetadataOnly) {
            notes.push("仅元数据".into());
        }
        if let Some(anns) = annotations_map.get(&(item.rel_path.clone(), item.content_fingerprint.clone())) {
            let ann_str: Vec<String> = anns
                .iter()
                .map(|a| format!("#{}{}", a.seq_no, if a.resolved { "[已修]" } else { "" }) + ": " + &a.comment)
                .collect();
            if !ann_str.is_empty() {
                notes.push(format!("批注: {}", ann_str.join("；")));
            }
        }
        let note_cell = if notes.is_empty() {
            "-".into()
        } else {
            notes.join(" / ").replace('|', "\\|")
        };

        md.push_str(&format!(
            "| {} | {} | {} | {} | {} | {} | {} |\n",
            change_label(item.change_type),
            path_cell,
            dim_cell,
            size_cell,
            lint_cell.replace('|', "\\|"),
            status_label(item.review_status),
            note_cell
        ));
    }

    md
}

pub fn generate_html_report(vault_root: &Path, diff: &DiffResult) -> String {
    let empty = HashMap::new();
    generate_html_report_with_options(vault_root, diff, &empty, false)
}

pub fn generate_html_report_with_options(
    vault_root: &Path,
    diff: &DiffResult,
    annotations_map: &HashMap<(String, String), Vec<AssetAnnotation>>,
    only_rejected: bool,
) -> String {
    let now = Local::now().format("%Y-%m-%d %H:%M:%S");
    let from_label = diff
        .from_revision
        .as_ref()
        .map(|r| format!("r{:03}", r.seq_no))
        .unwrap_or_else(|| "初始空库".into());
    let to_label = format!("r{:03}", diff.to_revision.seq_no);

    let mut cards = String::new();
    for item in &diff.items {
        let old_uri = load_thumb_data_uri(vault_root, item.old_thumb_key.as_deref());
        let new_uri = load_thumb_data_uri(vault_root, item.new_thumb_key.as_deref());
        let ct_class = item.change_type.as_str();
        let st_class = item.review_status.as_str();
        let has_lint = if !item.lint_warnings.is_empty() { "1" } else { "0" };
        let dim_flag = if item.dimension_changed { "1" } else { "0" };

        let old_dim = item
            .old_meta
            .as_ref()
            .and_then(|m| m.image.as_ref())
            .map(|i| format!("{}×{}", i.width, i.height));
        let new_dim = item
            .new_meta
            .as_ref()
            .and_then(|m| m.image.as_ref())
            .map(|i| format!("{}×{}", i.width, i.height));
        let dim_html = match (old_dim, new_dim) {
            (Some(o), Some(n)) if item.dimension_changed => {
                format!(r#"<span class="badge dim-warn">⚠ 尺寸变化: {} → {}</span>"#, o, n)
            }
            (_, Some(n)) => format!(r#"<span class="badge muted">{}</span>"#, n),
            (Some(o), None) => format!(r#"<span class="badge muted">原尺寸 {}</span>"#, o),
            _ => String::new(),
        };

        let thumbs_html = match (old_uri, new_uri) {
            (Some(o), Some(n)) if item.change_type == ChangeType::Modified => format!(
                r#"<div class="thumb-pair">
                    <figure><div class="checker"><img src="{}" alt="old"/></div><figcaption>旧版</figcaption></figure>
                    <div class="arrow">→</div>
                    <figure><div class="checker"><img src="{}" alt="new"/></div><figcaption>新版</figcaption></figure>
                </div>"#,
                o, n
            ),
            (_, Some(n)) => format!(
                r#"<div class="thumb-single"><div class="checker"><img src="{}" alt="new"/></div></div>"#,
                n
            ),
            (Some(o), None) => format!(
                r#"<div class="thumb-single deleted-img"><div class="checker"><img src="{}" alt="old"/></div></div>"#,
                o
            ),
            _ => r#"<div class="thumb-placeholder">非图片 / 仅元数据</div>"#.to_string(),
        };

        let lint_html = if item.lint_warnings.is_empty() {
            String::new()
        } else {
            let items_li: String = item
                .lint_warnings
                .iter()
                .map(|w| format!("<li>{}</li>", html_escape(&w.message)))
                .collect();
            format!(r#"<ul class="lint-list">{}</ul>"#, items_li)
        };

        let path_html = match &item.old_path {
            Some(op) => format!(
                r#"<div class="path"><span class="old-path">{}</span> → <strong>{}</strong></div>"#,
                html_escape(op),
                html_escape(&item.rel_path)
            ),
            None => format!(r#"<div class="path"><strong>{}</strong></div>"#, html_escape(&item.rel_path)),
        };

        let mut notes_html = String::new();
        if !item.human_note.is_empty() {
            notes_html.push_str(&format!(
                r#"<div class="note"><strong>审核备注：</strong>{}</div>"#,
                html_escape(&item.human_note)
            ));
        }
        if !item.consumer_note.is_empty() {
            notes_html.push_str(&format!(
                r#"<div class="note sync"><strong>同步记录：</strong>{}</div>"#,
                html_escape(&item.consumer_note)
            ));
        }
        if let Some(anns) = annotations_map.get(&(item.rel_path.clone(), item.content_fingerprint.clone())) {
            if !anns.is_empty() {
                let lis: String = anns
                    .iter()
                    .map(|a| {
                        format!(
                            r#"<li class="{cls}"><strong>#{seq}</strong> {msg}</li>"#,
                            cls = if a.resolved { "resolved" } else { "" },
                            seq = a.seq_no,
                            msg = html_escape(&a.comment)
                        )
                    })
                    .collect();
                notes_html.push_str(&format!(
                    r#"<div class="note ann"><strong>画布批注：</strong><ul>{}</ul></div>"#,
                    lis
                ));
            }
        }

        let size_str = match (item.old_size, item.new_size) {
            (Some(o), Some(n)) if o != n => format!("{} → {}", format_bytes(o), format_bytes(n)),
            (_, Some(n)) => format_bytes(n),
            (Some(o), None) => format_bytes(o),
            _ => "-".into(),
        };

        cards.push_str(&format!(
            r#"<article class="card" data-type="{ct}" data-status="{st}" data-dim="{dim}" data-lint="{lint}">
                <div class="card-head">
                    <span class="badge type-{ct}">{ct_label}</span>
                    <span class="badge status-{st}">{st_label}</span>
                    {dim_html}
                    <span class="size">{size}</span>
                </div>
                {path_html}
                {thumbs_html}
                {lint_html}
                {notes_html}
            </article>"#,
            ct = ct_class,
            st = st_class,
            dim = dim_flag,
            lint = has_lint,
            ct_label = change_label(item.change_type),
            st_label = status_label(item.review_status),
            dim_html = dim_html,
            size = size_str,
            path_html = path_html,
            thumbs_html = thumbs_html,
            lint_html = lint_html,
            notes_html = notes_html,
        ));
    }

    format!(
        r#"<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>ArtVault 变更报告 - {project} ({from} → {to})</title>
<style>
  :root {{ --bg:#0d0f14; --surface:#151923; --elev:#1d2230; --border:#272e40; --text:#eef1f7; --muted:#8e98ad; }}
  * {{ box-sizing:border-box; }}
  body {{ margin:0; padding:28px; background:var(--bg); color:var(--text); font-family:"Segoe UI","Microsoft YaHei UI",system-ui,sans-serif; }}
  .wrap {{ max-width:1360px; margin:0 auto; }}
  header {{ display:flex; flex-wrap:wrap; justify-content:space-between; align-items:flex-end; gap:16px; border-bottom:1px solid var(--border); padding-bottom:18px; margin-bottom:20px; }}
  h1 {{ margin:0 0 6px 0; font-size:22px; }}
  .meta {{ color:var(--muted); font-size:13px; }}
  .kpis {{ display:grid; grid-template-columns:repeat(auto-fit,minmax(130px,1fr)); gap:10px; margin-bottom:18px; }}
  .kpi {{ background:var(--surface); border:1px solid var(--border); border-radius:10px; padding:12px 14px; }}
  .kpi .num {{ font-size:22px; font-weight:700; }}
  .kpi .lbl {{ font-size:12px; color:var(--muted); margin-top:2px; }}
  .filters {{ display:flex; flex-wrap:wrap; gap:8px; margin-bottom:18px; }}
  .filters button {{ background:var(--surface); color:var(--text); border:1px solid var(--border); border-radius:8px; padding:6px 12px; font-size:13px; cursor:pointer; }}
  .filters button.active {{ background:#4f46e5; border-color:#6366f1; }}
  .grid {{ display:grid; grid-template-columns:repeat(auto-fill,minmax(360px,1fr)); gap:14px; }}
  .card {{ background:var(--surface); border:1px solid var(--border); border-radius:12px; padding:14px; display:flex; flex-direction:column; gap:10px; }}
  .card.hidden {{ display:none; }}
  .card-head {{ display:flex; flex-wrap:wrap; align-items:center; gap:6px; }}
  .size {{ margin-left:auto; font-size:12px; color:var(--muted); }}
  .badge {{ font-size:11px; padding:2px 8px; border-radius:999px; font-weight:600; }}
  .type-added {{ background:#064e3b; color:#6ee7b7; }}
  .type-modified {{ background:#451a03; color:#fcd34d; }}
  .type-deleted {{ background:#450a0a; color:#fca5a5; }}
  .type-renamed {{ background:#1e1b4b; color:#a5b4fc; }}
  .status-pending {{ background:#272e40; color:#cbd5e1; }}
  .status-approved {{ background:#172554; color:#93c5fd; }}
  .status-rejected {{ background:#4c0519; color:#fda4af; }}
  .status-synced {{ background:#052e16; color:#86efac; }}
  .status-ignored {{ background:#27272a; color:#a1a1aa; }}
  .note.ann {{ border-left:3px solid #f43f5e; }}
  .note.ann ul {{ margin:4px 0 0 0; padding-left:16px; }}
  .note.ann li.resolved {{ opacity:0.55; text-decoration:line-through; }}
  .dim-warn {{ background:#7f1d1d; color:#fecaca; }}
  .muted {{ background:var(--elev); color:var(--muted); }}
  .path {{ font-family:Consolas,monospace; font-size:12.5px; word-break:break-all; color:#dbeafe; }}
  .old-path {{ color:var(--muted); text-decoration:line-through; }}
  .checker {{ background-color:#20242e; background-image:linear-gradient(45deg,#2b303d 25%,transparent 25%),linear-gradient(-45deg,#2b303d 25%,transparent 25%),linear-gradient(45deg,transparent 75%,#2b303d 75%),linear-gradient(-45deg,transparent 75%,#2b303d 75%); background-size:14px 14px; background-position:0 0,0 7px,7px -7px,-7px 0; border-radius:8px; padding:8px; display:flex; align-items:center; justify-content:center; min-height:110px; max-height:180px; overflow:hidden; border:1px solid var(--border); }}
  .checker img {{ max-width:100%; max-height:156px; object-fit:contain; }}
  .thumb-pair {{ display:grid; grid-template-columns:1fr auto 1fr; align-items:center; gap:8px; }}
  .thumb-pair figure {{ margin:0; text-align:center; }}
  .thumb-pair figcaption {{ font-size:11px; color:var(--muted); margin-top:4px; }}
  .arrow {{ color:var(--muted); font-weight:700; }}
  .deleted-img img {{ opacity:.65; }}
  .thumb-placeholder {{ background:var(--elev); border:1px dashed var(--border); border-radius:8px; padding:20px; text-align:center; color:var(--muted); font-size:12px; }}
  .lint-list {{ margin:0; padding-left:18px; font-size:12px; color:#fcd34d; }}
  .note {{ font-size:12px; background:var(--elev); padding:6px 10px; border-radius:6px; color:#cbd5e1; }}
  .note.sync {{ border-left:3px solid #22c55e; }}
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div>
      <h1>{doc_title} — {project}</h1>
      <div class="meta">对比区间：<strong>{from} → {to}</strong>　|　生成时间：{now}　{rev_note}</div>
    </div>
  </header>
  <section class="kpis">
    <div class="kpi"><div class="num">{total}</div><div class="lbl">变更总数</div></div>
    <div class="kpi"><div class="num" style="color:#6ee7b7">+{added}</div><div class="lbl">新增</div></div>
    <div class="kpi"><div class="num" style="color:#fcd34d">~{modified}</div><div class="lbl">修改</div></div>
    <div class="kpi"><div class="num" style="color:#a5b4fc">⇄{renamed}</div><div class="lbl">重命名/移动</div></div>
    <div class="kpi"><div class="num" style="color:#fca5a5">-{deleted}</div><div class="lbl">删除</div></div>
    <div class="kpi"><div class="num" style="color:#f87171">{dim_cnt}</div><div class="lbl">尺寸变动 ⚠</div></div>
    <div class="kpi"><div class="num" style="color:#fbbf24">{lint_cnt}</div><div class="lbl">规范告警</div></div>
  </section>
  <nav class="filters">
    <button class="active" onclick="filterCards('all', this)">全部 ({total})</button>
    <button onclick="filterCards('added', this)">新增 ({added})</button>
    <button onclick="filterCards('modified', this)">修改 ({modified})</button>
    <button onclick="filterCards('renamed', this)">重命名 ({renamed})</button>
    <button onclick="filterCards('deleted', this)">删除 ({deleted})</button>
    <button onclick="filterCards('dim', this)">⚠ 尺寸变化 ({dim_cnt})</button>
    <button onclick="filterCards('lint', this)">规范告警 ({lint_cnt})</button>
  </nav>
  <main class="grid" id="cards">
    {cards}
  </main>
</div>
<script>
function filterCards(mode, btn) {{
  document.querySelectorAll('.filters button').forEach(b => b.classList.remove('active'));
  btn.classList.add('active');
  document.querySelectorAll('#cards .card').forEach(el => {{
    let show = true;
    if (mode === 'dim') show = el.dataset.dim === '1';
    else if (mode === 'lint') show = el.dataset.lint === '1';
    else if (mode !== 'all') show = el.dataset.type === mode;
    el.classList.toggle('hidden', !show);
  }});
}}
</script>
</body>
</html>"#,
        project = html_escape(&diff.project_name),
        doc_title = if only_rejected { "ArtVault 美术返修工单" } else { "ArtVault 美术资源变更报告" },
        from = from_label,
        to = to_label,
        now = now,
        rev_note = if diff.to_revision.note.is_empty() {
            String::new()
        } else {
            format!("|　版本备注：{}", html_escape(&diff.to_revision.note))
        },
        total = diff.stats.total,
        added = diff.stats.added,
        modified = diff.stats.modified,
        renamed = diff.stats.renamed,
        deleted = diff.stats.deleted,
        dim_cnt = diff.stats.dimension_changed,
        lint_cnt = diff.stats.with_lint_warnings,
        cards = cards
    )
}

pub fn write_report_file(
    vault_root: &Path,
    diff: &DiffResult,
    format: &str,
    output_path: &Path,
) -> Result<String> {
    let empty = HashMap::new();
    write_report_file_with_options(vault_root, diff, &empty, format, output_path, false)
}

pub fn write_report_file_with_options(
    vault_root: &Path,
    diff: &DiffResult,
    annotations_map: &HashMap<(String, String), Vec<AssetAnnotation>>,
    format: &str,
    output_path: &Path,
    only_rejected: bool,
) -> Result<String> {
    if let Some(parent) = output_path.parent() {
        fs::create_dir_all(parent)?;
    }
    let content = match format.to_lowercase().as_str() {
        "md" | "markdown" => {
            generate_markdown_report_with_options(diff, annotations_map, only_rejected)
        }
        _ => generate_html_report_with_options(vault_root, diff, annotations_map, only_rejected),
    };
    fs::write(output_path, content)?;
    Ok(output_path.to_string_lossy().to_string())
}
