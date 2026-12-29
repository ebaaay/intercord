# Licensing and managed hosting

Intercord uses two licenses, each covering a different part of the repository. One file is available under both. The full license texts govern. This guide summarizes the scope and practical considerations for contributors, operators and distributors.

| Original project material | License |
| --- | --- |
| The Vencord workspace under `apps/vencord/`, including the plugin, tests and local documentation, except the file below | [GNU General Public License version 3 or any later version](../apps/vencord/plugin/LICENSE) (`GPL-3.0-or-later`) |
| Everything else, including the Elixir gateway, Rust storage, shared protocol package, deployment tools and general documentation | [GNU Affero General Public License version 3 only](../LICENSE) (`AGPL-3.0-only`) |
| [voiceSignal.ts](../apps/vencord/plugin/voiceSignal.ts), the decoder for voice messages, which the plugin and the voice tests share | Either of the two, at your choice (`AGPL-3.0-only OR GPL-3.0-or-later`) |

The shared decoder began in the protocol package under the AGPL. Its author allowed its use under the GPL as well, so that the plugin can contain it. Contributions to that file are made under both licenses. This covers no other file.

Dependencies and third-party material retain their own licenses and notices. These terms grant no rights to redistribute Discord's proprietary assets. When moving code between components, check its original terms. Moving a file does not change the permissions its authors granted.

## Paid hosting

Anyone can run Intercord for a community or charge for a managed deployment. There is no license fee per member, CPU, region or gigabyte.

Other providers can offer the same services. A service agreement can define prices, usage limits, support and data handling. It must respect the rights users receive under the software licenses. A customer can keep messages and operational data confidential. Selling exclusive rights to a modified gateway is a separate licensing question.

## Source access for hosted deployments

Under section 13 of the AGPL, if you modify the program and your version supports remote network interaction, you must prominently offer all users interacting with it remotely an opportunity to receive the corresponding source of that version over the network at no charge. This includes end users of a hosted community, even if only one administrator pays the bill.

For a managed deployment, use this release checklist.

1. Identify the exact revision running in production, including provider and customer patches. Archive the corresponding source and the scripts needed to build, install and run the covered work. Keep credentials and customer data separate from source.
2. Provide a prominent source link accessible to users of that version. A moving branch can differ from what is deployed. Make sure ordinary members can use the link without a billing account or a support request.
3. Check the archive from a clean environment and verify that it matches the deployment. Update the link on upgrades and rollbacks. If customers run different builds, map each one to the right source.
4. Keep required notices and license texts with the source. If you also distribute binaries, follow the applicable distribution requirements, including section 6.

A private repository containing modifications is insufficient if remote users of the modified version cannot obtain the corresponding source. There is no requirement to send those changes upstream. Review the boundary of any tightly integrated proprietary components before promising confidentiality.

## Distributing the plugin

The plugin is built inside Vencord. Keep the [plugin license](../apps/vencord/plugin/LICENSE) and applicable copyright notices when copying its sources. When distributing a combined build, check the terms of all bundled components and provide the required corresponding source for the build, including modifications and build scripts. Access to the gateway over HTTP does not by itself relicense the plugin.

## Contributions

Contributors keep their copyright and grant rights under the license applicable to each contribution. See the [contribution terms](../CONTRIBUTING.md#contribution-terms). No CLA or DCO sign-off is required. Selling managed hosting requires no special relicensing rights. If a future agreement would give a customer rights beyond the existing licenses, review the rights held by all relevant copyright holders first.
