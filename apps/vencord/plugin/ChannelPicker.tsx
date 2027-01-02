// Chooses several channels: those that are chosen, and a list to add more from.
import { Button } from "@components/Button";
import { useRef, useState } from "@webpack/common";

import type { Channel } from "./chat";
import { discordText } from "./discordText";
import { sections } from "./GuildChannels";
import type { Directory } from "./room";
import { nameMark } from "./stageScreen";

export const channelName = ({ name, type }: Pick<Channel, "name" | "type">) => nameMark(type) + name;

export function ChannelPicker({ label, server, value, disabled, onChange, note }: {
    label: string; server: Directory; value: string[]; disabled: boolean;
    onChange: (channels: string[]) => void; note: (text: string) => void;
}) {
    const [picked, pick] = useState("");
    const list = useRef<HTMLSelectElement>(null);
    const chosen = server.channels.filter(({ number }) => number !== undefined && value.includes(number));
    const groups = sections(server.channels.filter(({ number }) => number !== undefined && !value.includes(number)), server.categories).filter(({ items }) => items.length);
    const next = groups.flatMap(({ items }) => items).find(({ number }) => number === picked);
    // One that this member does not see can only be taken out.
    const unknown = value.filter(number => !server.channels.some(channel => channel.number === number));
    function remove(number: string, name: string) {
        onChange(value.filter(one => one !== number));
        note(`Removed ${name}.`);
        // Its button is gone now.
        list.current?.focus();
    }
    return <div className="ic-channel-picker" role="group" aria-label={label}>
        {value.length > 0 && <ul>
            {[...chosen.map(channel => [channel.number!, channelName(channel)]), ...unknown.map(number => [number, "Unknown channel"])].map(([number, name]) => <li key={number}>
                <bdi>{name}</bdi>
                <button type="button" aria-label={`Remove ${name}`} disabled={disabled} onClick={() => remove(number, name)}>✕</button>
            </li>)}
        </ul>}
        <div className="ic-channel-buttons">
            <select ref={list} aria-label={`${label}: ${discordText("1j8Sow", "Add Channels")}`} value={next ? picked : ""} disabled={disabled} onChange={event => pick(event.currentTarget.value)}>
                <option value="">Choose a channel</option>
                {groups.map(({ key, name, items }) => <optgroup key={key} label={name}>{items.map(channel => <option key={channel.id} value={channel.number}>{channelName(channel)}</option>)}</optgroup>)}
            </select>
            {/* The arrow keys already choose in the list, so adding has its own button. */}
            <Button type="button" size="small" variant="secondary" disabled={disabled || !next} onClick={() => {
                onChange([...value, next!.number!]);
                pick("");
                note(`Added ${channelName(next!)}.`);
            }}>{discordText("1j8Sow", "Add Channels")}</Button>
        </div>
    </div>;
}
