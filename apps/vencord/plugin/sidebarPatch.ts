// Discord moves unrelated strings between modules. Search for a field of the
// class itself, so the marker and the class always share one module.
export const sidebarPatch = {
    find: "guildHeaderRef=",
    replacement: {
        match: /class \i extends \i\.PureComponent\{(?=historyUnlisten=\(\)=>\{\};guildHeaderRef=)/,
        replace: "$&static{$self.bindSidebar(this.prototype.render)}"
    }
};
