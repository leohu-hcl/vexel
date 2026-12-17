const { react: React, uiKit } = window.__VEXEL_SHARED__;
const { createElement: h, useCallback, useEffect, useState } = React;
const { Button, Input, StatusPill } = uiKit;

function makeVirtualAsset(pluginId, workspaceId, relPath, cacheRelPath, sizeBytes, rev) {
  return {
    assetRef: {
      workspaceId,
      relPath,
      revisionId: rev,
      locator: { kind: "virtual", pluginId, uri: cacheRelPath },
    },
    kind: "image",
    mimeType: "image/png",
    sizeBytes,
    modifiedMs: Date.now(),
    metadataOnly: false,
  };
}

function makeGitBridgeView(ctx) {
  return function GitBridgeView({ workspace }) {
    const defaultRepo =
      workspace && typeof workspace.settings?.rootPath === "string"
        ? workspace.settings.rootPath
        : "";
    const [repoPath, setRepoPath] = useState(defaultRepo);
    const [branch, setBranch] = useState("");
    const [commits, setCommits] = useState([]);
    const [fromRev, setFromRev] = useState("");
    const [toRev, setToRev] = useState("");
    const [diffItems, setDiffItems] = useState([]);
    const [onlyImages, setOnlyImages] = useState(false);
    const [pingInfo, setPingInfo] = useState(null);
    const [busy, setBusy] = useState(false);

    useEffect(() => {
      if (!repoPath && defaultRepo) setRepoPath(defaultRepo);
    }, [defaultRepo]);

    const loadCommits = useCallback(async (targetRepo) => {
      const r = (targetRepo ?? repoPath).trim();
      if (!r) return;
      setBusy(true);
      try {
        const ping = await ctx.host.call("rpc", "git.ping", {});
        setPingInfo(ping);
        const res = await ctx.host.call("rpc", "git.listCommits", { repoPath: r, limit: 30 });
        setBranch(res.branch || "");
        setCommits(res.commits || []);
        if (res.commits && res.commits.length >= 2) {
          setToRev(res.commits[0].hash);
          setFromRev(res.commits[1].hash);
        }
        ctx.host.toast("success", `Git Sidecar 已连接分支 ${res.branch}（PID ${ping.pid}）`);
      } catch (err) {
        ctx.host.toast("error", `连接 Git 仓库失败: ${String(err)}`);
      } finally {
        setBusy(false);
      }
    }, [repoPath]);

    const runDiff = useCallback(async () => {
      if (!repoPath.trim() || !fromRev || !toRev) return;
      setBusy(true);
      try {
        const res = await ctx.host.call("rpc", "git.diffCommits", {
          repoPath: repoPath.trim(),
          fromRev,
          toRev,
        });
        setDiffItems(res.items || []);
      } catch (err) {
        ctx.host.toast("error", `计算 Git Diff 失败: ${String(err)}`);
      } finally {
        setBusy(false);
      }
    }, [repoPath, fromRev, toRev]);

    useEffect(() => {
      if (fromRev && toRev) void runDiff();
    }, [fromRev, toRev, runDiff]);

    const openVisualDiff = async (item) => {
      try {
        let left = null;
        let right = null;
        const wsId = workspace?.id || "git-bridge";
        if (item.change !== "added") {
          const oldPath = item.prevRelPath || item.relPath;
          const mOld = await ctx.host.call("rpc", "git.materializeFile", {
            repoPath: repoPath.trim(),
            rev: fromRev,
            relPath: oldPath,
          });
          left = makeVirtualAsset(ctx.pluginId, wsId, oldPath, mOld.cacheRelPath, mOld.sizeBytes, fromRev.slice(0, 7));
        }
        if (item.change !== "deleted") {
          const mNew = await ctx.host.call("rpc", "git.materializeFile", {
            repoPath: repoPath.trim(),
            rev: toRev,
            relPath: item.relPath,
          });
          right = makeVirtualAsset(ctx.pluginId, wsId, item.relPath, mNew.cacheRelPath, mNew.sizeBytes, toRev.slice(0, 7));
        }
        if (left && right) {
          ctx.host.selection.openCompare({
            left,
            right,
            leftLabel: fromRev.slice(0, 7),
            rightLabel: toRev.slice(0, 7),
            title: `Git: ${item.relPath}`,
          });
        } else if (right || left) {
          ctx.host.selection.openInspect(right || left);
        }
      } catch (err) {
        ctx.host.toast("error", `提取 Git 历史文件失败: ${String(err)}`);
      }
    };

    const pickRepo = async () => {
      const picked = await ctx.host.pickFolder("选择本地 Git 美术仓库根目录");
      if (picked) {
        setRepoPath(picked);
        void loadCommits(picked);
      }
    };

    const visibleItems = onlyImages ? diffItems.filter((i) => i.isImage) : diffItems;

    return h(
      "div",
      { className: "flex-1 min-h-0 flex flex-col bg-vx-ground/92" },
      h(
        "div",
        { className: "h-10 px-4 border-b border-vx-line bg-vx-rail flex items-center justify-between gap-2 shrink-0" },
        h(
          "div",
          { className: "flex items-center gap-2" },
          h("span", { className: "text-[12.5px] font-semibold text-vx-ink" }, "Git 仓库版本桥接"),
          h(StatusPill, { tone: pingInfo ? "approved" : "neutral" }, pingInfo ? `Tier 2 Sidecar PID ${pingInfo.pid}` : "Tier 2 JSON-RPC"),
          branch && h("span", { className: "vx-mono text-[11px] text-vx-ink-soft" }, `branch: ${branch}`),
        ),
        h(
          "label",
          { className: "inline-flex items-center gap-1.5 text-[11.5px] text-vx-ink-soft cursor-pointer" },
          h("input", {
            type: "checkbox",
            checked: onlyImages,
            onChange: (e) => setOnlyImages(e.target.checked),
            className: "accent-vx-studio",
          }),
          "仅看美术图像",
        ),
      ),
      h(
        "div",
        { className: "p-4 flex flex-col gap-3 flex-1 min-h-0 overflow-y-auto" },
        h(
          "div",
          { className: "rounded-[8px] border border-vx-line bg-vx-rail p-3.5 flex flex-wrap items-center gap-2" },
          h(Input, {
            value: repoPath,
            onChange: (e) => setRepoPath(e.target.value),
            placeholder: "输入或选择本地 Git 仓库目录…",
            className: "flex-1 min-w-[260px] vx-mono",
          }),
          h(Button, { size: "sm", variant: "secondary", onClick: () => void pickRepo() }, "选择目录"),
          h(
            Button,
            { size: "sm", variant: "primary", disabled: busy || !repoPath.trim(), onClick: () => void loadCommits() },
            busy ? "读取中…" : "连接 Git 仓库",
          ),
        ),
        commits.length >= 2 &&
          h(
            "div",
            { className: "rounded-[8px] border border-vx-line bg-vx-rail p-3.5 flex flex-wrap items-center gap-2" },
            h("span", { className: "text-[11.5px] text-vx-ink-muted" }, "From:"),
            h(
              "select",
              {
                value: fromRev,
                onChange: (e) => setFromRev(e.target.value),
                className: "flex-1 min-w-[200px] h-7 rounded-[6px] border border-vx-line bg-vx-surface px-2 vx-mono text-[11.5px] text-vx-ink",
              },
              commits.map((c) => h("option", { key: c.hash, value: c.hash }, `${c.shortHash} — ${c.subject}`)),
            ),
            h("span", { className: "text-[11.5px] text-vx-ink-muted" }, "→ To:"),
            h(
              "select",
              {
                value: toRev,
                onChange: (e) => setToRev(e.target.value),
                className: "flex-1 min-w-[200px] h-7 rounded-[6px] border border-vx-line bg-vx-surface px-2 vx-mono text-[11.5px] text-vx-ink",
              },
              commits.map((c) => h("option", { key: c.hash, value: c.hash }, `${c.shortHash} — ${c.subject}`)),
            ),
          ),
        h(
          "div",
          { className: "rounded-[8px] border border-vx-line bg-vx-rail divide-y divide-vx-line overflow-hidden" },
          visibleItems.length === 0
            ? h("div", { className: "p-6 text-center text-[12px] text-vx-ink-muted" }, "连接 Git 仓库并选择两个提交即可查看跨版本变更，点击图像直接进入原生 4 模式视觉 Diff。")
            : visibleItems.map((item) =>
                h(
                  "div",
                  {
                    key: `${item.change}:${item.relPath}`,
                    className: "px-3.5 py-2 flex items-center justify-between gap-2 hover:bg-white/[0.03]",
                  },
                  h(
                    "div",
                    { className: "flex items-center gap-2 min-w-0" },
                    h(
                      StatusPill,
                      {
                        tone:
                          item.change === "added"
                            ? "approved"
                            : item.change === "deleted"
                              ? "rejected"
                              : "pending",
                      },
                      item.change,
                    ),
                    h("span", { className: "vx-mono text-[12px] text-vx-ink truncate" }, item.relPath),
                  ),
                  item.isImage &&
                    h(
                      Button,
                      { size: "sm", variant: "secondary", onClick: () => void openVisualDiff(item) },
                      "原生视觉 Diff",
                    ),
                ),
              ),
        ),
      ),
    );
  };
}

export default {
  activate(ctx) {
    ctx.registerActivityRail({
      id: "ext-git-bridge",
      title: "Git 桥接 (Sidecar)",
      icon: h("span", { className: "vx-mono text-[10px] font-bold" }, "GIT"),
      order: 65,
      renderView: makeGitBridgeView(ctx),
    });

    ctx.registerCommand({
      id: "ext.git-bridge.open",
      title: "打开外部插件：Git 仓库版本桥接 (Tier 2 Sidecar)",
      category: "External Plugin",
      run: () => ctx.host.focusView("ext-git-bridge"),
    });
  },
};
