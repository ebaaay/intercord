/* global document, window -- evaluated in the page */
import {mkdir, mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import "./config.mjs";
import {account, answerApi, channel, guild, isGateway, serveGateway} from "./discord.mjs";
import {appDocument, buildNumber, classify} from "./network.mjs";
import {openTrap} from "./trap.mjs";

// While its page is being left, Discord can show its loading screen. Playwright no longer answers for the
// page then, so this picture asks the network itself, in about 1 of 20 runs. It is a file that the
// harness serves at any other time. Nothing else is let through, and this only while leaving.
export function expectedWhileLeaving(text) {
  return text === "Direct request GET https://discord.com/assets/209a4acf5023c4c3.png";
}

// Not the communities' own names, so a view cannot pass by showing the name of its pin.
export const names = ["First pin", "Second pin"];
const starts = {channel: `/channels/${guild.id}/${channel.id}`, friends: "/channels/@me", login: "/login"};

// Each launch gets a new temporary profile. Every name and address leads to the trap, except one operator's.
// WebRTC ignores that rule for addresses, so its own policy forbids direct UDP.
// Chromium obeys only the last --disable-features, so this repeats Playwright's own list (1.66.1) and adds one:
// with WebRtcHideLocalIpsWithMdns, a page that only asks which codecs WebRTC has makes Chromium listen on
// UDP 5353 on every address, and Windows Firewall asks the user about it. WebRTC itself is refused below.
const disabledFeatures = [
  "AvoidUnnecessaryBeforeUnloadCheckSync", "DestroyProfileOnBrowserClose", "HttpsUpgrades", "HttpsFirstBalancedModeAutoEnable",
  "LensOverlay", "MediaRouter", "PaintHolding", "SuppressFullscreenFromUnfocusedView", "ThirdPartyStoragePartitioning",
  "AvoidCorsURLLoaderRestartOnRedirect", "TcpPortRandomizationWin", "OptimizationHints", "NetworkTimeServiceQuerying", "AimEnabled",
  "PreconnectToSearch", "msForceBrowserSignIn", "msEdgeUpdateLaunchServicesPreferredVersion", "WebRtcHideLocalIpsWithMdns"
];

// Discord's live code runs in here, so the browser starts with Chromium's sandbox or not at all.
export async function launch({trap, operator, profile, contextOptions} = {}) {
  // Playwright reads the browser directory when it loads, after config.mjs has set it.
  const {chromium} = await import("playwright-core");
  const loopback = operator ? `MAP ${operator.host}:443 127.0.0.1:${operator.port}, ` : "";
  let browser;
  try {
    const options = {headless: !profile, chromiumSandbox: true, timeout: 60_000, args: [
      // Lets the check below read the command line.
      "--enable-automation",
      ...profile ? ["--no-proxy-server"] : [],
      `--host-resolver-rules=${loopback}MAP * ${trap ? "127.0.0.1:" + trap.port : "~NOTFOUND"}`,
      // Accepts the trap's own certificate, by its key, for every name. See trap.mjs.
      ...trap ? ["--ignore-certificate-errors-spki-list=" + trap.fingerprint] : [],
      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
      "--disable-features=" + [...disabledFeatures, ...profile ? [
        "AutofillServerCommunication", "LoadingPredictorUseLocalPredictions", "LoadingPredictorUseOptimizationGuide"
      ] : []].join(",")
    ]};
    browser = profile
      ? (await chromium.launchPersistentContext(profile, {...options, ...contextOptions})).browser()
      : await chromium.launch(options);
  } catch (error) {
    throw new Error(launchFailure(error.message), {cause: error});
  }
  try {
    const devtools = await browser.newBrowserCDPSession();
    const {arguments: args} = await devtools.send("Browser.getBrowserCommandLine");
    requireSandbox(args);
    requireQuiet(args);
    await devtools.detach();
  } catch (error) {
    await browser.close();
    throw error;
  }
  return browser;
}

async function quietProfile(directory) {
  // Chrome's navigation predictor can preconnect to the main-frame origin
  // before request interception, even with local predictions turned off.
  const profile = join(directory, "Default");
  await mkdir(profile);
  await writeFile(join(profile, "Preferences"), JSON.stringify({net: {network_prediction_options: 2}}));
}

export function launchFailure(message) {
  return /no usable sandbox|sandbox_host|setuid sandbox|namespace/i.test(message) ?
    "Chromium cannot start its sandbox on this machine, and the harness never runs Discord's code without it. See \"Sandbox\" in tools/client-harness/README.md.\n" + message :
    "Chromium did not start. Run npm run setup.\n" + message;
}

// Playwright's own list must stay in the last one, or an update would silently switch features back on.
export function requireQuiet(args) {
  const lists = args.filter(arg => arg.startsWith("--disable-features=")).map(arg => arg.slice(arg.indexOf("=") + 1).split(","));
  const missing = [...new Set(["WebRtcHideLocalIpsWithMdns", ...lists.flat()])].filter(name => !lists.at(-1)?.includes(name));
  if (missing.length) throw new Error("Chromium's last --disable-features lacks " + missing.join(", ") + ". Update the list in lib/session.mjs.");
}

export function requireSandbox(args) {
  if (!args?.length) throw new Error("Chromium did not say how it was started, so its sandbox cannot be checked");
  const unsafe = args.filter(arg => /^--(?:no-sandbox|disable-[\w-]*sandbox|no-zygote-sandbox|single-process)(?:=|$)/.test(arg));
  if (unsafe.length) throw new Error("Chromium was started without its full sandbox: " + unsafe.join(" "));
}

// Uncaught errors with Vencord's bundle, which contains the plugin, in the stack.
const expectedErrors = [
  // Vencord's NoTrack plugin stops Discord's error reporting by throwing in it.
  /Sentry successfully disabled/
];
export function fromPlugin(stack) {
  return /file:\/\/\/Vencord(?:Web|DesktopRenderer)/.test(stack) && !expectedErrors.some(pattern => pattern.test(stack));
}

export function watchPage(session, violation) {
  const {page} = session;
  page.on("console", message => session.log.push(message.type() + ": " + message.text().replaceAll("%c", "").slice(0, 1000)));
  page.on("pageerror", error => {
    const text = (error.stack ?? String(error)).slice(0, 1000);
    session.log.push("pageerror: " + text);
    if (fromPlugin(text)) session.errors.push(text.split("\n").slice(0, 3).join(" "));
  });
  page.on("crash", () => violation("The page crashed"));
}

// onSession hands over the session before the page loads, so a caller that gives up can still close it.
// holdModule keeps back every script containing that text until session.release(), like a slow network.
// bridge selects the desktop transport. webPort selects Vencord Web's transport to operators[0].
export async function openDiscord({assets, build, start = "channel", operators = [], bridge, webPort, holdModule, onSession, headed}) {
  const web = webPort !== undefined;
  const violations = new Set();
  const violation = text => violations.add(text);
  let leaving = false;
  const trap = await openTrap(text => {
    if (!leaving || !expectedWhileLeaving(text)) violation(text);
  });
  const contextOptions = {
    bypassCSP: true, serviceWorkers: "block", ignoreHTTPSErrors: web, viewport: {width: 1400, height: 900}, locale: "en-US", reducedMotion: "reduce"
  };
  let profile;
  let browser;
  let context;
  const close = async () => {
    try {
      await browser?.close();
    } finally {
      await trap.close();
      if (profile) await rm(profile, {recursive: true, force: true, maxRetries: 5});
    }
  };
  try {
    if (headed) {
      profile = await mkdtemp(join(tmpdir(), "intercord-chromium-"));
      await quietProfile(profile);
    }
    browser = await launch({trap, profile, contextOptions, operator: web ? {host: operators[0].host, port: webPort} : undefined});
    context = browser.contexts()[0] ?? await browser.newContext(contextOptions);
  } catch (error) {
    await close();
    throw error;
  }
  const session = {browser, context, violations, answered: [], frames: [], log: [], errors: [], held: [], loading: new Set(), page: undefined};
  const released = new Promise(resolve => { session.release = resolve; });
  let last = Date.now();
  const activity = () => { last = Date.now(); };
  // Both may be called again, and after a failure.
  session.close = close;
  // Ends the page before its traffic is searched. A late request, or one sent on leaving, still counts.
  // Five seconds cover the plugin's longest short timer, its four-second poll.
  session.finish = async () => {
    const started = Date.now();
    while (Date.now() - started < 5000 || (Date.now() - last < 1000 && Date.now() - started < 10_000)) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    leaving = true;
    await session.page?.goto("about:blank", {timeout: 10_000}).catch(() => {});
    await new Promise(resolve => setTimeout(resolve, 300));
    await trap.settled();
    await session.close();
  };
  onSession?.(session);

  await context.route("**/*", async route => {
    const request = route.request();
    const address = request.url();
    activity();
    const kind = web && new URL(address).host === operators[0].host ? "operator" : classify(request.method(), address, request.resourceType());
    try {
      if (kind === "operator" || kind === "page") return await route.continue();
      if (kind === "local") {
        session.answered.push({method: request.method(), url: address, headers: request.headers(), body: request.postData() ?? ""});
        return await route.fulfill(answerApi(request.method(), new URL(address).pathname));
      }
      if (kind === "document" || kind === "asset") {
        session.answered.push({method: request.method(), url: address, headers: request.headers(), body: request.postData() ?? ""});
        session.loading.add(address);
        const {contentType, ...reply} = await assets.get(kind === "document" ? appDocument : address).finally(() => session.loading.delete(address));
        if (kind === "document") assets.discordBuild ??= buildNumber(reply.body);
        if (holdModule && kind === "asset" && reply.body.includes(holdModule)) {
          session.held.push(address);
          await released;
        }
        return await route.fulfill({...reply, contentType});
      }
      violation(`${request.method()} ${address.slice(0, 200)} (${request.resourceType()})`);
      return await route.abort("blockedbyclient");
    } catch (error) {
      // Pages cancel requests when they close. A failed download is a harness error, not a pass.
      if (/^(Could not fetch|Discord answered|Refused)/.test(error.message)) violation(error.message);
      await route.abort().catch(() => {});
    }
  });
  await context.routeWebSocket(/.*/, socket => {
    if (isGateway(socket.url())) return serveGateway(socket, session.frames, violation, activity);
    // The login page offers a QR code over this socket. It is never connected or answered.
    if (start === "login" && new URL(socket.url()).hostname === "remote-auth-gateway.discord.gg") return;
    violation("WebSocket " + socket.url().slice(0, 200));
    socket.close();
  });

  // Bait for the leak checks. Neither value has ever been valid.
  const cookie = {name: "harness", value: account.cookie, path: "/", secure: true, sameSite: "None"};
  await context.addCookies(["discord.com", ...operators.map(operator => operator.host)].map(domain => ({...cookie, domain})));
  // The operator and the trap listen on loopback, which Chromium otherwise keeps from public pages.
  await context.grantPermissions(["local-network-access", "clipboard-read", "clipboard-write"], {origin: "https://discord.com"});
  await context.exposeFunction("__harnessViolation", violation);
  // WebRTC picks its own routes. Nothing in the plugin uses it yet, so refuse it in every frame.
  await context.addInitScript(() => {
    for (const name of ["RTCPeerConnection", "webkitRTCPeerConnection"]) {
      window[name] = class {
        constructor() {
          window.__harnessViolation(name + " was used");
          throw new DOMException("Blocked by the client harness", "NotSupportedError");
        }
      };
    }
  });
  if (bridge) await context.exposeFunction("__harnessCall", (name, args) => bridge.call(name, args));
  await context.addInitScript(({token, pins, methods, webHost}) => {
    if (window.top !== window || window.location.protocol !== "https:") return;
    if (token) window.localStorage.setItem("token", JSON.stringify(token));
    window.localStorage.setItem("VencordSettings", JSON.stringify({plugins: {Intercord: {enabled: true, pins}, NoTrack: {enabled: true}, ConsoleShortcuts: {enabled: true}}}));
    if (webHost) window.__intercordWebHost = webHost;
    if (!methods) return;
    const helpers = Object.fromEntries(methods.map(name => [name, async (...args) => {
      const {error, value} = await window.__harnessCall(name, args);
      if (error !== undefined) throw new Error(error);
      return value;
    }]));
    // Vencord Web assigns this object with no helpers. The desktop preload script would add them.
    Object.defineProperty(window, "VencordNative", {
      configurable: true,
      set(value) {
        value.pluginHelpers.Intercord = helpers;
        Object.defineProperty(window, "VencordNative", {value, configurable: true, writable: true});
      }
    });
  }, {
    token: start === "login" ? undefined : account.token, methods: bridge?.names, webHost: web ? operators[0].host : undefined,
    pins: operators.map(({address}, index) => ({name: names[index], address, after: index}))
  });
  const [code, css] = await Promise.all(["browser.js", "browser.css"].map(name => readFile(join(build, name), "utf8")));
  await context.addInitScript({content: `if (window.top === window && location.protocol === "https:") {${code}\n;window.Vencord = Vencord;}`});
  await context.addInitScript(text => window.addEventListener("DOMContentLoaded", () => {
    const style = document.createElement("style");
    style.textContent = text;
    document.head.append(style);
  }), css);

  const page = session.page = context.pages()[0] ?? await context.newPage();
  page.setDefaultTimeout(15_000);
  watchPage(session, violation);
  try {
    await page.goto("https://discord.com" + starts[start], {waitUntil: "domcontentloaded", timeout: 60_000});
  } catch (error) {
    await session.close();
    throw new Error([`Discord's page did not load, with ${session.loading.size} files still on their way. ${error.message}`, ...violations].join("\n"), {cause: error});
  }
  return session;
}
