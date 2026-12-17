use chrono::Utc;
use serde::{Deserialize, Serialize};
use vexel_kernel::ReviewStatus;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportAssetRow {
    pub rel_path: String,
    #[serde(default)]
    pub change: String,
    pub status: ReviewStatus,
    pub size_bytes: u64,
    pub width: Option<u32>,
    pub height: Option<u32>,
    #[serde(default)]
    pub human_note: String,
    #[serde(default)]
    pub consumer_note: String,
    #[serde(default)]
    pub lint_warnings: usize,
    #[serde(default)]
    pub ai_verdict: Option<String>,
}

fn format_bytes(bytes: u64) -> String {
    if bytes < 1024 {
        format!("{bytes} B")
    } else if bytes < 1024 * 1024 {
        format!("{:.1} KB", bytes as f64 / 1024.0)
    } else {
        format!("{:.2} MB", bytes as f64 / (1024.0 * 1024.0))
    }
}

fn status_zh(status: ReviewStatus) -> &'static str {
    match status {
        ReviewStatus::Pending => "待审",
        ReviewStatus::Approved => "已放行",
        ReviewStatus::Rejected => "需返修",
        ReviewStatus::Synced => "已同步",
        ReviewStatus::Ignored => "已忽略",
    }
}

fn status_key(status: ReviewStatus) -> &'static str {
    match status {
        ReviewStatus::Pending => "pending",
        ReviewStatus::Approved => "approved",
        ReviewStatus::Rejected => "rejected",
        ReviewStatus::Synced => "synced",
        ReviewStatus::Ignored => "ignored",
    }
}

