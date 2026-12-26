import { Button } from "@components/Button";
import { Paragraph } from "@components/Paragraph";
import type { RenderModalProps } from "@vencord/discord-types";
import { Modal, TextInput, useEffect, useState } from "@webpack/common";

import type { MemberVisit } from "./Membership";
import type { EditableChannel, OwnerChannel } from "./channelCatalog";

type Draft = EditableChannel;

function draft(channel: OwnerChannel): Draft {
    return {
        id: channel.id, name: channel.name, type: channel.type, parentId: channel.parentId,
        topic: channel.topic, slowmode: channel.slowmode
    };
}

export function ChannelSettings({ modal, session, onSaved }: { modal: RenderModalProps; session: MemberVisit; onSaved?: () => void; }) {
    const [revision, setRevision] = useState<number>();
    const [channels, setChannels] = useState<Draft[]>([]);
    const [loading, setLoading] = useState(true);
    const [saving, setSaving] = useState(false);
    const [message, setMessage] = useState<string>();

    async function load(): Promise<boolean> {
        setLoading(true);
        setMessage(undefined);
        try {
            const result = await session.ownerChannels();
            if (!result) {
                setRevision(undefined);
                setChannels([]);
                setMessage("You are no longer the community owner.");
                return false;
            }
            setRevision(result.revision);
            setChannels(result.channels.map(draft));
            return true;
        } catch {
            setRevision(undefined);
            setChannels([]);
            setMessage("Could not load the owner channel catalog.");
            return false;
        } finally {
            setLoading(false);
        }
    }

    useEffect(() => { void load(); }, [session]);

    async function save() {
        if (revision === undefined || saving) return;
        setSaving(true);
        setMessage(undefined);
        const result = await session.replaceChannels(revision, channels).catch(() => ({ state: "indeterminate" as const }));
        if (result.state === "saved") {
            setMessage("Saved. Refreshing the authoritative catalog.");
            const reloaded = await load();
            onSaved?.();
            if (!reloaded) setMessage("Saved, but the updated catalog could not be reloaded.");
        } else if (result.state === "conflict") {
            setMessage(await load()
                ? "The catalog changed elsewhere. The authoritative catalog was reloaded."
                : "The catalog changed elsewhere, but the authoritative catalog could not be reloaded.");
        } else if (result.state === "denied" || result.state === "unauthorized") {
            setRevision(undefined);
            setChannels([]);
            setMessage("Owner access is no longer available.");
        } else if (result.state === "invalid") {
            setMessage("The channel metadata is invalid. Correct the highlighted values and try again.");
        } else if (result.state === "unavailable") {
            setMessage("Could not load the authoritative channel catalog. Try again.");
        } else {
            setMessage("The save outcome is unknown. Reload before trying again.");
        }
        setSaving(false);
    }

    return <Modal {...modal} title="Channel settings" subtitle="Owner-only channel metadata">
        {message && <Paragraph role="status">{message}</Paragraph>}
        {loading ? <Paragraph>Loading the authoritative catalog…</Paragraph> : <>
            <div className="ic-channel-settings" aria-label="Editable channels">
                {channels.map((channel, index) => <section key={channel.id}>
                    <Paragraph weight="medium">{channel.type} · {channel.id}</Paragraph>
                    <TextInput disabled={saving} aria-label={`Channel ${channel.id} name`} value={channel.name}
                        onChange={name => setChannels(current => current.map((item, i) => i === index ? { ...item, name } : item))} />
                    {channel.type !== "category" && <TextInput disabled={saving} aria-label={`Channel ${channel.id} topic`} value={channel.topic ?? ""}
                        onChange={topic => setChannels(current => current.map((item, i) => i === index ? { ...item, topic: topic || null } : item))} />}
                    {channel.type === "text" && <TextInput disabled={saving} aria-label={`Channel ${channel.id} slowmode`} value={String(channel.slowmode)}
                        onChange={value => {
                            if (/^\d{0,5}$/.test(value)) setChannels(current => current.map((item, i) => i === index ? { ...item, slowmode: Number(value) } : item));
                        }} />}
                </section>)}
            </div>
            <Button onClick={() => void save()} disabled={saving || revision === undefined || loading}>
                {saving ? "Saving…" : "Save channel settings"}
            </Button>
        </>}
    </Modal>;
}
