// Lowercasing alone cannot pair the Turkish i letters. "\u0130" becomes "i" plus
// U+0307 in most locales, and a Turkish locale turns "I" into "\u0131". Search is
// lenient, so every form folds to "i" and the result ignores the client locale.
function fold(value: string) {
    return value.toLowerCase().replace(/\u0131|i\u0307/g, "i");
}

export function matchesSearch(filter: string, ...fields: (string | undefined)[]) {
    const needle = fold(filter.trim());
    return fields.some(field => field !== undefined && fold(field).includes(needle));
}
