import React, { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Bone,
  Camera,
  Loader2,
  Maximize2,
  Pause,
  Play,
  Repeat,
  RotateCcw,
  Sparkles,
} from "lucide-react";
import { canvasBgClass, type CanvasBgMode } from "./assetBrowserUtils";
import {
  detectSpineVersion,
  loadImageElement,
  loadSpineRuntime,
  parseAtlasTextInfo,
  pickSpineRuntimeChannel,
  type SpineBundleSpec,
  type SpineRuntimeChannel,
} from "./spineRuntime";

interface SpinePreviewCanvasProps {
  bundle: SpineBundleSpec;
  defaultBg?: CanvasBgMode;
  compact?: boolean;
  onExpandFullscreen?: () => void;
  onToast?: (kind: "success" | "info" | "error", text: string) => void;
}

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
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  gl: WebGLRenderingContext;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  textures: any[];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  atlasPages: any[];
  bounds: { x: number; y: number; w: number; h: number };
}

/** Spine 3.8–4.2 use `setToSetupPose()`; Spine 4.3 renamed it to `setupPose()`. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function setSkeletonToSetupPose(skeleton: any) {
  if (!skeleton) return;
  if (typeof skeleton.setToSetupPose === "function") {
    skeleton.setToSetupPose();
  } else if (typeof skeleton.setupPose === "function") {
    skeleton.setupPose();
  }
}

/** Spine 3.8–4.2 use `setSlotsToSetupPose()`; Spine 4.3 renamed it to `setupPoseSlots()`. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function setSkeletonSlotsToSetupPose(skeleton: any) {
  if (!skeleton) return;
  if (typeof skeleton.setSlotsToSetupPose === "function") {
    skeleton.setSlotsToSetupPose();
  } else if (typeof skeleton.setupPoseSlots === "function") {
    skeleton.setupPoseSlots();
  }
}

/** Spine 3.8–4.2 use `state.getCurrent(i)`; Spine 4.3 renamed it to `state.getTrack(i)`. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function getAnimationTrack(state: any, trackIndex = 0) {
  if (!state) return null;
  if (typeof state.getCurrent === "function") return state.getCurrent(trackIndex);
  if (typeof state.getTrack === "function") return state.getTrack(trackIndex);
  return state.tracks?.[trackIndex] ?? null;
}

function updateSkeletonWorld(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  skeleton: any,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  core: any,
  channel: SpineRuntimeChannel,
  delta: number,
) {
  if (typeof skeleton.update === "function") {
    skeleton.update(delta);
  }
  if (channel === "4.2" || channel === "4.3") {
    const phys = core.Physics?.update ?? 2;
    skeleton.updateWorldTransform(phys);
  } else {
    skeleton.updateWorldTransform();
  }
}

/**
 * Sample bounding box across multiple timestamps of the active animation so VFX/effect skeletons
 * that start invisible at t=0 still auto-frame dead-center in the viewport!
 */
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

  if (
    !Number.isFinite(minX) ||
    !Number.isFinite(maxX) ||
    maxX - minX < 2 ||
    maxY - minY < 2
  ) {
    const dw = skeleton.data?.width || 512;
    const dh = skeleton.data?.height || 512;
    const dx = skeleton.data?.x ?? -dw / 2;
    const dy = skeleton.data?.y ?? -dh / 2;
    return { x: dx, y: dy, w: Math.max(64, dw), h: Math.max(64, dh) };
  }

  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}

