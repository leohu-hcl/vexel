import type { VexelPlugin } from "@vexel/sdk";
import { SpineViewer } from "./SpineViewer";

const viewerSpinePlugin: VexelPlugin = {
  activate(ctx) {
    const BoundSpineViewer = (props: Parameters<typeof SpineViewer>[0] extends infer P ? Omit<P, "ctx"> : never) => (
      <SpineViewer {...props} ctx={ctx} />
    );

    ctx.registerViewer({
      id: "spine-webgl",
      title: "Spine WebGL",
      extensions: ["skel", "atlas", "skel.bytes", "atlas.txt"],
      priority: 100,
      Component: BoundSpineViewer,
    });

    ctx.registerViewer({
      id: "spine-webgl-json",
      title: "Spine WebGL",
      extensions: ["json"],
      priority: 70,
      Component: BoundSpineViewer,
    });
  },
};

export default viewerSpinePlugin;
