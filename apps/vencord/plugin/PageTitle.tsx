import ErrorBoundary from "@components/ErrorBoundary";
import { findByCodeLazy } from "@webpack";
import { useState } from "@webpack/common";

// Discord joins the innermost location and subsection to "#channel | Server". In
// its desktop app nothing stands behind them, so without a title of our own the
// page would have none while a community takes the place of Discord's view.
interface Title { location?: string; subsection?: string; }
const useDiscordTitle: (title: Title) => void = findByCodeLazy("titles:[", ".titles.filter(");

function Title({ location, subsection }: Title) {
    useDiscordTitle({ location, subsection });
    return null;
}

export function PageTitle(title: Title) {
    return <ErrorBoundary noop><Title {...title} /></ErrorBoundary>;
}

// Stands in until the community has told its own name. Discord puts the latest
// change in front, so this one keeps its first name when the shortcut is renamed.
export function OpeningTitle({ name }: { name: string; }) {
    const [location] = useState(name);
    return <PageTitle location={location} />;
}
