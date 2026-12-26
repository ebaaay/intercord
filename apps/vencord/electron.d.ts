// The few Electron calls the plugin makes, for this repository's own type check.
// Vencord supplies the full types when it builds the plugin.
declare module "electron" {
    export interface WebContents {
        once(event: "destroyed" | "did-navigate" | "render-process-gone", listener: () => void): this;
        removeListener(event: "destroyed" | "did-navigate" | "render-process-gone", listener: () => void): this;
        isDestroyed(): boolean;
    }
    export class BrowserWindow {
        static fromWebContents(contents: WebContents): BrowserWindow | null;
        isDestroyed(): boolean;
    }
    export interface MessageBoxOptions {
        message: string; title?: string; detail?: string; buttons?: string[];
        defaultId?: number; cancelId?: number; noLink?: boolean; signal?: AbortSignal;
    }
    export const clipboard: { readText(): string; writeText(text: string): void; clear(): void; };
    export const shell: { openExternal(url: string): Promise<void>; };
    export const dialog: {
        showMessageBox(options: MessageBoxOptions): Promise<{ response: number; }>;
        showMessageBox(parent: BrowserWindow, options: MessageBoxOptions): Promise<{ response: number; }>;
    };
}
