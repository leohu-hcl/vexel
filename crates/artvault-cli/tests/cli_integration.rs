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
