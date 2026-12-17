use std::path::Path;
use std::process::Command;

use image::{Rgba, RgbaImage};
use serde_json::Value;
use tempfile::tempdir;

fn write_png(path: &Path, w: u32, h: u32, rgba: [u8; 4]) {
    if let Some(p) = path.parent() {
        std::fs::create_dir_all(p).unwrap();
    }
    let mut img = RgbaImage::new(w, h);
    for px in img.pixels_mut() {
        *px = Rgba(rgba);
    }
    img.save(path).unwrap();
}

fn run_cli(vault: &Path, args: &[&str]) -> Value {
    let bin = env!("CARGO_BIN_EXE_artvault-cli");
    let out = Command::new(bin)
        .arg("--vault")
        .arg(vault)
        .arg("--json")
        .args(args)
        .output()
        .expect("failed to execute artvault-cli");
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(
        out.status.success(),
        "CLI failed ({:?}):\nstdout: {}\nstderr: {}",
        args,
        stdout,
        stderr
    );
    serde_json::from_str(&stdout).unwrap_or_else(|e| {
        panic!("Invalid JSON output for {:?}: {}\nraw:\n{}", args, e, stdout)
    })
}

#[test]
fn cli_full_agent_skill_workflow() {
    let vault = tempdir().unwrap();
    let nas = tempdir().unwrap();
    let stage = tempdir().unwrap();

    write_png(&nas.path().join("界面/按钮_购买.png"), 128, 48, [220, 60, 60, 255]);
    write_png(&nas.path().join("界面/图标_钻石.png"), 64, 64, [60, 180, 255, 255]);

    // 1. Add project
    let proj = run_cli(
        vault.path(),
        &[
            "project",
            "add",
            "--name",
            "示例项目测试",
            "--source",
            &nas.path().to_string_lossy(),
        ],
    );
    assert_eq!(proj["name"], "示例项目测试");

    // 2. Disable stability wait via direct VaultEngine for instant test ingest
    {
        let eng = artvault_core::VaultEngine::open(vault.path()).unwrap();
        let mut p = eng.get_project("示例项目测试").unwrap();
        p.config.stability_window_secs = 0;
        eng.update_project(&p.id, &p.name, &p.source_path, p.config).unwrap();
    }

    // 3. Scan & Ingest r001
    let scan1 = run_cli(vault.path(), &["scan", "--project", "示例项目测试"]);
    assert_eq!(scan1["has_changes"], true);
    assert_eq!(scan1["added"], 2);

    let ing1 = run_cli(
        vault.path(),
        &["ingest", "--project", "示例项目测试", "--note", "首版"],
    );
    assert_eq!(ing1["created"], true);
    assert_eq!(ing1["revision"]["seq_no"], 1);

    // 4. Modify asset for r002
    write_png(&nas.path().join("界面/按钮_购买.png"), 130, 50, [40, 210, 90, 255]);
    let ing2 = run_cli(
        vault.path(),
        &["ingest", "--project", "示例项目测试", "--note", "按钮尺寸加大", "--strict"],
    );
    assert_eq!(ing2["revision"]["seq_no"], 2);

    // 5. Human approves via CLI/GUI
    let rev_approve = run_cli(
        vault.path(),
        &[
            "review",
            "set",
            "--project",
            "示例项目测试",
            "--path",
            "界面/按钮_购买.png",
            "--status",
            "approved",
            "--human-note",
            "九宫格按钮，请保留切片参数",
            "--by",
            "human",
        ],
    );
    assert_eq!(rev_approve["status"], "approved");

    // 6. Agent queries approved diffs baseline -> latest
    let diff = run_cli(
        vault.path(),
        &[
            "diff",
            "--project",
            "示例项目测试",
            "--from",
            "baseline",
            "--to",
            "latest",
            "--status",
            "approved",
        ],
    );
    assert_eq!(diff["items"].as_array().unwrap().len(), 1);
    assert_eq!(diff["items"][0]["dimension_changed"], true);
    assert_eq!(diff["items"][0]["human_note"], "九宫格按钮，请保留切片参数");

    // 7. Agent exports approved files to staging
    let exp = run_cli(
        vault.path(),
        &[
            "export",
            "--project",
            "示例项目测试",
            "--from",
            "baseline",
            "--rev",
            "latest",
            "--status",
            "approved",
            "--out",
            &stage.path().to_string_lossy(),
        ],
    );
    assert_eq!(exp["exported"].as_array().unwrap().len(), 1);
    assert!(stage.path().join("界面/按钮_购买.png").exists());

    // 8. Agent writes back synced status & Unity destination path
    let synced = run_cli(
        vault.path(),
        &[
            "review",
            "set",
            "--project",
            "示例项目测试",
            "--path",
            "界面/按钮_购买.png",
            "--status",
            "synced",
            "--consumer-note",
            "Assets/UI/Shop/btn_buy.png",
            "--by",
            "agent",
        ],
    );
    assert_eq!(synced["status"], "synced");
    assert_eq!(synced["consumer_note"], "Assets/UI/Shop/btn_buy.png");

    // 9. Advance baseline to r002
    let bl = run_cli(
        vault.path(),
        &["baseline", "set", "--project", "示例项目测试", "--rev", "latest"],
    );
    assert_eq!(bl["baseline_seq"], 2);
}

