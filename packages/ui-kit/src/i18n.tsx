import { createContext, useContext, type ReactNode } from "react";

export interface UiKitMessages {
  confirm: string;
  cancel: string;
  installExternalPlugin: string;
  permissionNotice: string;
  trustAndEnablePlugin: string;
  riskLow: string;
  riskScoped: string;
  riskHigh: string;
}

export const DEFAULT_UI_KIT_MESSAGES: UiKitMessages = {
  confirm: "确认",
  cancel: "取消",
  installExternalPlugin: "安装外部插件",
  permissionNotice:
    "该插件声明了以下运行权限，所有系统调用均由 Vexel Rust 权限网关按权限清单实时拦截核验：",
  trustAndEnablePlugin: "信任并启用插件",
  riskLow: "low",
  riskScoped: "scoped",
  riskHigh: "high",
};

const UiKitLocaleContext = createContext<UiKitMessages>(DEFAULT_UI_KIT_MESSAGES);

export function UiKitLocaleProvider({
  messages,
  children,
}: {
  messages?: Partial<UiKitMessages>;
  children: ReactNode;
}) {
  const parent = useContext(UiKitLocaleContext);
  const merged = messages ? { ...parent, ...messages } : parent;
  return (
    <UiKitLocaleContext.Provider value={merged}>
      {children}
    </UiKitLocaleContext.Provider>
  );
}

export function useUiKitMessages(): UiKitMessages {
  return useContext(UiKitLocaleContext);
}
