// Loaded in the generated Vencord main bundle, inside the Vesktop fence.
const {clipboard, dialog, shell} = require("electron");
const {readFileSync, writeFileSync} = require("node:fs");
const {env, stderr} = require("node:process");
const tls = require("node:tls");
tls.setDefaultCACertificates([readFileSync(env.INTERCORD_HARNESS_CA, "utf8")]);

let code, copied;
const writeText = clipboard.writeText.bind(clipboard);
clipboard.writeText = (...args) => {
  writeText(...args);
  copied = args[0];
};
const showMessageBox = dialog.showMessageBox.bind(dialog);
dialog.showMessageBox = async (...args) => {
  const options = args.at(-1);
  if (options.title !== "Sign in to Intercord") return showMessageBox(...args);
  stderr.write("member-fixture: dialog\n");
  const handle = options.detail?.match(/\n\n([\w-]{43})\n\n/)?.[1];
  if (options.message !== "Continue in your browser" || !handle || options.defaultId !== 1 ||
      options.buttons?.join() !== "Copy code and open browser,Cancel") throw new Error("Unexpected desktop consent prompt");
  code = handle;
  return {response: 0};
};
shell.openExternal = async url => {
  if (url !== "https://id.intercord.test/pair" || !code || copied !== code) {
    stderr.write("member-fixture: refused browser\n");
    throw new Error("Unexpected system browser launch");
  }
  writeFileSync(env.INTERCORD_HARNESS_PAIR, code, {flag: "wx", mode: 0o600});
  stderr.write("member-fixture: browser\n");
  code = copied = undefined;
};
