import { ContextMenuApi, Menu } from "@webpack/common";
import type { MouseEvent } from "react";

import { discordText } from "./discordText";
import type { SettingsTarget } from "./SettingsParts";

// Opens the channel settings. Only for members who may manage channels.
export type ManageChannels = (target: SettingsTarget) => void;

// An array, because Discord's menu does not look inside components.
export function manageChannelItems(manage: ManageChannels, id: string, category: string | undefined) {
    return [
        <Menu.MenuItem key="edit" id="intercord-edit-channel" label={discordText("3gUsJb", "Edit Channel")} action={() => manage({ action: "edit", id })} />,
        <Menu.MenuItem key="create" id="intercord-create-channel" label={discordText("fUYU+j", "Create Channel")} action={() => manage({ action: "create", id: category })} />,
        // Every community needs this one.
        id !== "general" && <Menu.MenuItem key="delete" id="intercord-delete-channel" label={discordText("8D8Rsb", "Delete Channel")} color="danger"
            action={() => manage({ action: "delete", id })} />
    ].filter(item => !!item);
}

export function openCategoryMenu(event: MouseEvent, id: string, manage: ManageChannels) {
    event.preventDefault();
    event.stopPropagation();
    ContextMenuApi.openContextMenu(event, () => <Menu.Menu navId="intercord-category" aria-label={discordText("vHCZwr", "Category")} onClose={ContextMenuApi.closeContextMenu}>
        <Menu.MenuGroup>
            <Menu.MenuItem id="intercord-create-channel" label={discordText("fUYU+j", "Create Channel")} action={() => manage({ action: "create", id })} />
            <Menu.MenuItem id="intercord-edit-category" label={discordText("zdPFs9", "Edit Category")} action={() => manage({ action: "edit", id })} />
        </Menu.MenuGroup>
        <Menu.MenuGroup>
            <Menu.MenuItem id="intercord-delete-category" label={discordText("ifbXnL", "Delete Category")} color="danger" action={() => manage({ action: "delete", id })} />
        </Menu.MenuGroup>
    </Menu.Menu>);
}