fn escape_html(raw: &str) -> String {
    raw.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

fn escape_md_cell(raw: &str) -> String {
    raw.replace('|', "\\|").replace('\n', " ").replace('\r', "")
}

pub fn generate_markdown_report(
    title: &str,
    workspace_name: &str,
    subtitle: &str,
    items: &[ReportAssetRow],
) -> String {
    let now = Utc::now().format("%Y-%m-%d %H:%M:%S UTC");
    let approved = items.iter().filter(|i| i.status == ReviewStatus::Approved).count();
    let rejected = items.iter().filter(|i| i.status == ReviewStatus::Rejected).count();
    let synced = items.iter().filter(|i| i.status == ReviewStatus::Synced).count();
    let pending = items.iter().filter(|i| i.status == ReviewStatus::Pending).count();

    let mut md = String::new();
    md.push_str(&format!("# {title}\n\n"));
    md.push_str(&format!("- **工作区**：`{workspace_name}`\n"));
    if !subtitle.trim().is_empty() {
        md.push_str(&format!("- **范围说明**：{subtitle}\n"));
    }
    md.push_str(&format!("- **生成时间**：{now}\n"));
    md.push_str(&format!(
        "- **门禁汇总**：共 {} 项（已放行 {} / 已同步 {} / 需返修 {} / 待审 {}）\n\n",
        items.len(),
        approved,
        synced,
        rejected,
        pending
    ));

    let rejected_items: Vec<&ReportAssetRow> = items
        .iter()
        .filter(|i| i.status == ReviewStatus::Rejected)
        .collect();
    if !rejected_items.is_empty() {
        md.push_str("## 需返修清单（高优先级）\n\n");
        for item in rejected_items {
            let note = if item.human_note.trim().is_empty() {
                "（未填写返修意见）"
            } else {
                item.human_note.trim()
            };
            md.push_str(&format!("- `{}` — {}\n", item.rel_path, note));
        }
        md.push('\n');
    }

    md.push_str("## 全部资产明细\n\n");
    md.push_str("| 路径 | 变更 | 门禁状态 | 分辨率 | 体积 | Lint | 审核备注 |\n");
    md.push_str("|---|---|---|---|---|---:|---|\n");
    for item in items {
        let dims = match (item.width, item.height) {
            (Some(w), Some(h)) => format!("{w}×{h}"),
            _ => "—".into(),
        };
        let note = if !item.human_note.trim().is_empty() {
            item.human_note.trim().to_string()
        } else {
            item.consumer_note.trim().to_string()
        };
        md.push_str(&format!(
            "| `{}` | {} | {} | {} | {} | {} | {} |\n",
            escape_md_cell(&item.rel_path),
            escape_md_cell(if item.change.is_empty() { "—" } else { &item.change }),
            status_zh(item.status),
            dims,
            format_bytes(item.size_bytes),
            item.lint_warnings,
            escape_md_cell(&note),
        ));
    }

    md
}

pub fn generate_html_report(
    title: &str,
    workspace_name: &str,
    subtitle: &str,
    items: &[ReportAssetRow],
) -> String {
    let now = Utc::now().format("%Y-%m-%d %H:%M UTC").to_string();
    let approved = items.iter().filter(|i| i.status == ReviewStatus::Approved).count();
    let rejected = items.iter().filter(|i| i.status == ReviewStatus::Rejected).count();
    let synced = items.iter().filter(|i| i.status == ReviewStatus::Synced).count();
    let pending = items.iter().filter(|i| i.status == ReviewStatus::Pending).count();

    let mut rows_html = String::new();
    for item in items {
        let skey = status_key(item.status);
        let dims = match (item.width, item.height) {
            (Some(w), Some(h)) => format!("{w}×{h}"),
            _ => "—".into(),
        };
        let note = if !item.human_note.trim().is_empty() {
            item.human_note.trim()
        } else {
            item.consumer_note.trim()
        };
        let ai_badge = item
            .ai_verdict
            .as_deref()
            .filter(|s| !s.is_empty())
            .map(|v| format!("<span class=\"pill pill-ai\">AI: {}</span>", escape_html(v)))
            .unwrap_or_default();

        rows_html.push_str(&format!(
            "<tr data-status=\"{skey}\">\
              <td class=\"mono path\">{}</td>\
              <td class=\"mono muted\">{}</td>\
              <td><span class=\"pill pill-{skey}\">{}</span> {ai_badge}</td>\
              <td class=\"mono num\">{dims}</td>\
              <td class=\"mono num\">{}</td>\
              <td class=\"mono num\">{}</td>\
              <td class=\"note\">{}</td>\
            </tr>\n",
            escape_html(&item.rel_path),
            escape_html(if item.change.is_empty() { "—" } else { &item.change }),
            status_zh(item.status),
            format_bytes(item.size_bytes),
            item.lint_warnings,
            escape_html(note),
        ));
    }

    format!(
        r#"<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>{title_esc} — Vexel 审核报告</title>
<style>
:root {{
  --bg: #09090B; --surface: #0E0E12; --panel: #141417; --line: rgba(255,255,255,0.08);
  --ink: #EDEDEF; --soft: #8F9099; --muted: #5C5D66; --accent: #3B82F6;
  --ok: #34D399; --err: #F87171; --warn: #FBBF24; --sync: #60A5FA;
}}
* {{ box-sizing: border-box; }}
body {{ margin: 0; background: var(--bg); color: var(--ink); font: 13px/1.5 -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif; }}
.wrap {{ max-width: 1200px; margin: 0 auto; padding: 28px 24px 48px; }}
header {{ display: flex; justify-content: space-between; align-items: flex-end; border-bottom: 1px solid var(--line); padding-bottom: 16px; margin-bottom: 20px; gap: 16px; flex-wrap: wrap; }}
h1 {{ margin: 0; font-size: 20px; font-weight: 600; letter-spacing: -0.01em; }}
.meta {{ color: var(--soft); font-size: 12px; margin-top: 6px; }}
.mono {{ font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-variant-numeric: tabular-nums; }}
.num {{ text-align: right; color: var(--soft); white-space: nowrap; }}
.muted {{ color: var(--soft); }}
.kpis {{ display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 10px; margin-bottom: 18px; }}
.kpi {{ background: var(--surface); border: 1px solid var(--line); border-radius: 8px; padding: 12px 14px; }}
.kpi .label {{ font-size: 11px; color: var(--soft); }}
.kpi .val {{ font-size: 22px; font-weight: 600; margin-top: 4px; font-variant-numeric: tabular-nums; }}
.filters {{ display: flex; gap: 6px; margin-bottom: 12px; flex-wrap: wrap; }}
.filters button {{ background: var(--surface); color: var(--soft); border: 1px solid var(--line); border-radius: 6px; padding: 5px 10px; font-size: 12px; cursor: pointer; }}
.filters button.active {{ background: rgba(59,130,246,0.16); color: var(--ink); border-color: rgba(59,130,246,0.45); }}
table {{ width: 100%; border-collapse: collapse; background: var(--surface); border: 1px solid var(--line); border-radius: 8px; overflow: hidden; }}
th, td {{ padding: 8px 10px; border-bottom: 1px solid var(--line); text-align: left; vertical-align: top; }}
th {{ font-size: 11px; color: var(--soft); background: var(--panel); font-weight: 500; }}
tr:last-child td {{ border-bottom: none; }}
.path {{ word-break: break-all; font-size: 12px; }}
.note {{ color: var(--soft); max-width: 340px; word-break: break-word; }}
.pill {{ display: inline-block; padding: 1px 7px; border-radius: 999px; font-size: 11px; border: 1px solid var(--line); white-space: nowrap; }}
.pill-approved {{ color: var(--ok); background: rgba(52,211,153,0.12); border-color: rgba(52,211,153,0.3); }}
.pill-rejected {{ color: var(--err); background: rgba(248,113,113,0.12); border-color: rgba(248,113,113,0.3); }}
.pill-synced {{ color: var(--sync); background: rgba(96,165,250,0.12); border-color: rgba(96,165,250,0.3); }}
.pill-pending {{ color: var(--warn); background: rgba(251,191,36,0.1); border-color: rgba(251,191,36,0.28); }}
.pill-ignored {{ color: var(--muted); background: rgba(255,255,255,0.03); }}
.pill-ai {{ color: #C4B5FD; background: rgba(167,139,250,0.12); border-color: rgba(167,139,250,0.28); margin-left: 4px; }}
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div>
      <h1>{title_esc}</h1>
      <div class="meta">工作区：<span class="mono">{ws_esc}</span>{sub_esc} · 生成于 <span class="mono">{now}</span></div>
    </div>
    <div class="meta mono">Vexel V2 Review Report</div>
  </header>
  <section class="kpis">
    <div class="kpi"><div class="label">全部条目</div><div class="val">{total}</div></div>
    <div class="kpi"><div class="label">已放行</div><div class="val" style="color:var(--ok)">{approved}</div></div>
    <div class="kpi"><div class="label">已同步</div><div class="val" style="color:var(--sync)">{synced}</div></div>
    <div class="kpi"><div class="label">需返修</div><div class="val" style="color:var(--err)">{rejected}</div></div>
    <div class="kpi"><div class="label">待审核</div><div class="val" style="color:var(--warn)">{pending}</div></div>
  </section>
  <div class="filters">
    <button class="active" data-filter="all">全部 ({total})</button>
    <button data-filter="rejected">需返修 ({rejected})</button>
    <button data-filter="approved">已放行 ({approved})</button>
    <button data-filter="synced">已同步 ({synced})</button>
    <button data-filter="pending">待审核 ({pending})</button>
  </div>
  <table>
    <thead>
      <tr><th>资源路径</th><th>变更</th><th>状态</th><th style="text-align:right">尺寸</th><th style="text-align:right">体积</th><th style="text-align:right">Lint</th><th>审核备注</th></tr>
    </thead>
    <tbody>
{rows_html}
    </tbody>
  </table>
</div>
<script>
document.querySelectorAll('.filters button').forEach(btn => {{
  btn.addEventListener('click', () => {{
    document.querySelectorAll('.filters button').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    const f = btn.dataset.filter;
    document.querySelectorAll('tbody tr').forEach(tr => {{
      tr.style.display = (f === 'all' || tr.dataset.status === f) ? '' : 'none';
    }});
  }});
}});
</script>
</body>
</html>"#,
        title_esc = escape_html(title),
        ws_esc = escape_html(workspace_name),
        sub_esc = if subtitle.trim().is_empty() {
            String::new()
        } else {
            format!(" · {}", escape_html(subtitle.trim()))
        },
        now = now,
        total = items.len(),
        approved = approved,
        synced = synced,
        rejected = rejected,
        pending = pending,
        rows_html = rows_html,
    )
}
