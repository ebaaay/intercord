// An invented site on the internet and the real link preview fetcher, in a network of their own where
// the site has a public address. Nothing else exists there, and the machine's own network stays as it is.
// The fetcher is built from its source with one dependency replaced: its list of trusted authorities
// holds only the one of this site. Its systemd sandbox is not part of this.
import {spawn, spawnSync} from "node:child_process";
import {cp, mkdir, readFile, writeFile} from "node:fs/promises";
import {createServer as createSecureServer} from "node:https";
import {createServer} from "node:net";
import {join} from "node:path";
import {createInterface} from "node:readline";
import {fileURLToPath} from "node:url";
import {repository} from "../lib/config.mjs";
import {run} from "../lib/exec.mjs";

const address = "93.184.215.14", self = fileURLToPath(import.meta.url);
export const site = "news.example";
export const pages = {
  "/first": {title: "A <b>first</b> story", description: "What the first page says about itself", site: "Fixture News", picture: "/picture.png"},
  "/second": {title: "The second story", description: "Another page of the same site"}
};

const escaped = text => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;");
function html({title, description, site: name, picture}) {
  const tags = {"og:title": title, "og:description": description, "og:site_name": name, "og:image": picture && `https://${site}${picture}`};
  return "<!doctype html><head>" + Object.entries(tags).filter(([, value]) => value)
    .map(([tag, value]) => `<meta property="${tag}" content="${escaped(value)}">`).join("") + "</head>";
}

async function authority(directory) {
  const openssl = (...args) => run("openssl", args, {cwd: directory, stdio: ["ignore", "ignore", "ignore"]});
  await openssl("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2", "-subj", "/CN=Fixture authority",
    "-keyout", "root.key", "-out", "root.crt", "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign");
  await openssl("x509", "-in", "root.crt", "-outform", "DER", "-out", "root.der");
  await openssl("req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-subj", "/CN=" + site, "-keyout", "site.key", "-out", "site.csr");
  await writeFile(join(directory, "site.ext"), `subjectAltName=DNS:${site}\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n`);
  await openssl("x509", "-req", "-in", "site.csr", "-CA", "root.crt", "-CAkey", "root.key", "-CAcreateserial", "-days", "1", "-extfile", "site.ext", "-out", "site.crt");
}

async function build(directory) {
  const source = join(directory, "unfurl"), roots = join(directory, "webpki-roots");
  await cp(join(repository, "services/unfurl"), source, {recursive: true, filter: path => !path.endsWith("/target")});
  const lock = await readFile(join(source, "Cargo.lock"), "utf8");
  const version = name => new RegExp(`name = "${name}"\nversion = "([^"]+)"`).exec(lock)[1];
  await mkdir(join(roots, "src"), {recursive: true});
  await writeFile(join(roots, "Cargo.toml"), `[package]\nname = "webpki-roots"\nversion = "${version("webpki-roots")}"\nedition = "2021"\n` +
    `[dependencies]\npki-types = { package = "rustls-pki-types", version = "${version("rustls-pki-types")}" }\n` +
    `webpki = { package = "rustls-webpki", version = "${version("rustls-webpki")}", default-features = false, features = ["std"] }\n`);
  await writeFile(join(roots, "src/lib.rs"), `use pki_types::{CertificateDer, TrustAnchor};
pub static TLS_SERVER_ROOTS: std::sync::LazyLock<Vec<TrustAnchor<'static>>> = std::sync::LazyLock::new(|| {
    let root = CertificateDer::from_slice(include_bytes!("../../root.der"));
    vec![webpki::anchor_from_trusted_cert(&root).unwrap().to_owned()]
});
`);
  await writeFile(join(source, "Cargo.toml"), await readFile(join(source, "Cargo.toml"), "utf8") + `\n[patch.crates-io]\nwebpki-roots = { path = "../webpki-roots" }\n`);
  await run("cargo", ["build", "--quiet", "--manifest-path", join(source, "Cargo.toml"), "--target-dir", join(directory, "unfurl-target")], {cwd: repository});
}

// `socket` appears with `turnOn`, so a gateway that starts before has no link previews.
export async function linkedSite(directory, cleanup, {picture}) {
  const place = join(directory, "site"), socket = join(directory, "unfurl.sock");
  await mkdir(place);
  await writeFile(join(place, "picture.png"), picture);
  await authority(place);
  await build(place);
  const child = spawn("unshare", ["--user", "--map-root-user", "--net", "--mount", "--pid", "--fork", "--kill-child", "--",
    process.execPath, self, place], {stdio: ["pipe", "pipe", "inherit"]});
  cleanup.push(() => { child.stdin.end(); child.kill("SIGKILL"); });
  const log = [], lines = createInterface({input: child.stdout});
  await new Promise((resolve, reject) => {
    child.once("close", () => reject(new Error("The linked site stopped")));
    lines.on("line", line => { if (line === "ready") resolve(); else log.push(JSON.parse(line)); });
  });
  return {
    socket, pages, address: path => `https://${site}${path}`,
    // Each link that the gateway asked the fetcher for, and each request that reached the site.
    asked: () => log.filter(({asked}) => asked).map(({asked}) => asked),
    visits: () => log.filter(({visit}) => visit),
    turnOn: () => run("ln", ["-s", join(place, "fetcher.sock"), socket])
  };
}

async function serve(place) {
  const command = (name, ...args) => {
    const {status, stderr} = spawnSync(name, args, {encoding: "utf8"});
    if (status !== 0) throw new Error(`${name} failed: ${stderr}`);
  };
  const tell = value => process.stdout.write((typeof value === "string" ? value : JSON.stringify(value)) + "\n");
  command("ip", "link", "set", "lo", "up");
  command("ip", "address", "add", address + "/32", "dev", "lo");
  // The fetcher asks for the name with a final dot, which this file knows only if it is there.
  await writeFile(join(place, "hosts"), `${address} ${site} ${site}.\n`);
  command("mount", "--bind", join(place, "hosts"), "/etc/hosts");
  const [key, cert, picture] = await Promise.all(["site.key", "site.crt", "picture.png"].map(name => readFile(join(place, name))));
  const server = createSecureServer({key, cert}, (req, res) => {
    tell({visit: req.url, host: req.headers.host, headers: Object.keys(req.headers)});
    if (req.url === "/picture.png") return res.writeHead(200, {"content-type": "image/png"}).end(picture);
    const page = pages[req.url];
    res.writeHead(page ? 200 : 404, {"content-type": "text/html; charset=utf-8"}).end(page ? html(page) : "");
  });
  await new Promise(resolve => { server.listen(443, address, resolve); });
  // One process for each connection, as systemd starts it.
  const fetcher = createServer({allowHalfOpen: true}, connection => {
    const child = spawn(join(place, "unfurl-target/debug/intercord-unfurl"), {env: {}, stdio: ["pipe", "pipe", "inherit"]});
    for (const stream of [connection, child.stdin]) stream.on("error", () => {});
    connection.once("data", frame => { tell({asked: JSON.parse(frame.subarray(4)).url}); });
    connection.pipe(child.stdin);
    child.stdout.pipe(connection);
  });
  await new Promise(resolve => { fetcher.listen(join(place, "fetcher.sock"), resolve); });
  process.stdin.resume().on("end", () => process.exit());
  tell("ready");
}

if (process.argv[1] === self) await serve(process.argv[2]);
