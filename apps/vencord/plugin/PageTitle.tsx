import ErrorBoundary from "@components/ErrorBoundary";
import { findByCodeLazy } from "@webpack";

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
