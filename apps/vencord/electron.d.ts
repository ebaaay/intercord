// The few Electron calls the plugin makes, for this repository's own type check.
// Vencord supplies the full types when it builds the plugin.
declare module "electron" {
    export const clipboard: { writeText(text: string): void; };
    export const shell: { openExternal(url: string): Promise<void>; };
    export const dialog: {
        showMessageBox(options: {
            title: string; message: string; detail: string; buttons: string[];
            defaultId: number; cancelId: number; noLink: boolean; signal: AbortSignal;
        }): Promise<{ response: number; }>;
    };
}
