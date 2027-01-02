// An ordinary bot with the unchanged discord.js. It answers every message once. Only
// the address of the API is Intercord's. Runs in inside.sh, where no other host exists.
import { Client, Events, GatewayIntentBits } from "discord.js";
import { setTimeout as delay } from "node:timers/promises";

const say = (event, fields = {}) => process.stdout.write(JSON.stringify({ event, ...fields }) + "\n");
const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
    rest: { api: "https://intercord.test/api" }
});

client.on(Events.ClientReady, () => say("ready", {
    user: client.user.id,
    bot: client.user.bot,
    guild: client.guilds.cache.first()?.name,
    channels: client.channels.cache.filter(channel => channel.isTextBased()).map(channel => channel.name),
    canSend: client.channels.cache.filter(channel => channel.isTextBased())
        .every(channel => channel.permissionsFor(client.user)?.has("SendMessages") === true)
}));
client.on(Events.ShardDisconnect, ({ code }) => say("ended", { code }));
client.on(Events.ShardResume, (_, replayed) => say("resumed", { replayed }));
client.on(Events.ShardError, () => say("socket-error"));
client.on(Events.Error, () => say("error"));
client.on(Events.Raw, packet => { if (packet.t === "READY") say("identified"); });

client.on(Events.MessageCreate, async message => {
    if (message.author.id === client.user.id) return;
    say("message", { id: message.id, content: message.content });
    // The question's ID as the nonce: whoever asks again gets the first answer.
    const answer = { content: "re " + message.content, nonce: message.id, enforceNonce: true };
    for (let attempt = 1; attempt <= 20; attempt++) {
        try {
            const sent = await message.reply(answer);
            say("answered", { id: message.id, answer: sent.id, attempt });
            return;
        } catch (error) {
            say("refused", { id: message.id, status: error.status, code: error.code });
            if (error.status === 401) return;
            await delay(250);
        }
    }
});

// One request when asked, to see what the token still opens.
process.stdin.on("data", async () => {
    try {
        say("me", { id: (await client.rest.get("/users/@me")).id });
    } catch (error) {
        say("me", { status: error.status });
    }
});

try {
    await client.login(process.env.BOT_TOKEN);
} catch (error) {
    say("no-login", { code: error.code });
}
