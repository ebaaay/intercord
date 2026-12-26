import { findByCodeLazy, findCssClassesLazy, findExportedComponentLazy } from "@webpack";

export const Header = findByCodeLazy("toolbarClassName:", "disableFocusRingScope:", "keepToastsBelow:");
export const TextIcon = findExportedComponentLazy("TextIcon");
export const MembersIcon = findExportedComponentLazy("GroupIcon");

export const chat = findCssClassesLazy("chat", "chatContent", "content", "title");
export const search = findCssClassesLazy("search", "searchBar", "focused", "open");
