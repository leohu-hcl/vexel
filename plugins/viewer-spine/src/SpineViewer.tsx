import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Bone,
  Camera,
  Loader2,
  Pause,
  Play,
  Repeat,
  RotateCcw,
  Sparkles,
} from "lucide-react";
import type { PluginContext, ScopedDirEntry, ViewerProps } from "@vexel/sdk";
import {
  detectSpineVersion,
  loadImageElement,
  loadSpineRuntime,
  parseAtlasTextInfo,
  pickSpineRuntimeChannel,
  resolveSpineBundleFromSiblings,
  type SpineBundleSpec,
  type SpineRuntimeChannel,
} from "./spineRuntime";

type CanvasBg = "checker" | "studio" | "dark" | "light";

const BG_CLASS: Record<CanvasBg, string> = {
  checker: "vx-checkerboard",
  studio: "bg-[#191a1d]",
  dark: "bg-[#050506]",
  light: "bg-[#d4d6dc]",
};

interface SpineEngineRef {
  channel: SpineRuntimeChannel;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  core: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  renderer: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  skeleton: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  skeletonData: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  state: any;
  gl: WebGLRenderingContext;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  textures: any[];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  atlasPages: any[];
  bounds: { x: number; y: number; w: number; h: number };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function setSkeletonToSetupPose(skeleton: any) {
  if (!skeleton) return;
  if (typeof skeleton.setToSetupPose === "function") skeleton.setToSetupPose();
  else if (typeof skeleton.setupPose === "function") skeleton.setupPose();
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function setSkeletonSlotsToSetupPose(skeleton: any) {
  if (!skeleton) return;
  if (typeof skeleton.setSlotsToSetupPose === "function") skeleton.setSlotsToSetupPose();
  else if (typeof skeleton.setupPoseSlots === "function") skeleton.setupPoseSlots();
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function getAnimationTrack(state: any, trackIndex = 0) {
  if (!state) return null;
  if (typeof state.getCurrent === "function") return state.getCurrent(trackIndex);
  if (typeof state.getTrack === "function") return state.getTrack(trackIndex);
  return state.tracks?.[trackIndex] ?? null;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function updateSkeletonWorld(skeleton: any, core: any, channel: SpineRuntimeChannel, delta: number) {
  if (typeof skeleton.update === "function") skeleton.update(delta);
  if (channel === "4.2" || channel === "4.3") {
    skeleton.updateWorldTransform(core.Physics?.update ?? 2);
  } else {
    skeleton.updateWorldTransform();
  }
}

function computeRobustBounds(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  skeleton: any,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  state: any,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  core: any,
  channel: SpineRuntimeChannel,
  animName: string | null,
): { x: number; y: number; w: number; h: number } {
  const offset = new core.Vector2();
  const size = new core.Vector2();
  const temp: number[] = [];
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  const sampleOnce = () => {
    skeleton.getBounds(offset, size, temp);
    if (
      Number.isFinite(offset.x) &&
      Number.isFinite(offset.y) &&
      Number.isFinite(size.x) &&
      Number.isFinite(size.y) &&
      size.x > 0.5 &&
      size.y > 0.5
    ) {
      minX = Math.min(minX, offset.x);
      minY = Math.min(minY, offset.y);
      maxX = Math.max(maxX, offset.x + size.x);
      maxY = Math.max(maxY, offset.y + size.y);
    }
  };

  setSkeletonToSetupPose(skeleton);
  updateSkeletonWorld(skeleton, core, channel, 0);
  sampleOnce();

  if (animName) {
    const anim = skeleton.data.findAnimation(animName);
    if (anim) {
      const dur = Math.max(0.05, anim.duration || 0);
      const track = state.setAnimation(0, animName, true);
      for (const frac of [0, 0.15, 0.35, 0.55, 0.8]) {
        setSkeletonToSetupPose(skeleton);
        if (track) track.trackTime = dur * frac;
        state.apply(skeleton);
        updateSkeletonWorld(skeleton, core, channel, 0);
        sampleOnce();
      }
      setSkeletonToSetupPose(skeleton);
      if (track) track.trackTime = 0;
      state.apply(skeleton);
      updateSkeletonWorld(skeleton, core, channel, 0);
    }
  }

  if (!Number.isFinite(minX) || !Number.isFinite(maxX) || maxX - minX < 2 || maxY - minY < 2) {
    const dw = skeleton.data?.width || 512;
    const dh = skeleton.data?.height || 512;
    const dx = skeleton.data?.x ?? -dw / 2;
    const dy = skeleton.data?.y ?? -dh / 2;
    return { x: dx, y: dy, w: Math.max(64, dw), h: Math.max(64, dh) };
  }
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}

export function SpineViewer({ ctx, asset, streamUrl }: ViewerProps & { ctx: PluginContext }) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const engineRef = useRef<SpineEngineRef | null>(null);
  const rafRef = useRef<number | null>(null);

  const [bundle, setBundle] = useState<SpineBundleSpec | null>(null);
  const [bundleError, setBundleError] = useState<string | null>(null);
  const [useAltSkeleton, setUseAltSkeleton] = useState(false);

  const [bg, setBg] = useState<CanvasBg>("checker");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [detectedVersion, setDetectedVersion] = useState<string | null>(null);
  const [runtimeChannel, setRuntimeChannel] = useState<SpineRuntimeChannel | null>(null);

  const [animations, setAnimations] = useState<{ name: string; duration: number }[]>([]);
  const [skins, setSkins] = useState<string[]>([]);
  const [activeAnim, setActiveAnim] = useState("");
  const [activeSkin, setActiveSkin] = useState("default");
  const [playing, setPlaying] = useState(true);
  const [loop, setLoop] = useState(true);
  const [speed, setSpeed] = useState(1);
  const [showDebug, setShowDebug] = useState(false);
  const [pma, setPma] = useState(false);
  const [curTime, setCurTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);

  const playRef = useRef(playing);
  playRef.current = playing;
  const speedRef = useRef(speed);
  speedRef.current = speed;
  const debugRef = useRef(showDebug);
  debugRef.current = showDebug;
  const pmaRef = useRef(pma);
  pmaRef.current = pma;
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const panRef = useRef(pan);
  panRef.current = pan;
  const dragOriginRef = useRef({ x: 0, y: 0, px: 0, py: 0 });

  // Discover sibling .atlas / .skel / .json / .png in the same workspace folder
  useEffect(() => {
    let alive = true;
    setBundle(null);
    setBundleError(null);
    setUseAltSkeleton(false);
    setZoom(1);
    setPan({ x: 0, y: 0 });

    const rel = asset.assetRef.relPath;
    const parentDir = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";

    ctx.host
      .call<ScopedDirEntry[]>("fs", "listDir", {
        workspaceId: asset.assetRef.workspaceId,
        relPath: parentDir,
      })
      .then((siblings) => {
        if (!alive) return;
        const resolved = resolveSpineBundleFromSiblings(asset, siblings, streamUrl);
        if (!resolved) {
          setBundleError("同目录未找到成对的 .atlas 图集与 .skel / .json 骨骼文件");
        } else {
          setBundle(resolved);
        }
      })
      .catch((err) => {
        if (alive) setBundleError(`读取同目录 Spine 套件失败: ${String(err)}`);
      });

    return () => {
      alive = false;
    };
  }, [asset, ctx, streamUrl]);

  const activeSkeletonUrl =
    useAltSkeleton && bundle?.altSkeleton ? bundle.altSkeleton.url : bundle?.skeletonUrl ?? "";
  const activeSkeletonFormat =
    useAltSkeleton && bundle?.altSkeleton
      ? bundle.altSkeleton.format
      : bundle?.skeletonFormat ?? "binary";

  // Initialize WebGL + 60fps Spine render loop
  useEffect(() => {
    if (!bundle || !activeSkeletonUrl) return;
    let cancelled = false;
    setLoading(true);
    setError(null);

    const cleanup = () => {
      if (rafRef.current != null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      if (engineRef.current) {
        try {
          for (const t of engineRef.current.textures) t?.dispose?.();
          engineRef.current.renderer?.dispose?.();
        } catch {
          // ignore
        }
        engineRef.current = null;
      }
    };

    (async () => {
      try {
        const [atlasResp, skelResp] = await Promise.all([
          fetch(bundle.atlasUrl),
          fetch(activeSkeletonUrl),
        ]);
        if (!atlasResp.ok) throw new Error(`图集读取失败 (HTTP ${atlasResp.status})`);
        if (!skelResp.ok) throw new Error(`骨骼读取失败 (HTTP ${skelResp.status})`);

        const atlasText = await atlasResp.text();
        const skelPayload: string | Uint8Array =
          activeSkeletonFormat === "binary"
            ? new Uint8Array(await skelResp.arrayBuffer())
            : await skelResp.text();
        if (cancelled) return;

        const ver = detectSpineVersion(skelPayload, activeSkeletonFormat, bundle.hintVersion);
        const channel = pickSpineRuntimeChannel(ver);
        setDetectedVersion(ver);
        setRuntimeChannel(channel);

        const { pages, pmaHint } = parseAtlasTextInfo(atlasText);
        if (pages.length === 0) throw new Error("未在 .atlas 文件中解析到任何贴图页");

        const initialPma = pmaHint === true;
        setPma(initialPma);
        pmaRef.current = initialPma;

        const loadedImages: Record<string, HTMLImageElement> = {};
        const missingPages: string[] = [];
        for (const pageName of pages) {
          const base = pageName.split("/").pop()?.toLowerCase() ?? pageName.toLowerCase();
          const url = bundle.textureUrls[base];
          if (!url) missingPages.push(pageName);
          else loadedImages[pageName] = await loadImageElement(url);
        }
        if (missingPages.length > 0) {
          throw new Error(`同目录缺少 Spine 贴图页: ${missingPages.join(", ")}`);
        }

        const rt = await loadSpineRuntime(channel);
        if (cancelled) return;

        const canvas = canvasRef.current;
        if (!canvas) return;
        const gl = canvas.getContext("webgl", {
          alpha: true,
          premultipliedAlpha: true,
          preserveDrawingBuffer: true,
        });
        if (!gl) throw new Error("WebGL 上下文初始化失败");

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const textures: any[] = [];
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const atlasPages: any[] = [];
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        let atlas: any;

        const makeGLTexture = (img: HTMLImageElement, texPma: boolean) => {
          const tex =
            channel === "4.3"
              ? new rt.webgl.GLTexture(gl, img, texPma, false)
              : new rt.webgl.GLTexture(gl, img, false);
          textures.push(tex);
          return tex;
        };

        if (channel === "3.8") {
          atlas = new rt.core.TextureAtlas(atlasText, (path: string) => {
            const img =
              loadedImages[path] ??
              loadedImages[path.split("/").pop() ?? path] ??
              Object.values(loadedImages)[0];
            return makeGLTexture(img, initialPma);
          });
        } else {
          atlas = new rt.core.TextureAtlas(atlasText);
          for (const page of atlas.pages) {
            const img =
              loadedImages[page.name] ??
              loadedImages[page.name.split("/").pop() ?? page.name] ??
              Object.values(loadedImages)[0];
            const pagePma = pmaHint !== null ? initialPma : page.pma === true;
            atlasPages.push(page);
            page.setTexture(makeGLTexture(img, pagePma));
          }
        }

        const atlasLoader = new rt.core.AtlasAttachmentLoader(atlas);
        const skeletonData =
          activeSkeletonFormat === "binary"
            ? new rt.core.SkeletonBinary(atlasLoader).readSkeletonData(skelPayload as Uint8Array)
            : new rt.core.SkeletonJson(atlasLoader).readSkeletonData(skelPayload as string);

        const skeleton = new rt.core.Skeleton(skeletonData);
        const state = new rt.core.AnimationState(new rt.core.AnimationStateData(skeletonData));
        const renderer = new rt.webgl.SceneRenderer(canvas, gl);

        const animList: { name: string; duration: number }[] = (skeletonData.animations ?? []).map(
          (a: { name: string; duration: number }) => ({ name: a.name, duration: a.duration || 0 }),
        );
        const skinList: string[] = (skeletonData.skins ?? []).map((s: { name: string }) => s.name);

        const defaultSkin = skinList.find((s) => s !== "default") ?? skinList[0] ?? "default";
        if (defaultSkin) {
          const skObj = skeletonData.findSkin(defaultSkin);
          if (skObj) {
            skeleton.setSkin(skObj);
            setSkeletonSlotsToSetupPose(skeleton);
          }
        }

        const firstAnim = animList[0]?.name ?? "";
        const bounds = computeRobustBounds(skeleton, state, rt.core, channel, firstAnim || null);
        if (firstAnim) state.setAnimation(0, firstAnim, true);

        engineRef.current = {
          channel,
          core: rt.core,
          renderer,
          skeleton,
          skeletonData,
          state,
          gl,
          textures,
          atlasPages,
          bounds,
        };

        setAnimations(animList);
        setSkins(skinList);
        setActiveAnim(firstAnim);
        setActiveSkin(defaultSkin);
        setDuration(animList[0]?.duration ?? 0);
        setCurTime(0);
        setPlaying(true);
        setLoading(false);

        let lastFrameMs = performance.now();
        let uiTickAcc = 0;

        const renderLoop = (now: number) => {
          if (cancelled) return;
          const eng = engineRef.current;
          const cvs = canvasRef.current;
          if (!eng || !cvs) return;

          const dt = Math.min(0.05, Math.max(0, (now - lastFrameMs) / 1000));
          lastFrameMs = now;

          const dpr = Math.min(window.devicePixelRatio || 1, 2);
          const cw = Math.max(2, Math.round(cvs.clientWidth * dpr));
          const ch = Math.max(2, Math.round(cvs.clientHeight * dpr));
          if (cvs.width !== cw || cvs.height !== ch) {
            cvs.width = cw;
            cvs.height = ch;
          }

          if (playRef.current) {
            const step = dt * speedRef.current;
            eng.state.update(step);
            eng.state.apply(eng.skeleton);
            updateSkeletonWorld(eng.skeleton, eng.core, eng.channel, step);
          }

          uiTickAcc += dt;
          if (uiTickAcc >= 0.065) {
            uiTickAcc = 0;
            const tr = getAnimationTrack(eng.state, 0);
            if (tr?.animation) {
              const dur = tr.animation.duration || 0;
              setCurTime(dur > 0 ? tr.trackTime % dur : 0);
            }
          }

          const b = eng.bounds;
          const worldW = Math.max(64, b.w * 1.24);
          const worldH = Math.max(64, b.h * 1.24);
          const aspect = cw / ch;
          let camW = worldW;
          let camH = worldW / aspect;
          if (camH < worldH) {
            camH = worldH;
            camW = worldH * aspect;
          }

          const z = Math.max(0.15, zoomRef.current);
          const viewW = camW / z;
          const viewH = camH / z;
          const panWorldX = (panRef.current.x / Math.max(1, cvs.clientWidth)) * viewW;
          const panWorldY = (panRef.current.y / Math.max(1, cvs.clientHeight)) * viewH;

          const cam = eng.renderer.camera;
          cam.position.x = b.x + b.w / 2 - panWorldX;
          cam.position.y = b.y + b.h / 2 + panWorldY;
          cam.viewportWidth = viewW;
          cam.viewportHeight = viewH;
          cam.zoom = 1;

          eng.gl.viewport(0, 0, cw, ch);
          eng.gl.clearColor(0, 0, 0, 0);
          eng.gl.clear(eng.gl.COLOR_BUFFER_BIT);

          eng.renderer.begin();
          if (eng.channel === "4.3") {
            eng.renderer.drawSkeleton(eng.skeleton);
            if (debugRef.current) eng.renderer.drawSkeletonDebug(eng.skeleton);
          } else {
            eng.renderer.drawSkeleton(eng.skeleton, pmaRef.current);
            if (debugRef.current) eng.renderer.drawSkeletonDebug(eng.skeleton, pmaRef.current);
          }
          eng.renderer.end();

          rafRef.current = requestAnimationFrame(renderLoop);
        };

        rafRef.current = requestAnimationFrame(renderLoop);
      } catch (e) {
        if (!cancelled) {
          setError(String(e instanceof Error ? e.message : e));
          setLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
      cleanup();
    };
  }, [bundle, activeSkeletonUrl, activeSkeletonFormat]);

  const handleSelectAnim = (animName: string) => {
    setActiveAnim(animName);
    const eng = engineRef.current;
    if (!eng || !animName) return;
    eng.state.clearTracks?.();
    setSkeletonToSetupPose(eng.skeleton);
    if (activeSkin) {
      const skObj = eng.skeletonData.findSkin(activeSkin);
      if (skObj) {
        eng.skeleton.setSkin(skObj);
        setSkeletonSlotsToSetupPose(eng.skeleton);
      }
    }
    eng.bounds = computeRobustBounds(eng.skeleton, eng.state, eng.core, eng.channel, animName);
    const track = eng.state.setAnimation(0, animName, loop);
    eng.state.apply(eng.skeleton);
    updateSkeletonWorld(eng.skeleton, eng.core, eng.channel, 0);
    setDuration(track?.animation?.duration ?? 0);
    setCurTime(0);
    setZoom(1);
    setPan({ x: 0, y: 0 });
  };

  const handleSelectSkin = (skinName: string) => {
    setActiveSkin(skinName);
    const eng = engineRef.current;
    if (!eng) return;
    const skObj = eng.skeletonData.findSkin(skinName);
    if (skObj) {
      eng.skeleton.setSkin(skObj);
      setSkeletonSlotsToSetupPose(eng.skeleton);
      eng.state.apply(eng.skeleton);
      updateSkeletonWorld(eng.skeleton, eng.core, eng.channel, 0);
    }
  };

  const handleScrub = (nextSec: number) => {
    setCurTime(nextSec);
    setPlaying(false);
    const eng = engineRef.current;
    if (!eng) return;
    const tr = getAnimationTrack(eng.state, 0);
    if (tr) {
      setSkeletonToSetupPose(eng.skeleton);
      tr.trackTime = nextSec;
      eng.state.apply(eng.skeleton);
      updateSkeletonWorld(eng.skeleton, eng.core, eng.channel, 0);
    }
  };

  const handleTogglePma = () => {
    setPma((prev) => {
      const next = !prev;
      pmaRef.current = next;
      const eng = engineRef.current;
      if (eng?.channel === "4.3") {
        for (let i = 0; i < eng.textures.length; i++) {
          const tex = eng.textures[i];
          if (tex && typeof tex.update === "function") {
            tex.pma = next;
            tex.update(false);
            eng.atlasPages[i]?.setTexture?.(tex);
          }
        }
      }
      return next;
    });
  };

  const handleCopyFrame = async () => {
    const cvs = canvasRef.current;
    if (!cvs) return;
    try {
      const blob = await new Promise<Blob | null>((resolve) => cvs.toBlob(resolve, "image/png"));
      if (!blob) throw new Error("帧截图导出失败");
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
      ctx.host.toast("success", `已复制 Spine 当前帧 (${activeAnim || "Setup"}) 到剪贴板`);
    } catch (e) {
      ctx.host.toast("error", `复制当前帧失败: ${String(e)}`);
    }
  };

  if (bundleError) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center gap-2.5 p-8 text-center bg-vx-ground">
        <AlertTriangle className="w-6 h-6 text-vx-warn" />
        <div className="text-[13px] font-medium text-vx-ink">无法组装 Spine 套件</div>
        <div className="text-[11.5px] text-vx-ink-soft max-w-md">{bundleError}</div>
      </div>
    );
  }

  return (
    <div className="flex-1 min-h-0 flex flex-col bg-vx-ground select-none overflow-hidden">
      {/* Top Studio Bar */}
      <div className="h-10 px-3 bg-vx-rail border-b border-vx-line-strong flex items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-[5px] bg-vx-accent/20 border border-vx-accent/45 text-[#b5bdf8] vx-mono text-[10.5px] shrink-0">
            <Sparkles className="w-3 h-3" />
            Spine {detectedVersion ?? runtimeChannel ?? "..."}
          </span>

          {animations.length > 0 && (
            <select
              value={activeAnim}
              onChange={(e) => handleSelectAnim(e.target.value)}
              className="h-6 bg-vx-surface border border-vx-line rounded-[5px] px-2 vx-mono text-[11px] text-vx-ink max-w-[180px] outline-none cursor-pointer"
            >
              {animations.map((a) => (
                <option key={a.name} value={a.name}>
                  {a.name} ({a.duration.toFixed(2)}s)
                </option>
              ))}
            </select>
          )}

          {skins.length > 1 && (
            <select
              value={activeSkin}
              onChange={(e) => handleSelectSkin(e.target.value)}
              className="h-6 bg-vx-surface border border-vx-line rounded-[5px] px-2 vx-mono text-[11px] text-[#8fd3ff] max-w-[130px] outline-none cursor-pointer"
            >
              {skins.map((s) => (
                <option key={s} value={s}>
                  Skin: {s}
                </option>
              ))}
            </select>
          )}

          {bundle?.altSkeleton && (
            <button
              type="button"
              onClick={() => setUseAltSkeleton((v) => !v)}
              className="h-6 px-2 rounded-[5px] bg-vx-surface hover:bg-vx-elevated border border-vx-line vx-mono text-[10.5px] text-vx-ink-soft cursor-pointer"
            >
              {activeSkeletonFormat === "binary" ? ".skel" : ".json"}
            </button>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setShowDebug((v) => !v)}
            className={`h-6 px-2 rounded-[5px] border inline-flex items-center gap-1 text-[11px] cursor-pointer ${
              showDebug
                ? "bg-vx-ok/18 border-vx-ok/50 text-[#6ee7b7]"
                : "bg-vx-surface border-vx-line text-vx-ink-soft hover:text-vx-ink"
            }`}
          >
            <Bone className="w-3 h-3" />
            <span>骨骼</span>
          </button>

          <button
            type="button"
            onClick={handleTogglePma}
            className={`h-6 px-2 rounded-[5px] border vx-mono text-[10.5px] cursor-pointer ${
              pma
                ? "bg-vx-studio/20 border-vx-studio/50 text-[#8fd3ff]"
                : "bg-vx-surface border-vx-line text-vx-ink-soft hover:text-vx-ink"
            }`}
          >
            PMA
          </button>

          <button
            type="button"
            onClick={handleCopyFrame}
            title="截取当前动画帧复制到剪贴板"
            className="h-6 w-6 rounded-[5px] bg-vx-surface border border-vx-line text-vx-ink-soft hover:text-vx-ink inline-flex items-center justify-center cursor-pointer"
          >
            <Camera className="w-3.5 h-3.5" />
          </button>

          <button
            type="button"
            onClick={() => {
              setZoom(1);
              setPan({ x: 0, y: 0 });
            }}
            title="复位视角"
            className="h-6 w-6 rounded-[5px] bg-vx-surface border border-vx-line text-vx-ink-soft hover:text-vx-ink inline-flex items-center justify-center cursor-pointer"
          >
            <RotateCcw className="w-3.5 h-3.5" />
          </button>

          <div className="flex items-center gap-1 pl-1">
            {(["checker", "studio", "dark", "light"] as CanvasBg[]).map((m) => (
              <button
                key={m}
                type="button"
                onClick={() => setBg(m)}
                className={`w-3.5 h-3.5 rounded-[3px] border cursor-pointer ${BG_CLASS[m]} ${
                  bg === m ? "border-vx-studio ring-1 ring-vx-studio" : "border-vx-line-strong"
                }`}
              />
            ))}
          </div>
        </div>
      </div>

      {/* WebGL Stage */}
      <div
        onWheel={(e) => {
          e.preventDefault();
          const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
          setZoom((z) => Math.max(0.15, Math.min(8, Number((z * factor).toFixed(3)))));
        }}
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          setDragging(true);
          dragOriginRef.current = { x: e.clientX, y: e.clientY, px: pan.x, py: pan.y };
        }}
        onPointerMove={(e) => {
          if (!dragging) return;
          setPan({
            x: dragOriginRef.current.px + (e.clientX - dragOriginRef.current.x),
            y: dragOriginRef.current.py + (e.clientY - dragOriginRef.current.y),
          });
        }}
        onPointerUp={() => setDragging(false)}
        onPointerLeave={() => setDragging(false)}
        onDoubleClick={() => {
          setZoom(1);
          setPan({ x: 0, y: 0 });
        }}
        className={`relative flex-1 min-h-0 overflow-hidden ${BG_CLASS[bg]} ${
          dragging ? "cursor-grabbing" : "cursor-grab"
        }`}
      >
        <canvas ref={canvasRef} className="w-full h-full block" />

        {loading && (
          <div className="absolute inset-0 bg-black/55 backdrop-blur-xs flex flex-col items-center justify-center gap-2 text-[12px] text-vx-ink">
            <Loader2 className="w-5 h-5 animate-spin text-vx-studio" />
            <span>正在按需加载 Spine {runtimeChannel ?? ""} WebGL 渲染引擎...</span>
          </div>
        )}

        {error && (
          <div className="absolute inset-0 bg-black/75 flex flex-col items-center justify-center p-6 text-center gap-2">
            <AlertTriangle className="w-6 h-6 text-vx-danger" />
            <div className="text-[12.5px] font-medium text-vx-ink">Spine WebGL 解析失败</div>
            <div className="vx-mono text-[11px] text-vx-ink-soft max-w-md">{error}</div>
          </div>
        )}
      </div>

      {/* Bottom Transport Scrubber */}
      <div className="h-11 px-3 bg-vx-rail border-t border-vx-line-strong flex items-center gap-3 shrink-0">
        <button
          type="button"
          onClick={() => setPlaying((p) => !p)}
          className="h-7 px-2.5 rounded-[5px] bg-vx-studio hover:brightness-110 text-white text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer"
        >
          {playing ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
          <span>{playing ? "暂停" : "播放"}</span>
        </button>

        <button
          type="button"
          onClick={() =>
            setLoop((prev) => {
              const next = !prev;
              const tr = getAnimationTrack(engineRef.current?.state, 0);
              if (tr) tr.loop = next;
              return next;
            })
          }
          className={`h-7 px-2 rounded-[5px] border text-[11px] inline-flex items-center gap-1 cursor-pointer ${
            loop
              ? "bg-vx-studio/18 border-vx-studio/45 text-[#8fd3ff]"
              : "bg-vx-surface border-vx-line text-vx-ink-muted"
          }`}
        >
          <Repeat className="w-3 h-3" />
          <span>循环</span>
        </button>

        <input
          type="range"
          min={0}
          max={Math.max(0.01, duration)}
          step={0.01}
          value={Math.min(curTime, Math.max(0.01, duration))}
          onChange={(e) => handleScrub(Number(e.target.value))}
          className="flex-1 accent-vx-studio cursor-pointer"
        />

        <span className="vx-mono text-[11px] text-vx-ink-soft w-24 text-right">
          {curTime.toFixed(2)}s / {duration.toFixed(2)}s
        </span>

        <select
          value={speed}
          onChange={(e) => setSpeed(Number(e.target.value))}
          className="h-7 bg-vx-surface border border-vx-line rounded-[5px] px-1.5 vx-mono text-[11px] text-vx-ink outline-none cursor-pointer"
        >
          {[0.25, 0.5, 1, 1.5, 2].map((s) => (
            <option key={s} value={s}>
              {s}x
            </option>
          ))}
        </select>
      </div>
    </div>
  );
}
