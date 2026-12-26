// Discord moves unrelated strings between modules. Search for a field of the
// class itself, so the marker and the class always share one module.
export const sidebarPatch = {
    find: "guildHeaderRef=",
    replacement: {
        match: /class \i extends \i\.PureComponent\{(?=historyUnlisten=\(\)=>\{\};guildHeaderRef=)/,
        replace: "$&static{$self.bindSidebar(this.prototype.render)}"
    }
};

// Friends and direct messages never load the class above. This is Discord's own
// loader for it, which also brings in the channel list, chat and member list.
export const sidebarLoader = {
    find: 'name:"GuildSidebar"',
    match: /createPromise:\(\)=>Promise\.all\(\[([^\]]+)\]\)\.then\(\i\.bind\(\i,(\d+)\)\),webpackId:\d+,name:"GuildSidebar"/
};
