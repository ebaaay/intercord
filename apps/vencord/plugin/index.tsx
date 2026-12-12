import "./style.css";

import { definePluginSettings } from "@api/Settings";
import { Button } from "@components/Button";
import ErrorBoundary from "@components/ErrorBoundary";
import { Flex } from "@components/Flex";
import { Paragraph } from "@components/Paragraph";
import definePlugin, { OptionType, type PluginNative } from "@utils/types";
import type { RenderModalProps } from "@vencord/discord-types";
import { Modal, openModal, TextInput, Tooltip, useState } from "@webpack/common";
import type { ReactNode } from "react";

import { parseAddress } from "./protocol";
import { groupMap, interleave, type Pin } from "./rail";

type NativeApi = PluginNative<typeof import("./native")>;
const Native = VencordNative.pluginHelpers?.Intercord as NativeApi | undefined;

const settings = definePluginSettings({
    pins: { type: OptionType.CUSTOM, default: [] as Pin[] },
    manage: { type: OptionType.COMPONENT, component: ManagePins }
});

function ManagePins() {
    const { pins } = settings.use(["pins"]);
    return (
        <Flex flexDirection="column" gap={8}>
            <Paragraph>Pin communities among your Discord servers. These bookmarks are saved in Vencord settings. Chat is not connected yet.</Paragraph>
            {pins.map(pin => (
                <Button key={pin.address} variant="secondary" onClick={() => edit(pin)}>
                    {pin.name} · {pin.address}
                </Button>
            ))}
            <Button onClick={() => edit()}>Pin a community</Button>
        </Flex>
    );
}

function edit(pin?: Pin) {
    openModal(props => <Editor modal={props} pin={pin} />);
}

type Preview = Awaited<ReturnType<NativeApi["discover"]>>;

function Lookup({ address }: { address: string; }) {
    const [result, setResult] = useState<Preview | "pending" | "failed" | null>(null);
    if (!Native?.discover) return <Paragraph>Community lookup requires the desktop plugin.</Paragraph>;

    const lookup = async () => {
        setResult("pending");
        try {
            setResult(await Native.discover(address));
        } catch {
            setResult("failed");
        }
    };

    return (
        <Flex flexDirection="column" gap={8}>
            <Button variant="secondary" onClick={lookup} disabled={!address || result === "pending"}>
                {result === "pending" ? "Looking up…" : "Look up community"}
            </Button>
            <div role="status" className="ic-preview">
                {result === "failed" && <Paragraph>Could not verify this community. Check the address or try again later. You can still save a bookmark.</Paragraph>}
                {result && typeof result === "object" && <>
                    <Paragraph weight="medium"><bdi>{result.name}</bdi></Paragraph>
                    <Paragraph>Domain <bdi>{result.domain}</bdi></Paragraph>
                    <Paragraph>Operator <bdi>{result.origin}</bdi></Paragraph>
                </>}
            </div>
        </Flex>
    );
}

function canonicalAddress(input: string) {
    try {
        const { domain, slug } = parseAddress(input.trim());
        return slug ? `${domain}/${slug}` : domain;
    } catch {
        return "";
    }
}

function Editor({ modal, pin }: { modal: RenderModalProps; pin?: Pin; }) {
    const [name, setName] = useState(pin?.name ?? "");
    const [input, setInput] = useState(pin?.address ?? "");
    const [position, setPosition] = useState(String(pin?.after ?? 1));
    const address = canonicalAddress(input);
    const duplicate = settings.store.pins.some(p => p.address === address && address !== pin?.address);
    const error = duplicate ? "This community is already pinned."
        : input.trim() && !address ? "Use a domain with an optional lowercase community slug, like games.example/retro."
        : !/^\d{1,4}$/.test(position) ? "Choose a whole number from 0 to 9999."
        : name.trim().length > 48 ? "Use at most 48 characters."
        : undefined;

    function save() {
        const next = { name: name.trim(), address, after: Number(position) };
        // Vencord wraps stored entries in proxies that Electron cannot clone over IPC.
        const pins = settings.plain.pins ?? [];
        settings.store.pins = pin ? pins.map(p => p.address === pin.address ? next : p) : [...pins, next];
        modal.onClose();
    }

    return (
        <Modal {...modal} title={pin ? "Edit Intercord pin" : "Pin a community"}
            subtitle="Lookup contacts the domain and its operator without signing in. Saving a pin does not join the community."
            notice={error ? { message: error, type: "critical" } : undefined}
            actions={[
                { text: "Cancel", variant: "secondary", onClick: modal.onClose },
                { text: pin ? "Save" : "Pin", variant: "primary", onClick: save, disabled: !address || !name.trim() || !!error }
            ]}>
            <Flex flexDirection="column" gap={12}>
                <section>
                    <Paragraph weight="medium">Community name</Paragraph>
                    <TextInput aria-label="Community name" value={name} onChange={setName} placeholder="Retro Games" />
                </section>
                <section>
                    <Paragraph weight="medium">Address</Paragraph>
                    <TextInput aria-label="Address" value={input} onChange={setInput} placeholder="games.example/retro" />
                </section>
                <Lookup key={address} address={address} />
                <section>
                    <Paragraph weight="medium">Number of Discord servers or folders above this pin</Paragraph>
                    <TextInput aria-label="Discord entries above pin" value={position} onChange={setPosition} />
                    <Paragraph>Use 0 for the top. Each folder counts once.</Paragraph>
                </section>
                {pin && <Button variant="dangerSecondary" onClick={() => {
                    settings.store.pins = settings.plain.pins.filter(p => p.address !== pin.address);
                    modal.onClose();
                }}>Unpin community</Button>}
            </Flex>
        </Modal>
    );
}

function Icon({ pin }: { pin: Pin; }) {
    const initials = pin.name.split(/\s+/).slice(0, 2).map(word => Array.from(word)[0]).join("").toUpperCase();
    const label = pin.name + " · Intercord · " + pin.address;
    return (
        <div className="ic-rail-item">
            <Tooltip text={label} position="right">
                {props => (
                    <button {...props} className="ic-rail-icon" aria-label={label} onClick={() => edit(pin)}>
                        {initials}
                        <svg aria-hidden="true" viewBox="0 0 16 16">
                            <path d="M4 12 12 4M5 4h7v7" fill="none" stroke="currentColor" strokeWidth="2" />
                        </svg>
                    </button>
                )}
            </Tooltip>
        </div>
    );
}

function Rail({ entries }: { entries: ReactNode[]; }) {
    const { pins } = settings.use(["pins"]);
    return <>{interleave(entries, pins, pin => <Icon key={"intercord:" + pin.address} pin={pin} />)}</>;
}

export default definePlugin({
    name: "Intercord",
    description: "Pin external community bookmarks between Discord servers and folders.",
    authors: [{ name: "Intercord", id: 0n }],
    settings,
    patches: [{
        find: ".setGuildsTree(",
        replacement: { match: groupMap, replace: "$self.renderRail($&)" }
    }],
    renderRail(entries: ReactNode[]) {
        return (
            <ErrorBoundary fallback={() => <>{entries}</>}>
                <Rail entries={entries} />
            </ErrorBoundary>
        );
    }
});