export const SpinePreviewCanvas: React.FC<SpinePreviewCanvasProps> = ({
  bundle,
  defaultBg = "checker",
  compact = false,
  onExpandFullscreen,
  onToast,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const engineRef = useRef<SpineEngineRef | null>(null);
  const rafRef = useRef<number | null>(null);

  const [useAltSkeleton, setUseAltSkeleton] = useState(false);
  const [canvasBg, setCanvasBg] = useState<CanvasBgMode>(defaultBg);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [detectedVersion, setDetectedVersion] = useState<string | null>(null);
  const [runtimeChannel, setRuntimeChannel] = useState<SpineRuntimeChannel | null>(null);

  const [animations, setAnimations] = useState<{ name: string; duration: number }[]>([]);
  const [skins, setSkins] = useState<string[]>([]);
  const [activeAnim, setActiveAnim] = useState<string>("");
  const [activeSkin, setActiveSkin] = useState<string>("default");
  const [playing, setPlaying] = useState(true);
  const [loop, setLoop] = useState(true);
  const [speed, setSpeed] = useState(1);
  const [showDebug, setShowDebug] = useState(false);
  const [pma, setPma] = useState(true);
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

  // Reset alt skeleton choice when switching asset bundle
  useEffect(() => {
    setUseAltSkeleton(false);
    setZoom(1);
    setPan({ x: 0, y: 0 });
  }, [bundle.skeletonUrl, bundle.atlasUrl]);

  const activeSkeletonUrl =
    useAltSkeleton && bundle.altSkeleton ? bundle.altSkeleton.url : bundle.skeletonUrl;
  const activeSkeletonFormat =
    useAltSkeleton && bundle.altSkeleton
      ? bundle.altSkeleton.format
      : bundle.skeletonFormat;

  // Main WebGL initialization & render loop
  useEffect(() => {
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
          for (const t of engineRef.current.textures) {
            t?.dispose?.();
          }
          engineRef.current.renderer?.dispose?.();
        } catch {
          // ignore
        }
        engineRef.current = null;
      }
    };

    (async () => {
      try {
        // 1. Fetch atlas + skeleton bytes/text in parallel
        const [atlasResp, skelResp] = await Promise.all([
          fetch(bundle.atlasUrl),
          fetch(activeSkeletonUrl),
        ]);
        if (!atlasResp.ok) throw new Error(`图集文件读取失败 (HTTP ${atlasResp.status})`);
        if (!skelResp.ok) throw new Error(`骨骼文件读取失败 (HTTP ${skelResp.status})`);

        const atlasText = await atlasResp.text();
        const skelPayload: string | Uint8Array =
          activeSkeletonFormat === "binary"
            ? new Uint8Array(await skelResp.arrayBuffer())
            : await skelResp.text();

        if (cancelled) return;

        // 2. Detect Spine version & load exact matching WebGL runtime
        const ver = detectSpineVersion(skelPayload, activeSkeletonFormat, bundle.hintVersion);
        const channel = pickSpineRuntimeChannel(ver);
        setDetectedVersion(ver);
        setRuntimeChannel(channel);

        const { pages, pmaHint } = parseAtlasTextInfo(atlasText);
        if (pages.length === 0) {
          throw new Error("未在 .atlas 文件中解析到任何贴图页 (.png)");
        }
        // Official Spine 4.x TextureAtlasPage defaults `pma = false` unless `pma:true` is explicitly present.
        // Forcing PMA=true on straight-alpha PNGs with bleed causes A=0 bleed pixels to glow as solid boxes!
        const initialPma = pmaHint === true;
        setPma(initialPma);
        pmaRef.current = initialPma;

        // 3. Load all referenced texture pages from artvault:// blob URLs
        const loadedImages: Record<string, HTMLImageElement> = {};
        const missingPages: string[] = [];
        for (const pageName of pages) {
          const base = pageName.split("/").pop()?.toLowerCase() ?? pageName.toLowerCase();
          const url = bundle.textureUrls[base];
          if (!url) {
            missingPages.push(pageName);
          } else {
            loadedImages[pageName] = await loadImageElement(url);
          }
        }
        if (missingPages.length > 0) {
          throw new Error(`同目录缺少 Spine 引用的贴图页: ${missingPages.join(", ")}`);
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
        if (!gl) throw new Error("WebGL 上下文创建失败，请检查显卡驱动或 WebView2 硬件加速");

        // 4. Construct TextureAtlas & bind GLTextures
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
            const pagePma =
              pmaHint !== null ? initialPma : page.pma === true;
            atlasPages.push(page);
            page.setTexture(makeGLTexture(img, pagePma));
          }
        }

        // 5. Parse SkeletonData (JSON or Binary)
        const atlasLoader = new rt.core.AtlasAttachmentLoader(atlas);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        let skeletonData: any;
        if (activeSkeletonFormat === "binary") {
          const binReader = new rt.core.SkeletonBinary(atlasLoader);
          skeletonData = binReader.readSkeletonData(skelPayload as Uint8Array);
        } else {
          const jsonReader = new rt.core.SkeletonJson(atlasLoader);
          skeletonData = jsonReader.readSkeletonData(skelPayload as string);
        }

        const skeleton = new rt.core.Skeleton(skeletonData);
        const stateData = new rt.core.AnimationStateData(skeletonData);
        const state = new rt.core.AnimationState(stateData);
        const renderer = new rt.webgl.SceneRenderer(canvas, gl);

        // Extract animation & skin lists
        const animList: { name: string; duration: number }[] = (
          skeletonData.animations ?? []
        ).map((a: { name: string; duration: number }) => ({
          name: a.name,
          duration: a.duration || 0,
        }));
        const skinList: string[] = (skeletonData.skins ?? []).map(
          (s: { name: string }) => s.name,
        );

        const defaultSkin =
          skinList.find((s) => s !== "default") ?? skinList[0] ?? "default";
        if (defaultSkin) {
          const skObj = skeletonData.findSkin(defaultSkin);
          if (skObj) {
            skeleton.setSkin(skObj);
            setSkeletonSlotsToSetupPose(skeleton);
          }
        }

        const firstAnim = animList[0]?.name ?? "";
        const bounds = computeRobustBounds(skeleton, state, rt.core, channel, firstAnim || null);
        if (firstAnim) {
          state.setAnimation(0, firstAnim, true);
        }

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

        // 6. Start 60fps WebGL render loop
        let lastFrameMs = performance.now();
        let uiTickAcc = 0;

        const renderLoop = (now: number) => {
          if (cancelled) return;
          const eng = engineRef.current;
          const cvs = canvasRef.current;
          if (!eng || !cvs) return;

          const dt = Math.min(0.05, Math.max(0, (now - lastFrameMs) / 1000));
          lastFrameMs = now;

          // Resize backing store cleanly to DPR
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

          // Throttle React scrubber UI updates to ~15Hz so WebGL stays butter-smooth 60fps
          uiTickAcc += dt;
          if (uiTickAcc >= 0.065) {
            uiTickAcc = 0;
            const tr = getAnimationTrack(eng.state, 0);
            if (tr && tr.animation) {
              const dur = tr.animation.duration || 0;
              const t = dur > 0 ? tr.trackTime % dur : 0;
              setCurTime(t);
            }
          }

          // Camera framing around robust animation bounds + user zoom & pan
          const b = eng.bounds;
          const pad = 1.24;
          const worldW = Math.max(64, b.w * pad);
          const worldH = Math.max(64, b.h * pad);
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
            if (debugRef.current) {
              eng.renderer.drawSkeletonDebug(eng.skeleton);
            }
          } else {
            eng.renderer.drawSkeleton(eng.skeleton, pmaRef.current);
            if (debugRef.current) {
              eng.renderer.drawSkeletonDebug(eng.skeleton, pmaRef.current);
            }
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
  }, [bundle.atlasUrl, bundle.atlasRelPath, activeSkeletonUrl, activeSkeletonFormat, bundle.hintVersion, bundle.textureUrls]);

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

  const handleLoopToggle = () => {
    setLoop((prev) => {
      const next = !prev;
      const tr = getAnimationTrack(engineRef.current?.state, 0);
      if (tr) tr.loop = next;
      return next;
    });
  };

  const handleTogglePma = () => {
    setPma((prev) => {
      const next = !prev;
      pmaRef.current = next;
      const eng = engineRef.current;
      if (eng && eng.channel === "4.3") {
        for (let i = 0; i < eng.textures.length; i++) {
          const tex = eng.textures[i];
          if (tex && typeof tex.update === "function") {
            tex.pma = next;
            tex.update(false);
            const page = eng.atlasPages[i];
            if (page && typeof page.setTexture === "function") {
              page.setTexture(tex);
            }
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
      const blob = await new Promise<Blob | null>((resolve) =>
        cvs.toBlob(resolve, "image/png"),
      );
      if (!blob) throw new Error("帧截图导出失败");
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
      onToast?.("success", `已复制当前 Spine 动画帧 (${activeAnim || "Setup"}) 到剪贴板`);
    } catch (e) {
      onToast?.("error", `复制当前帧失败: ${String(e)}`);
    }
  };

  return (
    <div className="w-full h-full flex flex-col bg-[#101219] overflow-hidden select-none">
      {/* Top Toolbar */}
      <div className="px-2 py-1.5 bg-bg-surface/95 border-b border-border-subtle flex flex-wrap items-center justify-between gap-1 text-[10.5px]">
        <div className="flex items-center gap-1 min-w-0 flex-wrap">
          <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-violet-500/20 border border-violet-400/40 text-violet-200 font-mono text-[10px] shrink-0">
            <Sparkles className="w-3 h-3" />
            Spine {detectedVersion ?? runtimeChannel ?? "..."}
          </span>

          {animations.length > 0 && (
            <select
              value={activeAnim}
              onChange={(e) => handleSelectAnim(e.target.value)}
              title="切换 Spine 动画动作"
              className="bg-bg-base border border-border-subtle rounded px-2 py-0.5 text-[11px] font-mono text-text-primary max-w-[160px] cursor-pointer"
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
              title="切换皮肤 (Skin)"
              className="bg-bg-base border border-border-subtle rounded px-1.5 py-0.5 text-[10.5px] font-mono text-sky-300 max-w-[110px] cursor-pointer"
            >
              {skins.map((s) => (
                <option key={s} value={s}>
                  皮肤: {s}
                </option>
              ))}
            </select>
          )}

          {bundle.altSkeleton && (
            <button
              onClick={() => setUseAltSkeleton((v) => !v)}
              title={`切换数据源：当前 ${activeSkeletonFormat.toUpperCase()}，点击切换为 ${bundle.altSkeleton.relPath}`}
              className="px-1.5 py-0.5 rounded bg-bg-elevated hover:bg-bg-hover border border-border-subtle text-[10px] font-mono text-text-secondary cursor-pointer"
            >
              {activeSkeletonFormat === "binary" ? ".skel" : ".json"}
            </button>
          )}
        </div>

        <div className="flex items-center gap-1 flex-wrap">
          <button
            onClick={() => setShowDebug((v) => !v)}
            title="显示/隐藏骨骼与网格线框 (Skeleton Debug)"
            className={`inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded border text-[10px] cursor-pointer ${
              showDebug
                ? "bg-emerald-500/20 border-emerald-400/55 text-emerald-300"
                : "bg-bg-base border-border-subtle text-text-muted hover:text-text-primary"
            }`}
          >
            <Bone className="w-3 h-3" />
            {!compact && "骨骼"}
          </button>

          <button
            onClick={handleTogglePma}
            title="切换预乘 Alpha (PMA)：若发光/半透明边缘发黑或发白请点击切换"
            className={`px-1.5 py-0.5 rounded border font-mono text-[10px] cursor-pointer ${
              pma
                ? "bg-indigo-500/20 border-indigo-400/50 text-indigo-300"
                : "bg-bg-base border-border-subtle text-text-muted hover:text-text-primary"
            }`}
          >
            PMA
          </button>

          <button
            onClick={handleCopyFrame}
            title="截取当前动画帧复制到剪贴板"
            className="p-1 rounded bg-bg-base border border-border-subtle text-text-muted hover:text-text-primary cursor-pointer"
          >
            <Camera className="w-3 h-3" />
          </button>

          <button
            onClick={() => {
              setZoom(1);
              setPan({ x: 0, y: 0 });
            }}
            title="复位视角"
            className="p-1 rounded bg-bg-base border border-border-subtle text-text-muted hover:text-text-primary cursor-pointer"
          >
            <RotateCcw className="w-3 h-3" />
          </button>

          <div className="flex items-center gap-0.5 ml-0.5">
            {(
              [
                ["checker", "checkerboard-bg"],
                ["dark", "bg-neutral-950"],
                ["gray", "bg-neutral-500"],
                ["light", "bg-white"],
              ] as [CanvasBgMode, string][]
            ).map(([bg, cls]) => (
              <button
                key={bg}
                onClick={() => setCanvasBg(bg)}
                className={`w-3.5 h-3.5 rounded border cursor-pointer ${cls} ${
                  canvasBg === bg ? "border-indigo-400 ring-1 ring-indigo-400" : "border-border-strong/70"
                }`}
              />
            ))}
          </div>

          {onExpandFullscreen && (
            <button
              onClick={onExpandFullscreen}
              title="全屏预览 Spine 动画"
              className="p-1 rounded bg-bg-base border border-border-subtle text-text-muted hover:text-text-primary cursor-pointer"
            >
              <Maximize2 className="w-3 h-3" />
            </button>
          )}
        </div>
      </div>

      {/* WebGL Canvas Stage */}
      <div
        onWheel={(e) => {
          e.preventDefault();
          const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
          setZoom((z) => Math.max(0.15, Math.min(8, Number((z * factor).toFixed(3)))));
        }}
        onMouseDown={(e) => {
          if (e.button !== 0) return;
          setDragging(true);
          dragOriginRef.current = { x: e.clientX, y: e.clientY, px: pan.x, py: pan.y };
        }}
        onMouseMove={(e) => {
          if (!dragging) return;
          setPan({
            x: dragOriginRef.current.px + (e.clientX - dragOriginRef.current.x),
            y: dragOriginRef.current.py + (e.clientY - dragOriginRef.current.y),
          });
        }}
        onMouseUp={() => setDragging(false)}
        onMouseLeave={() => setDragging(false)}
        onDoubleClick={() => {
          setZoom(1);
          setPan({ x: 0, y: 0 });
        }}
        title="滚轮缩放 · 拖拽平移 · 双击复位"
        className={`relative flex-1 min-h-0 overflow-hidden ${canvasBgClass(canvasBg)} ${
          dragging ? "cursor-grabbing" : "cursor-grab"
        }`}
      >
        <canvas ref={canvasRef} className="w-full h-full block" />

        {loading && (
          <div className="absolute inset-0 bg-black/55 backdrop-blur-xs flex flex-col items-center justify-center gap-2 text-xs text-white">
            <Loader2 className="w-5 h-5 animate-spin text-violet-400" />
            <span>正在加载 Spine {runtimeChannel ?? ""} WebGL 渲染引擎...</span>
          </div>
        )}

        {error && (
          <div className="absolute inset-0 bg-black/75 flex flex-col items-center justify-center p-4 text-center gap-2">
            <AlertTriangle className="w-6 h-6 text-amber-400" />
            <div className="text-xs font-medium text-amber-200 max-w-md break-words">{error}</div>
            <div className="text-[10.5px] font-mono text-white/60">
              骨骼: {bundle.skeletonRelPath} · 图集: {bundle.atlasRelPath}
            </div>
          </div>
        )}
      </div>

      {/* Bottom Transport Controls */}
      <div className="px-2.5 py-1.5 bg-bg-surface/95 border-t border-border-subtle flex items-center gap-2 text-[10.5px]">
        <button
          onClick={() => setPlaying((p) => !p)}
          className="w-6 h-6 rounded-md bg-indigo-600 hover:bg-indigo-500 text-white flex items-center justify-center cursor-pointer shrink-0"
          title={playing ? "暂停" : "播放"}
        >
          {playing ? <Pause className="w-3 h-3" /> : <Play className="w-3 h-3" />}
        </button>

        <button
          onClick={handleLoopToggle}
          title={loop ? "循环播放：开" : "循环播放：关"}
          className={`p-1 rounded border cursor-pointer shrink-0 ${
            loop
              ? "bg-indigo-500/20 border-indigo-400/50 text-indigo-300"
              : "bg-bg-base border-border-subtle text-text-muted"
          }`}
        >
          <Repeat className="w-3 h-3" />
        </button>

        <input
          type="range"
          min={0}
          max={Math.max(0.01, duration)}
          step={0.01}
          value={Math.min(curTime, duration)}
          onChange={(e) => handleScrub(Number(e.target.value))}
          className="flex-1 accent-violet-500 cursor-pointer"
        />

        <span className="font-mono text-[10px] text-text-muted shrink-0 w-20 text-right">
          {curTime.toFixed(2)}s / {duration.toFixed(2)}s
        </span>

        <select
          value={speed}
          onChange={(e) => setSpeed(Number(e.target.value))}
          title="播放倍速"
          className="bg-bg-base border border-border-subtle rounded px-1 py-0.5 font-mono text-[10px] text-text-secondary cursor-pointer shrink-0"
        >
          {[0.25, 0.5, 1, 1.5, 2].map((s) => (
            <option key={s} value={s}>
              {s}×
            </option>
          ))}
        </select>
      </div>
    </div>
  );
};
