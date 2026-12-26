// Run inside one network: "listen" answers UDP and TCP, "try" asks whether an address answers.
import { createSocket } from "node:dgram";
import { createServer, connect } from "node:net";

const [mode, address, portText] = process.argv.slice(2);
const port = Number(portText);

if (mode === "listen") {
    const udp = createSocket("udp4");
    udp.on("message", (data, from) => {
        console.log(`udp ${from.address} ${data}`);
        udp.send(data, from.port, from.address);
    });
    udp.bind(port, address, () => createServer(socket => socket.on("error", () => {}).end("ok")).listen(port, address, () => console.log("ready")));
} else {
    const wait = 700;
    const overUdp = new Promise(resolve => {
        const socket = createSocket("udp4");
        const finish = value => { clearInterval(again); clearTimeout(timer); socket.close(); resolve(value); };
        const send = () => socket.send("probe", port, address, () => {});
        const again = setInterval(send, 150);
        const timer = setTimeout(finish, wait, false);
        socket.on("error", () => {});
        socket.on("message", () => finish(true));
        send();
    });
    const overTcp = new Promise(resolve => {
        const socket = connect({ port, host: address });
        const timer = setTimeout(() => { socket.destroy(); resolve(false); }, wait);
        socket.on("error", () => { clearTimeout(timer); resolve(false); });
        socket.on("data", () => { clearTimeout(timer); socket.destroy(); resolve(true); });
    });
    const [udp, tcp] = await Promise.all([overUdp, overTcp]);
    console.log(JSON.stringify({ udp, tcp }));
}
