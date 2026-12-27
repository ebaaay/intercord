// Discord moves unrelated strings between modules. Search for a field of the
// class itself, so the marker and the class always share one module.
export const sidebarPatch = {
    find: "guildHeaderRef=",
    replacement: {
        match: /class \i extends \i\.PureComponent\{(?=historyUnlisten=\(\)=>\{\};guildHeaderRef=)/,
        replace: "$&static{$self.bindSidebar(this.prototype.render)}"
    }
};

// Discord loads its server view as two modules on the first visit to a server.
// The sidebar brings the channel list. The channel view brings the chat, member
// list, message rows and menus. These are Discord's own loaders for both.
export const serverViewLoaders = {
    find: ['name:"GuildSidebar"', 'name:"Channel"'],
    sidebar: /Promise\.all\(\[([^\]]+)\]\)\.then\(\i\.bind\(\i,(\d+)\)\)[^[\]]{0,40}?,webpackId:\2,name:"GuildSidebar"/,
    channel: /Promise\.all\(\[([^\]]+)\]\)\.then\(\i\.bind\(\i,(\d+)\)\)[^[\]]{0,40}?,webpackId:\2,name:"Channel"/
};