#[test]
fn cli_dir_review_prepare_commit_and_reexport_workflow() {
    let vault = tempdir().unwrap();
    let nas = tempdir().unwrap();
    let ws = tempdir().unwrap();
    let report_out = tempdir().unwrap();

    // Reference mockup + 0px-touching slice + typo slice
    write_png(&nas.path().join("UI/mod_a/页面效果图.png"), 400, 600, [30, 40, 60, 255]);
    {
        let mut icon = RgbaImage::from_pixel(64, 64, Rgba([0, 0, 0, 0]));
        for y in 0..50 {
            for x in 0..50 {
                icon.put_pixel(x, y, Rgba([255, 180, 50, 255]));
            }
        }
        let p = nas.path().join("UI/mod_a/mod_icon_sakula.png");
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        icon.save(p).unwrap();
    }

    run_cli(
        vault.path(),
        &["project", "add", "--name", "目录审核测试", "--source", &nas.path().to_string_lossy()],
    );
    {
        let eng = artvault_core::VaultEngine::open(vault.path()).unwrap();
        let mut p = eng.get_project("目录审核测试").unwrap();
        p.config.stability_window_secs = 0;
        eng.update_project(&p.id, &p.name, &p.source_path, p.config).unwrap();
    }
    run_cli(vault.path(), &["ingest", "--project", "目录审核测试", "--note", "r1"]);

    // 1. Prepare workspace + deterministic precheck
    let prep = run_cli(
        vault.path(),
        &[
            "dir-review",
            "prepare",
            "--project",
            "目录审核测试",
            "--dir",
            "UI/mod_a",
            "--workspace",
            &ws.path().to_string_lossy(),
        ],
    );
    assert_eq!(prep["total_refs"], 1);
    assert_eq!(prep["total_slices"], 1);
    // Default standard checks naming typos (sakula -> sakura) while 0px edge clipping is off by default
    assert_eq!(prep["deterministic_issues"].as_array().unwrap().len(), 1);
    assert_eq!(prep["deterministic_issues"][0]["category"], "naming_typo");
    assert!(ws.path().join("UI/mod_a/mod_icon_sakula.png").is_file());
    assert!(ws.path().join("MANIFEST.json").is_file());

    // 2. Commit structured AI findings + auto merge deterministic + export HTML & annotated PNGs
    let input_json = vault.path().join("agent_findings.json");
    std::fs::write(
        &input_json,
        serde_json::json!({
            "tool": "antigravity",
            "model": "gemini-4-neon",
            "summary": "发现 1 项漏切底板，合并 2 项程序实测 P1",
            "issues": [
                {
                    "severity": "p0",
                    "category": "missing_slice",
                    "module_path": "UI/mod_a",
                    "target_path": "",
                    "reference_path": "UI/mod_a/页面效果图.png",
                    "title": "缺少主弹窗底板切图",
                    "detail": "效果图中央底板未切出",
                    "fix_action": "请补切弹窗底板 PNG",
                    "reference_boxes": [{"x": 0.1, "y": 0.2, "w": 0.8, "h": 0.5, "label": "缺底板"}]
                }
            ],
            "items": [
                {
                    "rel_path": "UI/mod_a/mod_icon_sakula.png",
                    "verdict": "needs_review",
                    "risk": "medium",
                    "summary": "0px 贴边且拼写笔误",
                    "findings": ["sakula -> sakura"]
                }
            ]
        })
        .to_string(),
    )
    .unwrap();

    let committed = run_cli(
        vault.path(),
        &[
            "dir-review",
            "commit",
            "--project",
            "目录审核测试",
            "--dir",
            "UI/mod_a",
            "--input",
            &input_json.to_string_lossy(),
            "--out",
            &report_out.path().to_string_lossy(),
        ],
    );
    assert_eq!(committed["p0_count"], 1);
    assert_eq!(committed["p1_count"], 1);
    assert!(report_out.path().join("report.html").is_file());
    let html_body = std::fs::read_to_string(report_out.path().join("report.html")).unwrap();
    assert!(html_body.contains("addEventListener('wheel'"));
    assert!(report_out.path().join("report.md").is_file());
    assert!(report_out.path().join("report.json").is_file());

    // 3. Reexport after unchecking P1 issues
    let review_id = committed["record"]["id"].as_i64().unwrap();
    let mut issues: Vec<Value> = committed["record"]["issues"].as_array().unwrap().clone();
    for iss in &mut issues {
        if iss["severity"] == "p1" {
            iss["included"] = Value::Bool(false);
        }
    }
    let triaged_json = vault.path().join("triaged.json");
    std::fs::write(&triaged_json, serde_json::to_string_pretty(&issues).unwrap()).unwrap();
    let reexp = run_cli(
        vault.path(),
        &[
            "dir-review",
            "reexport",
            "--review-id",
            &review_id.to_string(),
            "--input",
            &triaged_json.to_string_lossy(),
        ],
    );
    assert_eq!(reexp["bundle"]["p0_count"], 1);
    assert_eq!(reexp["bundle"]["p1_count"], 0);
}
