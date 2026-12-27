export const title = "Probe: Enter in the box after a switch";
export async function run({client, operators: [operator]}) {
  const {page} = client;
  const general = (await operator.guild()).channels.find(channel => channel.name === "general");
  const composer = page.locator(".ic-composer").getByRole("textbox");
  await client.discordChannel();
  await client.open();
  await composer.click();
  await page.keyboard.type("Invisible draft probe");
  await client.openRoom("sega");
  await client.openRoom("general");
  console.log("PROBE box after switch:", JSON.stringify(await composer.innerText()));
  await composer.click();
  await page.keyboard.press("Enter");
  await page.waitForTimeout(8000);
  const sent = (await operator.history(general.id)).some(message => message.content.includes("Invisible draft probe"));
  console.log("PROBE sent by Enter:", sent, "box:", JSON.stringify(await composer.innerText()));
}
