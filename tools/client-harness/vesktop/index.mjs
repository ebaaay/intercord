// What a run in Vesktop executes: every scenario of the web client except those named here, and the ones in this folder.
import {required as web} from "../scenarios/index.mjs";

export const leftOut = {
  "no-data-crosses": "it compares with Vencord Web. native-transport checks the desktop side here, and the search for leaks runs after every scenario",
  "web-live": "it exercises Vencord Web's direct operator stream",
  "vencord-web": "it exercises the read-only extension through its browser transport",
  "two-hosts": "a lab build knows one host",
  "channel-list-scroll": "its directory fixture extends the web harness bridge, which Vesktop replaces with the plugin's native code",
  "forum-scroll": "it answers for a member gateway in place of the plugin's native code, which is real here"
};
export const shared = web.filter(name => !(name in leftOut));
export const own = ["native-transport"];
