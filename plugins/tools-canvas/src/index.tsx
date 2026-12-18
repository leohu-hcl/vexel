import { Grid3X3, MapPin, ScanText } from "lucide-react";
import type { CanvasToolOverlayProps, InspectorPanelProps, VexelPlugin } from "@vexel/sdk";
import { AnnotationInspector, AnnotationOverlay } from "./AnnotationTool";
import { NineSliceInspector, NineSliceOverlay } from "./NineSliceTool";
import { OcrInspector, OcrOverlay } from "./OcrTool";

const toolsCanvasPlugin: VexelPlugin = {
  activate(ctx) {
    ctx.registerCanvasTool({
      id: "nine-slice",
      title: "九宫格",
      shortcut: "9",
      order: 10,
      layer: "image",
      tone: "guide",
      icon: <Grid3X3 className="w-3.5 h-3.5 text-[#ff8ab5]" />,
      Overlay: (props: CanvasToolOverlayProps) => <NineSliceOverlay {...props} ctx={ctx} />,
    });

    ctx.registerCanvasTool({
      id: "annotation",
      title: "标注",
      shortcut: "a",
      order: 20,
      layer: "image",
      icon: <MapPin className="w-3.5 h-3.5 text-vx-danger" />,
      Overlay: (props: CanvasToolOverlayProps) => <AnnotationOverlay {...props} ctx={ctx} />,
    });

    ctx.registerCanvasTool({
      id: "ocr",
      title: "OCR识字",
      shortcut: "o",
      order: 30,
      layer: "image",
      icon: <ScanText className="w-3.5 h-3.5 text-vx-warn" />,
      Overlay: (props: CanvasToolOverlayProps) => <OcrOverlay {...props} ctx={ctx} />,
    });

    ctx.registerInspectorPanel({
      id: "nine-slice-panel",
      title: "九宫格切线",
      order: 30,
      when: (asset) => asset?.kind === "image" || asset?.kind === "psd",
      Component: (props: InspectorPanelProps) => <NineSliceInspector {...props} ctx={ctx} />,
    });

    ctx.registerInspectorPanel({
      id: "annotation-panel",
      title: "返修标注",
      order: 40,
      when: (asset) => asset?.kind === "image" || asset?.kind === "psd",
      Component: (props: InspectorPanelProps) => <AnnotationInspector {...props} ctx={ctx} />,
    });

    ctx.registerInspectorPanel({
      id: "ocr-panel",
      title: "本地 OCR 识字",
      order: 50,
      when: (asset) => asset?.kind === "image" || asset?.kind === "psd",
      Component: (props: InspectorPanelProps) => <OcrInspector {...props} ctx={ctx} />,
    });
  },
};

export default toolsCanvasPlugin;
