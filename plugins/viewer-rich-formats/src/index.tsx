import { Film } from "lucide-react";
import type { CanvasToolOverlayProps, InspectorPanelProps, VexelPlugin, ViewerProps } from "@vexel/sdk";
import { FontViewer } from "./FontViewer";
import { AudioViewer, TextCodeViewer, VideoViewer } from "./MediaAndTextViewers";
import { PsdInspectorPanel } from "./PsdInspectorPanel";
import { SequencePlayerOverlay } from "./SequencePlayerOverlay";

const viewerRichFormatsPlugin: VexelPlugin = {
  activate(ctx) {
    ctx.registerViewer({
      id: "rich-font",
      title: "字体试排",
      extensions: ["ttf", "otf", "woff", "woff2"],
      priority: 90,
      Component: FontViewer,
    });

    ctx.registerViewer({
      id: "rich-audio",
      title: "音频预览",
      extensions: ["mp3", "wav", "ogg"],
      priority: 90,
      Component: AudioViewer,
    });

    ctx.registerViewer({
      id: "rich-video",
      title: "视频预览",
      extensions: ["mp4", "webm", "mov"],
      priority: 90,
      Component: VideoViewer,
    });

    ctx.registerViewer({
      id: "rich-text",
      title: "文本源码",
      extensions: ["json", "txt", "md", "meta", "yaml", "yml", "xml", "mat", "asset"],
      priority: 60,
      Component: (props: ViewerProps) => <TextCodeViewer {...props} ctx={ctx} />,
    });

    ctx.registerInspectorPanel({
      id: "psd-layers",
      title: "PSD / PSB 图层",
      order: 20,
      when: (asset) => asset?.kind === "psd",
      Component: (props: InspectorPanelProps) => <PsdInspectorPanel {...props} ctx={ctx} />,
    });

    ctx.registerCanvasTool({
      id: "sequence-player",
      title: "序列帧",
      shortcut: "f",
      order: 40,
      layer: "stage",
      capturesArrowKeys: true,
      icon: <Film className="w-3.5 h-3.5" />,
      when: (asset) => asset.kind === "image",
      Overlay: (props: CanvasToolOverlayProps) => <SequencePlayerOverlay {...props} ctx={ctx} />,
    });
  },
};

export default viewerRichFormatsPlugin;
