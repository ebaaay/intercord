type Key = Pick<KeyboardEvent, "key" | "shiftKey" | "ctrlKey" | "altKey" | "metaKey" | "repeat" | "isComposing">;

// Only a focused message row owns the destructive shortcut. Its descendants
// include the quoted author, which refers to a different message.
export function quickDelete(key: Key, target: Pick<Element, "matches">, editing: boolean) {
    return !editing && key.key === "Delete" && key.shiftKey && !key.repeat && !key.isComposing &&
        !key.altKey && !key.ctrlKey && !key.metaKey &&
        target.matches('[role="article"]:focus');
}
