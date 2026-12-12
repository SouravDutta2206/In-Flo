export interface InfloDesktopAppInfo {
  version: string
  dataDir: string
  isPackaged: boolean
  platform: string
}

export interface InfloDesktopBridge {
  isDesktop: true
  platform: string
  pickDirectory: (defaultPath?: string) => Promise<string | null>
  openExternal: (url: string) => Promise<void>
  showItemInFolder: (targetPath: string) => Promise<void>
  focusWindow: () => Promise<void>
  getAppInfo: () => Promise<InfloDesktopAppInfo>
}

declare global {
  interface Window {
    infloDesktop?: InfloDesktopBridge
  }
}
