import ErrorBoundary from "@components/ErrorBoundary";

import type { Member } from "./chat";
import { RoleName } from "./discordParts";
import { authorColor } from "./nameColor";

export function ColoredName({ member }: { member: Member; }) {
    const { colorString, colorRoleName } = authorColor(member);
    // Without a color there is nothing to follow, and a list can be long.
    if (!colorString) return <>{member.name}</>;
    return <ErrorBoundary fallback={() => <>{member.name}</>}>
        <RoleName name={member.name} colorString={colorString} roleName={colorRoleName} />
    </ErrorBoundary>;
}
