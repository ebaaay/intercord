// The permission behaviour of the two desktop hosts, written from a description.
// No code comes from either app. See README.md for what is known and what is assumed.
export const APP = "https://app.test";
export const OTHER = "https://other.test";

const origin = url => URL.canParse(url) ? new URL(url).origin : "";

// Discord stable: `media` for its own origin, nothing else, and no display-media handler.
function discord(session, bed) {
  session.setPermissionRequestHandler((_contents, permission, callback, details) => {
    // `adapted` is a possible later Discord that lets Electron 45 requests through to the display handler.
    const known = permission === "media" || (bed.adapted && permission === "display-capture");
    const allowed = known && origin(details.requestingUrl) === APP;
    bed.requests.push({permission, allowed, types: details.mediaTypes ?? []});
    callback(allowed);
  });
}

// Vesktop: a short list of permissions for its own top-level page, and its own screen picker.
// Frames inside the page get nothing. The permission handler refuses them first, so no check can
// reach the same rule in the display handler.
function vesktop(session, bed) {
  const known = new Set(["media", "display-capture", "fullscreen", "notifications"]);
  const allows = (permission, url, mainFrame) => known.has(permission) && mainFrame && origin(url) === APP;
  session.setPermissionCheckHandler((_contents, permission, requester, details) =>
    allows(permission, requester, details.isMainFrame));
  session.setPermissionRequestHandler((_contents, permission, callback, details) => {
    const allowed = allows(permission, details.requestingUrl, details.isMainFrame);
    bed.requests.push({permission, allowed, types: details.mediaTypes ?? []});
    callback(allowed);
  });
  session.setDisplayMediaRequestHandler((request, callback) => {
    bed.hostPicks++;
    // The real host asks the user here. The bed answers with its own test window.
    const allowed = request.frame && !request.frame.parent && origin(request.securityOrigin) === APP;
    callback(allowed ? {video: bed.target.webContents.mainFrame} : null);
  });
}

export const hosts = {discord, vesktop};
