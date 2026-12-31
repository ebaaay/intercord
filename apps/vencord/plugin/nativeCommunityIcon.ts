// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import https from "node:https";

import { type IconImage, MAX_ICON_BYTES } from "./communityIconCache";
import { imagePreviewSize } from "./imagePreview";

export async function checkedIcon(response: IncomingMessage, hash: string): Promise<IconImage | "missing"> {
    try {
        if (response.statusCode === 404) return "missing";
        const type = response.headers["content-type"];
        if (response.statusCode !== 200 || (type !== "image/png" && type !== "image/jpeg") ||
            Number(response.headers["content-length"]) > MAX_ICON_BYTES) throw new Error("Invalid icon response");
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of response) {
            size += chunk.length;
            if (size > MAX_ICON_BYTES) throw new Error("Icon is too large");
            chunks.push(chunk);
        }
        const bytes = Buffer.concat(chunks, size);
        if (createHash("sha256").update(bytes).digest("hex").slice(0, 32) !== hash) throw new Error("Icon hash mismatch");
        const { width, height } = imagePreviewSize(bytes, type);
        if (width > 512 || height > 512) throw new Error("Icon is too large");
        return { type, data: bytes.toString("base64") };
    } finally {
        response.destroy();
    }
}

export function readCommunityIcon(options: https.RequestOptions, hash: string): Promise<IconImage | "missing"> {
    return new Promise((resolve, reject) => {
        const request = https.get(options, response => { void checkedIcon(response, hash).then(resolve, reject); });
        request.on("error", reject);
        request.on("upgrade", (_response, socket) => {
            socket.destroy();
            reject(new Error("Unexpected icon upgrade"));
        });
    });
}
