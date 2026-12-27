import { findByCodeLazy, findComponentByCodeLazy, findCssClassesLazy, findExportedComponentLazy } from "@webpack";

export const Header = findByCodeLazy("toolbarClassName:", "disableFocusRingScope:", "keepToastsBelow:");
// Any name with a role color. It follows the person's setting for role colors.
export const RoleName = findComponentByCodeLazy(/\.roleStyle\);return\(0,\i\.jsx\)\(\i,\{\.\.\.\i,roleStyle:\i\}\)\}$/);
export const TextIcon = findExportedComponentLazy("TextIcon");
export const MembersIcon = findExportedComponentLazy("GroupIcon");

export const chat = findCssClassesLazy("chat", "chatContent", "content", "title");
export const search = findCssClassesLazy("search", "searchBar", "focused", "open");
